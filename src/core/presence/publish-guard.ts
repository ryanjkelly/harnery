/**
 * Host-supplied pre-publish content guard (ADR 0286).
 *
 * Presence, broadcast, mail, docket and feed payloads leave the machine: the git-refs
 * transport pushes them to `refs/harnery/<kind>/<machine>` on origin, and the
 * relay transport sends presence frames to every peer in the room. A host
 * repository that keeps sensitive or regulated content out of shared Git refs
 * and relay frames names a check in its project config:
 *
 *   { "presence": { "publishCheck": ["node", "scripts/publish-check.mjs"] } }
 *
 * Each publish then runs that argv with the coord root as working directory
 * and this envelope on stdin:
 *
 *   { "schema": "harnery.publish-check/v1", "kind": "<kind>", "payload": <blob> }
 *
 * Exit 0 allows the publish. Anything else blocks it: a non-zero exit, a
 * missing executable, a timeout, or an invalid `publishCheck` value. The guard
 * fails closed, so a broken check stops publication instead of waving content
 * through. Without a `publishCheck` the guard allows at once and spawns
 * nothing.
 *
 * Block reasons come from the check's own first output line, stripped of
 * control characters and capped; the guard never repeats the payload.
 */

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { isAbsolute, resolve } from "node:path";
import { windowsLaunch } from "../../lib/windows-launch.ts";
import { PublishCheckConfigError, readPublishCheckConfig } from "../config.ts";

/** The outbound payload families the guard inspects. */
export type PublishKind = "broadcast" | "presence" | "mail" | "docket" | "feed";

/** Schema tag of the stdin envelope a publish check receives. */
export const PUBLISH_CHECK_SCHEMA = "harnery.publish-check/v1";

/** Prefix of the `skipped` reason a blocked publish reports. */
export const PUBLISH_GUARD_BLOCKED = "publish_guard_blocked";

/** Longest block reason kept from a check's output. */
const MAX_REASON_CHARS = 200;

export type PublishGuardVerdict =
  | { allowed: true; configured: boolean }
  | { allowed: false; configured: true; reason: string };

export interface PublishGuardOptions {
  /** Test seam: replaces `spawnSync`. */
  spawn?: typeof spawnSync;
}

/**
 * Ask the project's publish check whether `payload` may be published as
 * `kind`. Synchronous so every publisher (hook paths included) can call it
 * inline. Never throws.
 */
export function checkPublishContent(
  coordRoot: string,
  kind: PublishKind,
  payload: unknown,
  opts: PublishGuardOptions = {},
): PublishGuardVerdict {
  let config: ReturnType<typeof readPublishCheckConfig>;
  try {
    config = readPublishCheckConfig(coordRoot);
  } catch (e) {
    const reason =
      e instanceof PublishCheckConfigError ? e.message : "presence.publishCheck could not be read";
    return { allowed: false, configured: true, reason };
  }
  if (!config) return { allowed: true, configured: false };

  try {
    const [rawFile, ...rawArgs] = config.command as [string, ...string[]];
    // A relative path (not a bare name) is relative to the coord root, like the args.
    const file =
      !isAbsolute(rawFile) && /[\\/]/.test(rawFile) ? resolve(coordRoot, rawFile) : rawFile;
    const launch = windowsLaunch(file, rawArgs);
    if ("error" in launch) {
      return { allowed: false, configured: true, reason: "publishCheck could not start" };
    }
    const input = JSON.stringify({ schema: PUBLISH_CHECK_SCHEMA, kind, payload });
    const r = (opts.spawn ?? spawnSync)(launch.file, launch.args, {
      cwd: coordRoot,
      input,
      encoding: "utf8",
      timeout: config.timeoutMs,
      windowsHide: true,
      maxBuffer: 64 * 1024,
    });
    const code = (r.error as NodeJS.ErrnoException | undefined)?.code;
    if (code === "ETIMEDOUT") {
      return {
        allowed: false,
        configured: true,
        reason: `publishCheck timed out after ${config.timeoutMs}ms`,
      };
    }
    if (r.error) {
      return {
        allowed: false,
        configured: true,
        reason: `publishCheck could not run (${code ?? "spawn error"})`,
      };
    }
    if (r.status === 0) return { allowed: true, configured: true };
    const said = firstLine(String(r.stderr ?? "")) ?? firstLine(String(r.stdout ?? ""));
    return {
      allowed: false,
      configured: true,
      reason: said ?? `publishCheck exited ${r.status ?? r.signal ?? "abnormally"}`,
    };
  } catch {
    return { allowed: false, configured: true, reason: "publishCheck could not run" };
  }
}

/**
 * A blocked payload is not re-checked for this long while its content hash is
 * unchanged, so a hook that fires every turn does not start the check every
 * turn. Changed content, or a forced publish, is always checked.
 */
export const PUBLISH_GUARD_RECHECK_SECS = 300;

/** What a publisher's state file remembers about its last blocked payload. */
export interface PublishGuardBlock {
  hash: string;
  at: string;
  reason: string;
}

/**
 * The key a publisher remembers a block under: the payload's content hash
 * plus a fingerprint of the configured check, so editing or removing
 * `publishCheck` re-checks at once instead of repeating an old refusal.
 */
export function publishBlockKey(coordRoot: string, contentHash: string): string {
  let config: unknown;
  try {
    config = readPublishCheckConfig(coordRoot);
  } catch (e) {
    config = e instanceof Error ? e.message : "invalid";
  }
  const fingerprint = createHash("sha256")
    .update(JSON.stringify(config ?? null))
    .digest("hex")
    .slice(0, 12);
  return `${contentHash}:${fingerprint}`;
}

/** The remembered block reason when `hash` was blocked recently, else null. */
export function recentPublishBlock(
  block: PublishGuardBlock | undefined,
  hash: string,
  nowMs: number,
): string | null {
  if (!block || block.hash !== hash || typeof block.reason !== "string") return null;
  const at = Date.parse(block.at ?? "");
  if (!Number.isFinite(at) || nowMs - at < 0) return null;
  return (nowMs - at) / 1000 < PUBLISH_GUARD_RECHECK_SECS ? block.reason : null;
}

/** The `skipped` reason a publisher reports for a blocked payload. */
export function publishGuardSkipReason(reason: string): string {
  return `${PUBLISH_GUARD_BLOCKED}: ${reason}`;
}

/** ANSI escape sequences (CSI), introduced by ESC. */
const ANSI_CSI = new RegExp(`${String.fromCharCode(27)}\\[[0-9;?]*[ -/]*[@-~]`, "g");

/** First non-empty output line, without escape sequences or control characters, capped. */
function firstLine(text: string): string | null {
  for (const raw of text.split(/\r?\n/)) {
    let line = "";
    for (const ch of raw.replace(ANSI_CSI, "")) {
      const code = ch.charCodeAt(0);
      if (code >= 0x20 && code !== 0x7f) line += ch;
    }
    const trimmed = line.trim();
    if (!trimmed) continue;
    return trimmed.length > MAX_REASON_CHARS
      ? `${trimmed.slice(0, MAX_REASON_CHARS - 1)}…`
      : trimmed;
  }
  return null;
}
