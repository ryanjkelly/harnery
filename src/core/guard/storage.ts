import { randomUUID } from "node:crypto";
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { isHeldFileLockFailure, type LockFileSeam } from "../../lib/held-lock.ts";
import { processAlive } from "../../lib/process-alive.ts";
import { removeTempFile } from "../../lib/replace-file.ts";
import { stateFileMode } from "../storage/modes.ts";
import type { RunQualitySnapshot } from "./types.ts";

export interface GuardCursor {
  schema_version: 1;
  segment: string;
  last_event_id?: string;
  next_eligible_at: string;
  config_digest: string;
  updated_at: string;
}

export interface EvaluationLock {
  pid: number;
  acquired_at: string;
  nonce: string;
}

export function guardDir(coordRoot: string): string {
  return join(coordRoot, ".harnery", "guard");
}

export function snapshotPath(coordRoot: string, instanceId: string): string {
  return join(guardDir(coordRoot), `${instanceId}.json`);
}

export function readRunQualitySnapshot(
  coordRoot: string,
  instanceId: string,
): RunQualitySnapshot | null {
  return readBoundedJson<RunQualitySnapshot>(snapshotPath(coordRoot, instanceId), 1024 * 1024);
}

export function readFreshRunQualitySnapshot(
  coordRoot: string,
  instanceId: string,
  now: Date = new Date(),
): RunQualitySnapshot | null {
  const snapshot = readRunQualitySnapshot(coordRoot, instanceId);
  return snapshot && Date.parse(snapshot.expires_at) > now.getTime() ? snapshot : null;
}

export function readGuardCursor(coordRoot: string): GuardCursor | null {
  return readBoundedJson<GuardCursor>(join(guardDir(coordRoot), "cursor.json"), 64 * 1024);
}

export function writeGuardCursor(coordRoot: string, cursor: GuardCursor, nonce: string): void {
  writeAtomicJson(join(guardDir(coordRoot), "cursor.json"), cursor, nonce, () =>
    evaluationLockOwned(coordRoot, nonce),
  );
}

export function writeRunQualitySnapshot(
  coordRoot: string,
  snapshot: RunQualitySnapshot,
  nonce: string,
): void {
  writeAtomicJson(snapshotPath(coordRoot, snapshot.instance_id), snapshot, nonce, () =>
    evaluationLockOwned(coordRoot, nonce),
  );
}

export function acquireEvaluationLock(
  coordRoot: string,
  now: Date,
  staleSeconds: number,
  seam: LockFileSeam = evaluationLockFileSeam,
): EvaluationLock | null {
  const path = join(guardDir(coordRoot), "evaluate.lock");
  mkdirSync(dirname(path), { recursive: true });
  const lock: EvaluationLock = {
    pid: process.pid,
    acquired_at: now.toISOString(),
    nonce: randomUUID(),
  };
  if (createExclusive(path, lock, seam)) return lock;
  const existing = readBoundedJson<EvaluationLock>(path, 16 * 1024);
  const age = existing
    ? now.getTime() - Date.parse(existing.acquired_at)
    : Number.POSITIVE_INFINITY;
  if (existing && processAlive(existing.pid) && age <= staleSeconds * 1000) return null;
  try {
    unlinkSync(path);
  } catch {
    return null;
  }
  return createExclusive(path, lock, seam) ? lock : null;
}

export function evaluationLockOwned(coordRoot: string, nonce: string): boolean {
  return (
    readBoundedJson<EvaluationLock>(join(guardDir(coordRoot), "evaluate.lock"), 16 * 1024)
      ?.nonce === nonce
  );
}

export function releaseEvaluationLock(coordRoot: string, nonce: string): void {
  const path = join(guardDir(coordRoot), "evaluate.lock");
  if (!evaluationLockOwned(coordRoot, nonce)) return;
  try {
    unlinkSync(path);
  } catch {
    // A replacement owner won the race; nonce ownership already prevents removal.
  }
}

export function cleanupOrphanSnapshots(coordRoot: string, liveIds: Set<string>): void {
  const dir = guardDir(coordRoot);
  if (!existsSync(dir)) return;
  for (const name of readdirSync(dir)) {
    if (!name.endsWith(".json") || name === "cursor.json" || name === "config-invalid.json")
      continue;
    const instanceId = name.slice(0, -5);
    if (liveIds.has(instanceId)) continue;
    try {
      unlinkSync(join(dir, name));
    } catch {
      // Cleanup is advisory and retries on the next evaluation.
    }
  }
}

export function writeAtomicJson(
  path: string,
  value: unknown,
  nonce: string,
  beforeRename?: () => boolean,
): void {
  mkdirSync(dirname(path), { recursive: true });
  const temporary = `${path}.tmp-${process.pid}-${nonce}`;
  try {
    writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`, {
      encoding: "utf8",
      mode: stateFileMode(),
    });
    if (beforeRename && !beforeRename()) throw new Error("run_quality_lock_stolen");
    renameSync(temporary, path);
  } finally {
    removeTempFile(temporary);
  }
}

/** The lock file create: a failed write closes the file and leaves it in place. */
const evaluationLockFileSeam: LockFileSeam = {
  createExclusive: (path, contents, mode) => {
    const fd = openSync(path, "wx", mode);
    try {
      writeFileSync(fd, contents, "utf8");
    } finally {
      closeSync(fd);
    }
  },
  platform: process.platform,
};

function createExclusive(path: string, value: EvaluationLock, seam: LockFileSeam): boolean {
  try {
    seam.createExclusive(path, `${JSON.stringify(value)}\n`, stateFileMode());
    return true;
  } catch (error) {
    if (!isHeldFileLockFailure(error, seam)) throw error;
    return false;
  }
}

function readBoundedJson<T>(path: string, maxBytes: number): T | null {
  if (!existsSync(path)) return null;
  try {
    const size = statSync(path).size;
    if (size <= 0 || size > maxBytes) return null;
    return JSON.parse(readFileSync(path, "utf8")) as T;
  } catch {
    return null;
  }
}
