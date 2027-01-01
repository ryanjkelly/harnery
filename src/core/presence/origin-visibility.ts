/**
 * Who can read the repository that presence is about to publish to (ADR 0314).
 *
 * Presence carries task text and file paths. The git transport pushes them to
 * the project's origin, and the relay key is derived from facts every reader of
 * that origin has, so both are only as private as the repository. Nothing is
 * published unless the host refuses an anonymous reader, or the project says
 * `presence.allowPublicOrigin: true`. An unclear answer counts as public.
 */

import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { replaceFile } from "../../lib/replace-file.ts";
import { harnCliEntry } from "../cli-entry.ts";
import { presenceAllowsPublicOrigin } from "../config.ts";

export type OriginVisibility = "private" | "public" | "unknown";

export interface OriginVerdict {
  visibility: OriginVisibility;
  /** Plain reason, never a URL: an origin URL can hold a credential. */
  reason: string;
}

export type SharingGate =
  | { allowed: true }
  | { allowed: false; visibility: OriginVisibility | "unchecked"; reason: string };

/** A private answer is trusted this long, so a repository made public stops
 * receiving records within this time. */
export const PRIVATE_TTL_MS = 15 * 60_000;
/** Renew a private answer this early, so sharing does not pause to re-check. */
const RENEW_AFTER_MS = 10 * 60_000;
const PUBLIC_TTL_MS = 15 * 60_000;
const UNKNOWN_TTL_MS = 2 * 60_000;
const CHECK_RESERVATION_MS = 30_000;
const PROBE_TIMEOUT_MS = 8_000;

const ALLOW_HINT =
  'set {"presence":{"allowPublicOrigin":true}} in .harnery/config.jsonc to share anyway';

/** Hosts that serve SSH on another name than HTTPS. */
const SSH_ONLY_HOSTS: Record<string, string> = {
  "ssh.github.com": "github.com",
  "altssh.gitlab.com": "gitlab.com",
  "altssh.bitbucket.org": "bitbucket.org",
};

export type ProbeTarget =
  | { kind: "local" }
  | { kind: "open"; reason: string }
  | { kind: "unsupported"; reason: string }
  /** `exact`: the origin itself is this address, not one inferred from SSH. */
  | { kind: "http"; url: string; exact: boolean };

/** Turn a remote URL into the address an anonymous reader would use. */
export function probeTarget(
  remote: string,
  sshHost: (host: string) => string = resolveSshHost,
): ProbeTarget {
  const scheme = /^([a-z][a-z0-9+.-]*):\/\//i.exec(remote)?.[1]?.toLowerCase();
  if (/^[a-z][a-z0-9+.-]*::/i.test(remote)) {
    return { kind: "unsupported", reason: "the origin uses a custom git transport" };
  }
  if (scheme === "file") return { kind: "local" };
  if (scheme === "git") {
    return { kind: "open", reason: "git:// origins have no sign-in" };
  }
  if (scheme === "http" || scheme === "https") {
    try {
      const url = new URL(remote);
      url.username = "";
      url.password = "";
      return { kind: "http", url: url.href, exact: true };
    } catch {
      return { kind: "unsupported", reason: "the origin address cannot be read" };
    }
  }
  let host: string | undefined;
  let path: string | undefined;
  if (scheme === "ssh" || scheme === "git+ssh" || scheme === "ssh+git") {
    const match = /^[^/]+:\/\/(?:[^@/]*@)?(\[[^\]]+\]|[^:/]+)(?::\d+)?\/(.+)$/.exec(remote);
    host = match?.[1];
    path = match?.[2];
  } else if (scheme) {
    return { kind: "unsupported", reason: "the origin uses an unsupported address" };
  } else {
    // `host:path`, unless a slash comes first or it is a Windows drive.
    const match = /^(?:[^@/\\]+@)?(\[[^\]]+\]|[^:/\\]{2,}):(.+)$/.exec(remote);
    if (!match) return { kind: "local" };
    host = match[1];
    path = match[2];
  }
  if (!host || !path || host.startsWith("-")) {
    return { kind: "unsupported", reason: "the origin address cannot be read" };
  }
  const named = sshHost(host).toLowerCase();
  return {
    kind: "http",
    url: `https://${SSH_ONLY_HOSTS[named] ?? named}/${path.replace(/^\/+/, "")}`,
    exact: false,
  };
}

/** Follow an alias from the user's SSH config, such as one key per account. */
function resolveSshHost(host: string): string {
  const r = spawnSync("ssh", ["-G", "--", host], {
    encoding: "utf8",
    timeout: 3_000,
    windowsHide: true,
  });
  return /^hostname (\S+)$/m.exec(r.stdout ?? "")?.[1] ?? host;
}

/** Read an anonymous `git ls-remote` result. Only a demand to sign in, or a
 * missing page at the origin's own address, shows that strangers are refused. */
export function classifyAnonymousRead(
  result: { status: number | null; stderr: string },
  exact: boolean,
): OriginVerdict {
  if (result.status === 0) {
    return { visibility: "public", reason: "anyone can read the origin repository" };
  }
  if (/could not read Username|Authentication failed|returned error: 401/i.test(result.stderr)) {
    return { visibility: "private", reason: "the origin asks strangers to sign in" };
  }
  if (exact && /repository '.*' not found/i.test(result.stderr)) {
    return { visibility: "private", reason: "the origin is hidden from strangers" };
  }
  return { visibility: "unknown", reason: "could not confirm that the origin is private" };
}

function gitLines(root: string, args: string[]): string[] {
  const r = spawnSync("git", ["-C", root, ...args], {
    encoding: "utf8",
    timeout: PROBE_TIMEOUT_MS,
    windowsHide: true,
  });
  if (r.status !== 0) return [];
  return r.stdout
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
}

/** Every address `git push origin` or a reader of origin can use. */
function originUrls(root: string): string[] {
  return [
    ...new Set([
      ...gitLines(root, ["remote", "get-url", "--all", "origin"]),
      ...gitLines(root, ["remote", "get-url", "--push", "--all", "origin"]),
    ]),
  ].sort();
}

/** Ask for the repository with none of this user's credentials. */
function probe(root: string, target: Extract<ProbeTarget, { kind: "http" }>): OriginVerdict {
  const home = mkdtempSync(join(tmpdir(), "harnery-origin-"));
  try {
    // A real empty file: Git for Windows cannot open the null device here.
    const noConfig = join(home, "gitconfig");
    writeFileSync(noConfig, "");
    const env = {} as NodeJS.ProcessEnv;
    for (const [key, value] of Object.entries(process.env)) {
      const reachesHost = /^GIT_(?:EXEC_PATH|SSL_CAINFO|SSL_CAPATH|SSL_NO_VERIFY)$/i.test(key);
      if (reachesHost || !/^(?:GIT_|SSH_ASKPASS|LC_|LANG)/i.test(key)) env[key] = value;
    }
    // Keep only what reaching the host needs. In the environment, because a
    // proxy address can hold a password that an argument list would show.
    const settings: Array<[string, string]> = [["credential.helper", ""]];
    for (const key of ["http.proxy", "http.sslBackend", "http.sslCAInfo", "http.sslCAPath"]) {
      const value = gitLines(root, ["config", "--get", key])[0];
      if (value) settings.push([key, value]);
    }
    settings.forEach(([key, value], i) => {
      env[`GIT_CONFIG_KEY_${i}`] = key;
      env[`GIT_CONFIG_VALUE_${i}`] = value;
    });
    const r = spawnSync("git", ["ls-remote", "--", target.url, "HEAD"], {
      cwd: home,
      encoding: "utf8",
      timeout: PROBE_TIMEOUT_MS,
      windowsHide: true,
      env: {
        ...env,
        GIT_CONFIG_COUNT: String(settings.length),
        GIT_CONFIG_GLOBAL: noConfig,
        GIT_CEILING_DIRECTORIES: tmpdir(),
        GIT_TERMINAL_PROMPT: "0",
        GIT_ALLOW_PROTOCOL: "http:https",
        HOME: home,
        XDG_CONFIG_HOME: home,
        LC_ALL: "C",
      },
    });
    return classifyAnonymousRead({ status: r.status, stderr: r.stderr ?? "" }, target.exact);
  } catch {
    return { visibility: "unknown", reason: "could not confirm that the origin is private" };
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

function presenceDir(root: string): string {
  return join(root, ".harnery", "presence");
}
const verdictPath = (root: string) => join(presenceDir(root), "origin-visibility.json");
const reservationPath = (root: string) => join(presenceDir(root), "origin-check.stamp");

interface StoredVerdict extends OriginVerdict {
  /** Hash of the origin addresses, so a changed origin is checked again. */
  key: string;
  checked_at: string;
}

function readVerdict(root: string, key: string): { verdict: StoredVerdict; ageMs: number } | null {
  try {
    const verdict = JSON.parse(readFileSync(verdictPath(root), "utf8")) as StoredVerdict;
    const ageMs = Date.now() - Date.parse(verdict.checked_at);
    const ttl =
      verdict.visibility === "private"
        ? PRIVATE_TTL_MS
        : verdict.visibility === "public"
          ? PUBLIC_TTL_MS
          : UNKNOWN_TTL_MS;
    return verdict.key === key && ageMs >= 0 && ageMs < ttl ? { verdict, ageMs } : null;
  } catch {
    return null;
  }
}

function checkNow(root: string, key: string, targets: ProbeTarget[]): OriginVerdict {
  let verdict: OriginVerdict = { visibility: "private", reason: "the origin is on this machine" };
  for (const target of targets) {
    if (target.kind === "local") continue;
    verdict =
      target.kind === "http"
        ? probe(root, target)
        : { visibility: target.kind === "open" ? "public" : "unknown", reason: target.reason };
    // One readable address is enough to refuse.
    if (verdict.visibility !== "private") break;
  }
  const stored: StoredVerdict = { ...verdict, key, checked_at: new Date().toISOString() };
  mkdirSync(presenceDir(root), { recursive: true });
  const tmp = `${verdictPath(root)}.tmp.${process.pid}`;
  writeFileSync(tmp, JSON.stringify(stored), "utf8");
  replaceFile(tmp, verdictPath(root));
  return verdict;
}

/** Check in a separate process, which then publishes if it may. */
function checkInBackground(root: string): void {
  try {
    try {
      if (Date.now() - statSync(reservationPath(root)).mtimeMs < CHECK_RESERVATION_MS) return;
    } catch {
      /* no check is running */
    }
    const entry = harnCliEntry();
    if (!existsSync(entry)) return;
    mkdirSync(presenceDir(root), { recursive: true });
    writeFileSync(reservationPath(root), "", "utf8");
    const child = spawn(process.execPath, [entry, "presence", "check-origin", "--publish"], {
      cwd: root,
      detached: true,
      stdio: "ignore",
      windowsHide: true,
      env: {
        ...process.env,
        HARNERY_COORD_ROOT_OVERRIDE: root,
        HARNERY_OUTPUT_SESSION_TEE: "0",
      },
    });
    child.on("error", () => {});
    child.unref();
  } catch {
    /* unchecked stays refused; the next hook tries again */
  }
}

function refusal(verdict: OriginVerdict): SharingGate {
  return {
    allowed: false,
    visibility: verdict.visibility,
    reason: `not shared: ${verdict.reason}; ${ALLOW_HINT}`,
  };
}

/**
 * May this project's agent activity leave for its origin or relay?
 *
 * `sync` checks now when there is no fresh answer (commands, daemon start).
 * Without it a missing answer refuses at once and a background check starts, so
 * a hook never waits on the network. `fresh` ignores a stored answer. `peek`
 * only reports, and starts no check.
 */
export function sharingGate(
  root: string,
  opts: { sync?: boolean; fresh?: boolean; peek?: boolean } = {},
): SharingGate {
  try {
    if (presenceAllowsPublicOrigin(root)) return { allowed: true };
    const urls = originUrls(root);
    // Without an origin there is nowhere to publish; callers report that.
    if (urls.length === 0) return { allowed: true };
    const key = createHash("sha256").update(JSON.stringify(urls)).digest("hex");
    const stored = opts.fresh ? null : readVerdict(root, key);
    if (stored) {
      if (stored.verdict.visibility !== "private") return refusal(stored.verdict);
      if (stored.ageMs > RENEW_AFTER_MS && !opts.sync && !opts.peek) checkInBackground(root);
      return { allowed: true };
    }
    const targets = urls.map((url) => probeTarget(url));
    if (targets.every((target) => target.kind === "local")) return { allowed: true };
    if (opts.sync) {
      const verdict = checkNow(root, key, targets);
      return verdict.visibility === "private" ? { allowed: true } : refusal(verdict);
    }
    if (!opts.peek) checkInBackground(root);
    return {
      allowed: false,
      visibility: "unchecked",
      reason: "not shared yet: the origin has not been confirmed private",
    };
  } catch {
    return refusal({
      visibility: "unknown",
      reason: "could not confirm that the origin is private",
    });
  }
}
