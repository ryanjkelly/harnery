/** Writes for the open-work records described in `open-work.ts`. */

import { unlinkSync } from "node:fs";
import { atomicWrite } from "./atomic-write.ts";
import {
  hasOpenWork,
  listOpenWorkInstances,
  type OpenWorkKind,
  type OpenWorkRecord,
  openWorkPath,
  readOpenWork,
} from "./open-work.ts";
import { processStartToken, verifyProcessGeneration } from "./proc-start.ts";

/**
 * Record open work. Re-recording the same kind for the same process is a no-op.
 * `findParent` runs only when a record is created, because it reads the ledger.
 */
export function recordOpenWork(
  coordRoot: string,
  instanceId: string,
  kind: OpenWorkKind,
  pid: number,
  now: Date = new Date(),
  findParent?: () => string | undefined,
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
  const parent = current ? current.parent_instance_id : findParent?.();
  const startToken = processStartToken(pid);
  const record: OpenWorkRecord = {
    version: 1,
    instance_id: instanceId,
    kind,
    pid,
    ...(startToken ? { start_token: startToken } : {}),
    since: now.toISOString(),
    ...(parent ? { parent_instance_id: parent } : {}),
  };
  atomicWrite(path, JSON.stringify(record));
}

/** Name the parent on existing records, for a link made after the child began. */
export function linkOpenWorkParents(
  coordRoot: string,
  findParent: (instanceId: string) => string | undefined,
): void {
  for (const instanceId of listOpenWorkInstances(coordRoot)) {
    const record = readOpenWork(coordRoot, instanceId);
    const path = openWorkPath(coordRoot, instanceId);
    if (!path || !record || record.parent_instance_id) continue;
    const parent = findParent(instanceId);
    if (!parent) continue;
    atomicWrite(path, JSON.stringify({ ...record, parent_instance_id: parent }));
  }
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
  let removed = 0;
  for (const instanceId of listOpenWorkInstances(coordRoot)) {
    if (keep.has(instanceId) || hasOpenWork(coordRoot, instanceId, Number.NaN, nowMs)) continue;
    const path = openWorkPath(coordRoot, instanceId);
    if (!path) continue;
    try {
      unlinkSync(path);
      removed += 1;
    } catch {
      /* best-effort cleanup */
    }
  }
  return removed;
}
