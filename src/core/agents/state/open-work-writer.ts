/** Writes for the open-work records described in `open-work.ts`. */

import { existsSync, readdirSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { atomicWrite } from "./atomic-write.ts";
import {
  hasOpenWork,
  type OpenWorkKind,
  type OpenWorkRecord,
  openWorkDir,
  openWorkPath,
  readOpenWork,
} from "./open-work.ts";
import { processStartToken, verifyProcessGeneration } from "./proc-start.ts";

/** Record open work. Re-recording the same kind for the same process is a no-op. */
export function recordOpenWork(
  coordRoot: string,
  instanceId: string,
  kind: OpenWorkKind,
  pid: number,
  now: Date = new Date(),
): void {
  const path = openWorkPath(coordRoot, instanceId);
  if (!path || !Number.isInteger(pid) || pid <= 1) return;
  const current = readOpenWork(coordRoot, instanceId);
  if (
    current?.kind === kind &&
    current.pid === pid &&
    verifyProcessGeneration(pid, current.start_token) !== "different"
  ) {
    return;
  }
  const startToken = processStartToken(pid);
  const record: OpenWorkRecord = {
    version: 1,
    instance_id: instanceId,
    kind,
    pid,
    ...(startToken ? { start_token: startToken } : {}),
    since: now.toISOString(),
  };
  atomicWrite(path, JSON.stringify(record));
}

export function clearOpenWork(coordRoot: string, instanceId: string): void {
  const path = openWorkPath(coordRoot, instanceId);
  if (!path) return;
  try {
    unlinkSync(path);
  } catch {
    /* already absent */
  }
}

/** Delete records that can no longer vouch for anything. Returns how many went. */
export function pruneOpenWork(
  coordRoot: string,
  keep: ReadonlySet<string>,
  nowMs: number = Date.now(),
): number {
  const dir = openWorkDir(coordRoot);
  if (!existsSync(dir)) return 0;
  let removed = 0;
  for (const file of readdirSync(dir)) {
    if (!file.endsWith(".json")) continue;
    const instanceId = file.slice(0, -".json".length);
    if (keep.has(instanceId) || hasOpenWork(coordRoot, instanceId, Number.NaN, nowMs)) continue;
    try {
      unlinkSync(join(dir, file));
      removed += 1;
    } catch {
      /* best-effort cleanup */
    }
  }
  return removed;
}
