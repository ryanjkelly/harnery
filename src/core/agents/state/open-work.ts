/**
 * Open-work records: proof that a quiet session still has something running.
 *
 * Liveness elsewhere is the age of a session's last event. That reads a session
 * as gone while it waits for a background command, or sits inside one long tool
 * call, because neither produces events. This record closes that gap. Hooks
 * write it when a turn opens and when a turn ends with background work still
 * running, and remove it when a turn ends with nothing left.
 *
 * One file per session at `.harnery/open-work/<instance_id>.json`. It lives
 * outside `.harnery/active` so the stale sweep cannot delete the evidence it
 * has to consult, and it carries its own pid and start token so the answer does
 * not depend on a pid-map row that the sweep prunes.
 *
 * A record only ever extends how long a session is shown and kept. It grants no
 * claim authority and does not refresh any heartbeat.
 *
 * This module only reads and launches nothing, so Codec may import it;
 * `open-work-writer.ts` holds the writes.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { processAlive } from "../../../lib/process-alive.ts";
import type { Adapter } from "../../adapter.ts";
import { procfsStartToken } from "./procfs-start-token.ts";

/**
 * Longest silence a record can excuse. Some adapters run every session in one
 * shared server, so a live pid does not prove that an interrupted turn is still
 * open; this bounds how long such a turn can linger.
 */
export const OPEN_WORK_MAX_QUIET_MS = 4 * 60 * 60_000;

export type OpenWorkKind = "turn" | "background";

export interface OpenWorkRecord {
  version: 1;
  instance_id: string;
  kind: OpenWorkKind;
  pid: number;
  start_token?: string;
  since: string;
}

const INSTANCE_ID = /^[A-Za-z0-9_-]{1,128}$/;

export function openWorkDir(coordRoot: string): string {
  return join(coordRoot, ".harnery", "open-work");
}

export function openWorkPath(coordRoot: string, instanceId: string): string | undefined {
  return INSTANCE_ID.test(instanceId)
    ? join(openWorkDir(coordRoot), `${instanceId}.json`)
    : undefined;
}

export function readOpenWork(coordRoot: string, instanceId: string): OpenWorkRecord | null {
  const path = openWorkPath(coordRoot, instanceId);
  if (!path) return null;
  try {
    const row = JSON.parse(readFileSync(path, "utf8")) as Partial<OpenWorkRecord>;
    if (
      row.version !== 1 ||
      row.instance_id !== instanceId ||
      (row.kind !== "turn" && row.kind !== "background") ||
      typeof row.pid !== "number" ||
      !Number.isFinite(Date.parse(row.since ?? ""))
    ) {
      return null;
    }
    return row as OpenWorkRecord;
  } catch {
    return null;
  }
}

/**
 * Whether a session with no recent events still has work running: a record
 * exists, the process that wrote it is alive, and the silence is within
 * `OPEN_WORK_MAX_QUIET_MS`.
 */
export function hasOpenWork(
  coordRoot: string,
  instanceId: string,
  lastActivityMs: number,
  nowMs: number = Date.now(),
): boolean {
  const record = readOpenWork(coordRoot, instanceId);
  if (!record) return false;
  const since = Date.parse(record.since);
  const last = Number.isFinite(lastActivityMs) ? Math.max(since, lastActivityMs) : since;
  if (nowMs - last > OPEN_WORK_MAX_QUIET_MS) return false;
  return processAlive(record.pid) && !pidReused(record);
}

/**
 * Whether the recorded pid now belongs to another process. Only procfs can
 * answer without launching a process, which Codec must not do; elsewhere the
 * pid check and the silence limit stand alone.
 */
function pidReused(record: OpenWorkRecord): boolean {
  if (!record.start_token?.startsWith("l")) return false;
  const current = procfsStartToken(record.pid);
  return current !== null && current !== record.start_token;
}

/**
 * Whether an end-of-turn payload says work is still running. Claude Code lists
 * it in `background_tasks`; Antigravity reports `fullyIdle: false`. Other
 * adapters report nothing, which reads as no open work.
 */
export function backgroundWorkRunning(
  adapter: Adapter,
  raw: Record<string, unknown> | undefined,
): boolean {
  if (!raw) return false;
  if (adapter === "antigravity") return raw.fullyIdle === false;
  if (!Array.isArray(raw.background_tasks)) return false;
  return raw.background_tasks.some(
    (task) =>
      typeof task === "object" &&
      task !== null &&
      (task as { status?: unknown }).status === "running",
  );
}
