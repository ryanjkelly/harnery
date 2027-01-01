/**
 * Git plumbing for the cross-machine presence transport (ADR 0016) and the
 * mail refs that ride on it (ADR 0222).
 *
 * Presence blobs travel as parentless commits (empty tree, JSON message)
 * force-pushed to `refs/harnery/presence/<machine>` on the host repo's own
 * `origin`. Non-branch refs: invisible to branch tooling, safe to force-push,
 * no history accumulation. The remote is the rendezvous every install already
 * shares, and repo access is the ACL. That only protects a repository that
 * strangers cannot read, so `pushMachineRef` refuses any other (ADR 0314).
 *
 * Everything here is best-effort and fail-silent by design — presence must
 * never break a hook or a render. Network operations (push/fetch) run either
 * detached (hook path: never block a turn) or synchronously (CLI path: the
 * user wants to see errors).
 */

import { spawn, spawnSync } from "node:child_process";
import { sharingGate } from "./origin-visibility.ts";

/** The ref namespaces. Hardcoded — never interpolated from config — so the
 * publisher is structurally unable to touch refs/heads/* (ADR 0016). Mail
 * refs carry cross-machine peer messages on the same transport (ADR 0222). */
export const PRESENCE_REF_PREFIX = "refs/harnery/presence/";
export const MAIL_REF_PREFIX = "refs/harnery/mail/";
/** Shared docket refs: a machine's waiting decisions and pending approvals,
 * published only when the project opts in (ADR 0255). */
export const DOCKET_REF_PREFIX = "refs/harnery/docket/";
/** Shared agent feed refs: a machine's recent agent messages and journal
 * entries, published only when the project opts in (ADR 0274). */
export const FEED_REF_PREFIX = "refs/harnery/feed/";
export type HarneryRefPrefix =
  | typeof PRESENCE_REF_PREFIX
  | typeof MAIL_REF_PREFIX
  | typeof DOCKET_REF_PREFIX
  | typeof FEED_REF_PREFIX;

/** Well-known SHA of git's empty tree; `git mktree` below guarantees the
 * object exists in the local odb before we build a commit on it. */
const EMPTY_TREE_SHA = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";

const GIT_TIMEOUT_MS = 8000;

/** Non-interactive env for every presence git call: never prompt for creds
 * (a hook must not hang on a password), and a fixed identity so commit-tree
 * works on machines with no user.name/user.email configured. */
function gitEnv(): NodeJS.ProcessEnv {
  return {
    ...process.env,
    GIT_TERMINAL_PROMPT: "0",
    GIT_AUTHOR_NAME: "harnery-presence",
    GIT_AUTHOR_EMAIL: "presence@harnery.invalid",
    GIT_COMMITTER_NAME: "harnery-presence",
    GIT_COMMITTER_EMAIL: "presence@harnery.invalid",
  };
}

export function runPresenceGit(
  root: string,
  args: string[],
  input?: string,
): { ok: boolean; stdout: string; stderr: string } {
  try {
    const r = spawnSync("git", ["-C", root, ...args], {
      encoding: "utf8",
      timeout: GIT_TIMEOUT_MS,
      windowsHide: true,
      env: gitEnv(),
      ...(input !== undefined ? { input } : {}),
    });
    return { ok: r.status === 0, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
  } catch {
    return { ok: false, stdout: "", stderr: "spawn failed" };
  }
}

/** Does the repo have an `origin` remote to rendezvous on? */
export function hasOrigin(root: string): boolean {
  return runPresenceGit(root, ["remote", "get-url", "origin"]).ok;
}

/** The origin remote URL, or null. Input to relay room derivation. */
export function originUrl(root: string): string | null {
  const r = runPresenceGit(root, ["remote", "get-url", "origin"]);
  const url = r.stdout.trim();
  return r.ok && url ? url : null;
}

/**
 * The repo's root-commit SHA — the stable repo-identity input to relay room
 * derivation. Repos can have multiple roots (merged histories); the list is
 * sorted so every clone picks the same one. Null when the repo has no commits.
 */
export function rootCommitSha(root: string): string | null {
  const r = runPresenceGit(root, ["rev-list", "--max-parents=0", "HEAD"]);
  if (!r.ok) return null;
  const shas = r.stdout
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean)
    .sort();
  return shas[0] ?? null;
}

/**
 * Sanitize a machine label into a valid single ref component: lowercase,
 * [a-z0-9._-] only, no leading dot, no `.lock` suffix, never empty.
 */
export function sanitizeRefComponent(label: string): string {
  let s = label
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/\.{2,}/g, ".")
    .replace(/^[.-]+/, "")
    .replace(/\.lock$/, "");
  if (!s) s = "unknown";
  return s;
}

/** Build the parentless presence commit carrying `message` (the JSON blob).
 * Returns the commit sha, or null on failure. Local-only, fast (~10ms). */
export function writePresenceCommit(root: string, message: string): string | null {
  // Ensure the empty-tree object exists in this odb (mktree with empty stdin
  // writes it idempotently).
  const mk = runPresenceGit(root, ["mktree"], "");
  const tree = mk.ok && mk.stdout.trim() ? mk.stdout.trim() : EMPTY_TREE_SHA;
  const r = runPresenceGit(root, ["commit-tree", tree, "-m", message]);
  return r.ok && r.stdout.trim() ? r.stdout.trim() : null;
}

/**
 * Force-push a commit to `<prefix><machine>` (presence, mail, or docket). `sync: true`
 * (CLI/tests) waits and reports; default is detached fire-and-forget (hook
 * path — a slow or credential-less push must not block a turn).
 */
export function pushMachineRef(
  root: string,
  prefix: HarneryRefPrefix,
  machine: string,
  sha: string,
  opts: { sync?: boolean } = {},
): { ok: boolean; error?: string } {
  // Every record leaves through here, so a publisher that forgets to ask
  // still cannot reach a repository that strangers can read.
  const gate = sharingGate(root, { sync: opts.sync });
  if (!gate.allowed) return { ok: false, error: gate.reason };
  const refspec = `+${sha}:${prefix}${sanitizeRefComponent(machine)}`;
  return runNetworkGit(root, ["push", "--quiet", "--no-verify", "origin", refspec], opts);
}

/** Fetch every peer presence, mail, docket, and feed ref from origin into the local
 * ref namespace, in one round trip. A namespace with no refs is not an error. */
export function fetchMachineRefs(
  root: string,
  opts: { sync?: boolean } = {},
): { ok: boolean; error?: string } {
  const refspecs = [PRESENCE_REF_PREFIX, MAIL_REF_PREFIX, DOCKET_REF_PREFIX, FEED_REF_PREFIX].map(
    (p) => `+${p}*:${p}*`,
  );
  const args = ["fetch", "--quiet", "--no-tags", "--prune", "origin", ...refspecs];
  const result = runNetworkGit(root, args, opts);
  // A peer can retire a ref after the server advertises it. Refresh the
  // advertisement once; a missing peer must not break a synchronous reader.
  if (
    opts.sync &&
    !result.ok &&
    /couldn't find remote ref|not our ref|unadvertised object/i.test(result.error ?? "")
  ) {
    return runNetworkGit(root, args, opts);
  }
  return result;
}

function runNetworkGit(
  root: string,
  args: string[],
  opts: { sync?: boolean },
): { ok: boolean; error?: string } {
  if (opts.sync) {
    const r = runPresenceGit(root, args);
    return r.ok ? { ok: true } : { ok: false, error: r.stderr.trim().slice(0, 300) };
  }
  try {
    const child = spawn("git", ["-C", root, ...args], {
      detached: true,
      windowsHide: true,
      stdio: "ignore",
      env: gitEnv(),
    });
    child.unref();
    return { ok: true };
  } catch {
    return { ok: false, error: "spawn failed" };
  }
}

/** Read every locally-known ref under `prefix` → [{machine, message}]. */
export function readMachineRefs(
  root: string,
  prefix: HarneryRefPrefix = PRESENCE_REF_PREFIX,
): Array<{ machine: string; message: string }> {
  const r = runPresenceGit(root, [
    "for-each-ref",
    "--format=%(refname)%00%(contents)%01",
    `${prefix}*`,
  ]);
  if (!r.ok) return [];
  return parseForEachRefOutput(r.stdout, prefix);
}

/**
 * Parse `for-each-ref --format='%(refname)%00%(contents)%01'` output.
 * Records are %01-terminated (contents may contain newlines); refname and
 * contents are %00-separated. Exported for unit tests.
 */
export function parseForEachRefOutput(
  out: string,
  prefix: HarneryRefPrefix = PRESENCE_REF_PREFIX,
): Array<{ machine: string; message: string }> {
  const rows: Array<{ machine: string; message: string }> = [];
  for (const rec of out.split("\u0001")) {
    const trimmed = rec.replace(/^\n+/, "");
    if (!trimmed) continue;
    const sep = trimmed.indexOf("\u0000");
    if (sep === -1) continue;
    const refname = trimmed.slice(0, sep).trim();
    if (!refname.startsWith(prefix)) continue;
    rows.push({
      machine: refname.slice(prefix.length),
      message: trimmed.slice(sep + 1).trim(),
    });
  }
  return rows;
}
