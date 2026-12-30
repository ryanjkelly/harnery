import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { parseDurationMs } from "../../../lib/duration.ts";
import { eventV3ArchivesRoot } from "./archive-retention.ts";
import { eventFileV3 } from "./event-file.ts";
import {
  compareHistoryRowsV3,
  compareKeys,
  type EpochCountV3,
  type EpochFilterV3,
  type EpochSinkV3,
  type EpochTaskV3,
  localStamp,
  localStamper,
  scanEpochV3,
} from "./history-epoch.ts";
import { EVENT_V3_LEDGER_RELATIVE_ROOT } from "./reader.ts";
import { readToolFailureDetailsV3 } from "./tool-failure-details.ts";

/**
 * Read-only search across the whole retained V3 history: the active epoch plus
 * every closed epoch under `ledgers/v3-archives/`. The active file alone covers
 * only the time since the last size rotation (32 MiB by default), which made
 * agents conclude the ledger held a few hundred events when the archives held
 * weeks. This reader is for inspection and counting. It does not validate
 * authority; consumers that need the canonical boundary keep `readLedgerV3`.
 * ADR 0080 records it as the one sanctioned raw inspection reader. It takes
 * epoch locations from their owners (the canonical reader for the active
 * epoch, archive retention for closed epochs) and never parses the catalog.
 */

export interface EventHistoryEpochV3 {
  /** `active` for the live epoch, otherwise the archive directory name. */
  name: string;
  relative_path: string;
  files: string[];
  bytes: number;
  events: number;
  malformed_lines: number;
  first_at: string | null;
  last_at: string | null;
}

export interface EventHistoryRowV3 {
  epoch: string;
  event_id: string;
  event_type: string;
  recorded_at: string;
  instance_id: string | null;
  component: string | null;
  /** Tool name or command executable, joined from the opening event when needed. */
  subject: string | null;
  outcome: string | null;
  duration_ms: number | null;
  exit_code: number | null;
  /** First target the opening request named (a workspace path, URL, or pattern), when recorded. */
  target: string | null;
  /**
   * Private failure detail for a failed tool call, from the owner-only side
   * store. Present only when `scanEventHistoryV3` is asked for details and a
   * retained record exists.
   */
  failure?: { input: string | null; error: string | null; error_chars: number };
}

export interface EventHistoryFilterV3 {
  since?: Date;
  until?: Date;
  /** Exact types, or prefixes ending in `.` or `*` (`tool.`, `coord.*`). */
  types?: string[];
  /** Instance id prefix, with or without the `inst_` prefix. */
  session?: string;
  /** Tool name or command executable, case-insensitive exact match. */
  subject?: string;
  outcome?: string;
}

export interface EventHistoryScanV3 {
  epochs: EventHistoryEpochV3[];
  rows: EventHistoryRowV3[];
  scanned_epochs: number;
  skipped_epochs: number;
}

const EPOCH_STAMP = /^epoch-(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})(\d{3})/;

/** Every retained epoch, oldest first, with the active epoch last. */
export function listEventHistoryEpochsV3(coordRoot: string): Array<{
  name: string;
  dir: string;
  relative_path: string;
  closed_at: Date | null;
}> {
  const archives = eventV3ArchivesRoot(coordRoot);
  const rows: Array<{ name: string; dir: string; relative_path: string; closed_at: Date | null }> =
    [];
  if (existsSync(archives)) {
    for (const name of readdirSync(archives).sort()) {
      const dir = join(archives, name);
      const match = EPOCH_STAMP.exec(name);
      if (!match || !isDirectory(dir)) continue;
      const [, y, mo, d, h, mi, s, ms] = match;
      rows.push({
        name,
        dir,
        relative_path: repoRelative(coordRoot, dir),
        closed_at: new Date(`${y}-${mo}-${d}T${h}:${mi}:${s}.${ms}Z`),
      });
    }
  }
  const active = join(coordRoot, EVENT_V3_LEDGER_RELATIVE_ROOT);
  if (isDirectory(active)) {
    rows.push({
      name: "active",
      dir: active,
      relative_path: EVENT_V3_LEDGER_RELATIVE_ROOT,
      closed_at: null,
    });
  }
  return rows;
}

/** Scan retained epochs, skipping any that closed before `filter.since`. */
export function scanEventHistoryV3(
  coordRoot: string,
  filter: EventHistoryFilterV3 = {},
  options: { collectRows?: boolean } = {},
): EventHistoryScanV3 {
  const sink: EpochSinkV3 = (options.collectRows ?? true) ? { kind: "all" } : { kind: "summary" };
  const { tasks, skipped } = planEpochTasks(coordRoot, filter);
  const spec = epochFilter(filter);
  const epochs: EventHistoryEpochV3[] = [];
  const rows: EventHistoryRowV3[] = [];
  for (const task of tasks) {
    const result = scanEpochV3(epochTask(task), spec, sink);
    epochs.push(result.summary);
    for (const row of result.rows ?? []) rows.push(row);
  }
  rows.sort(compareHistoryRowsV3);
  return { epochs, rows, scanned_epochs: epochs.length, skipped_epochs: skipped };
}

export interface EventHistoryQueryV3 {
  epochs: EventHistoryEpochV3[];
  /** Every row that matched the filter, before `limit`. */
  matches: number;
  /** With `countBy`: the groups, sorted as `countEventHistoryV3` sorts them. */
  counts?: Array<{ key: string; count: number }>;
  /** Without `countBy`: the newest `limit` matching rows, oldest first (all of them when `limit` is 0). */
  rows?: EventHistoryRowV3[];
  scanned_epochs: number;
  skipped_epochs: number;
}

/** Above this limit, sorting every row is cheaper than keeping a sorted window per epoch. */
const NEWEST_WINDOW_MAX = 1024;
/**
 * Answer one `events query` without materializing every row: each epoch
 * returns only its count map or its newest `limit` rows. The result equals
 * `scanEventHistoryV3` followed by `countEventHistoryV3`, or by
 * `rows.slice(-limit)`.
 */
export function queryEventHistoryV3(
  coordRoot: string,
  filter: EventHistoryFilterV3,
  request: {
    countBy?: EventHistoryGroupV3;
    timeZone?: string;
    limit: number;
  },
): EventHistoryQueryV3 {
  const { tasks, skipped } = planEpochTasks(coordRoot, filter);
  const sink: EpochSinkV3 = request.countBy
    ? { kind: "count", by: request.countBy, timeZone: request.timeZone }
    : request.limit === 0 || request.limit > NEWEST_WINDOW_MAX
      ? { kind: "all" }
      : { kind: "newest", limit: request.limit };
  const scanFilter = epochFilter(filter);
  const results = tasks.map((task) => scanEpochV3(epochTask(task), scanFilter, sink));
  const epochs = results.map((result) => result.summary);
  const matches = results.reduce((total, result) => total + result.matches, 0);
  const base = { epochs, matches, scanned_epochs: epochs.length, skipped_epochs: skipped };
  if (sink.kind === "count") {
    // Order groups by their first row in history order, the order in which
    // the whole-file reader met them, so the stable sort breaks ties the same way.
    const groups = new Map<string, EpochCountV3 & { epoch: number }>();
    results.forEach((result, epoch) => {
      for (const group of result.counts ?? []) {
        const seen = groups.get(group.key);
        if (!seen) groups.set(group.key, { ...group, epoch });
        else {
          seen.count += group.count;
          if (compareKeys(group.first_at, group.first_id, seen.first_at, seen.first_id) < 0) {
            Object.assign(seen, group, { count: seen.count, epoch });
          }
        }
      }
    });
    const ordered = [...groups.values()].sort(
      (left, right) =>
        compareKeys(left.first_at, left.first_id, right.first_at, right.first_id) ||
        left.epoch - right.epoch ||
        left.first_seq - right.first_seq,
    );
    const counts = new Map(ordered.map((group) => [group.key, group.count]));
    return { ...base, counts: sortCounts(counts, sink.by) };
  }
  // Epoch order then file order, so the stable sort breaks exact ties as the full sort does.
  const rows = results.flatMap((result) => result.rows ?? []).sort(compareHistoryRowsV3);
  return { ...base, rows: request.limit === 0 ? rows : rows.slice(-request.limit) };
}

/** How far back one query's answer reaches. */
export interface EventHistoryCoverageV3 {
  /** The oldest event still retained, searched or not. Null when none is. */
  history_from: string | null;
  /** The requested start, resolved to an instant. Null without `--since`. */
  since: string | null;
  /**
   * False when `since` is earlier than `history_from`: the answer then says
   * nothing about the time between them. Null without `--since`.
   */
  covers_since: boolean | null;
}

export function eventHistoryCoverageV3(
  coordRoot: string,
  scan: Pick<EventHistoryScanV3, "epochs" | "skipped_epochs">,
  since?: Date,
): EventHistoryCoverageV3 {
  const oldest = (epochs: readonly EventHistoryEpochV3[]) =>
    epochs
      .map((epoch) => epoch.first_at)
      .filter((at): at is string => at !== null)
      .sort()[0] ?? null;
  let from: string | null = null;
  if (scan.skipped_epochs > 0) {
    // The query never opened the oldest epochs. Ask from the oldest until one
    // names an event; an epoch left by a failed start can be empty.
    for (const epoch of listEventHistoryEpochsV3(coordRoot).slice(0, scan.skipped_epochs)) {
      const task = epochTask(epoch);
      from = genesisInstant(task) ?? oldest([scanEpochV3(task, {}, { kind: "summary" }).summary]);
      if (from) break;
    }
  }
  from ??= oldest(scan.epochs);
  return {
    history_from: from,
    since: since?.toISOString() ?? null,
    covers_since: since ? from !== null && Date.parse(from) <= since.getTime() : null,
  };
}

/** When an epoch with rows began, from its genesis manifest: its first row, without a scan. */
function genesisInstant(task: EpochTaskV3): string | null {
  if (task.files.length === 0) return null;
  try {
    const manifest = JSON.parse(readFileSync(join(task.dir, "genesis.json"), "utf8")) as {
      event?: { time?: { recorded_at?: unknown } };
    };
    const at = manifest.event?.time?.recorded_at;
    return typeof at === "string" && Number.isFinite(Date.parse(at)) ? at : null;
  } catch {
    return null;
  }
}

type EpochEntryV3 = Omit<EpochTaskV3, "files">;

/** The epochs a query scans, oldest first. Files are listed later, per epoch. */
function planEpochTasks(
  coordRoot: string,
  filter: EventHistoryFilterV3,
): { tasks: EpochEntryV3[]; skipped: number } {
  const sinceMs = filter.since?.getTime();
  const tasks: EpochEntryV3[] = [];
  let skipped = 0;
  for (const epoch of listEventHistoryEpochsV3(coordRoot)) {
    if (sinceMs !== undefined && epoch.closed_at && epoch.closed_at.getTime() < sinceMs) {
      skipped++;
      continue;
    }
    tasks.push({ name: epoch.name, dir: epoch.dir, relative_path: epoch.relative_path });
  }
  return { tasks, skipped };
}

/**
 * List an epoch's files when its scan starts, not when the query starts, so
 * archive cleanup that removes a later epoch mid-query leaves it empty
 * instead of failing the query.
 */
function epochTask(entry: EpochEntryV3): EpochTaskV3 {
  return { ...entry, files: epochFiles(entry.dir) };
}

function epochFilter(filter: EventHistoryFilterV3): EpochFilterV3 {
  return {
    sinceMs: filter.since?.getTime(),
    untilMs: filter.until?.getTime(),
    types: filter.types,
    session: normalizeSession(filter.session),
    subject: filter.subject?.toLowerCase(),
    outcome: filter.outcome?.toLowerCase(),
  };
}

/**
 * Attach retained private failure details to failed tool completions. Rows
 * without a retained record (older than the retention window, or written
 * before details existed) are left unchanged.
 */
export function attachToolFailureDetailsV3(
  coordRoot: string,
  rows: EventHistoryRowV3[],
): EventHistoryRowV3[] {
  const wanted = new Set(
    rows
      .filter((row) => row.event_type === "tool.completed" && row.outcome === "failed")
      .map((row) => row.event_id),
  );
  const details = readToolFailureDetailsV3(coordRoot, wanted);
  if (details.size === 0) return rows;
  return rows.map((row) => {
    const detail = details.get(row.event_id);
    return detail
      ? {
          ...row,
          failure: { input: detail.input, error: detail.error, error_chars: detail.error_chars },
        }
      : row;
  });
}

export type EventHistoryGroupV3 =
  | "type"
  | "session"
  | "subject"
  | "outcome"
  | "day"
  | "hour"
  | "epoch";

/** Count rows by one dimension, largest group first. */
export function countEventHistoryV3(
  rows: readonly EventHistoryRowV3[],
  by: EventHistoryGroupV3,
  timeZone?: string,
): Array<{ key: string; count: number }> {
  const counts = new Map<string, number>();
  const stamp = localStamper(timeZone);
  for (const row of rows) {
    const key = groupKey(row, by, stamp);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return sortCounts(counts, by);
}

function sortCounts(
  counts: Map<string, number>,
  by: EventHistoryGroupV3,
): Array<{ key: string; count: number }> {
  return [...counts.entries()]
    .map(([key, count]) => ({ key, count }))
    .sort((left, right) =>
      by === "day" || by === "hour" || by === "epoch"
        ? left.key.localeCompare(right.key)
        : right.count - left.count || left.key.localeCompare(right.key),
    );
}

/** Parse `30d`, `12h`, `90m`, or an ISO date/time into an absolute instant. */
export function parseHistoryInstantV3(value: string, now: Date = new Date()): Date {
  const relativeMs = parseDurationMs(value);
  if (relativeMs !== null) return new Date(now.getTime() - relativeMs);
  const parsed = Date.parse(value);
  if (Number.isNaN(parsed)) {
    throw new Error(`cannot read "${value}" as a time; use 30d, 12h, 90m, or an ISO date`);
  }
  return new Date(parsed);
}

function groupKey(
  row: EventHistoryRowV3,
  by: EventHistoryGroupV3,
  stamp: (iso: string) => string,
): string {
  switch (by) {
    case "type":
      return row.event_type;
    case "session":
      return row.instance_id ?? "(none)";
    case "subject":
      return row.subject ?? "(none)";
    case "outcome":
      return row.outcome ?? "(none)";
    case "epoch":
      return row.epoch;
    case "day":
      return stamp(row.recorded_at).slice(0, 10);
    case "hour":
      return `${stamp(row.recorded_at).slice(0, 13)}:00`;
  }
}

export { localStamp };

function repoRelative(coordRoot: string, path: string): string {
  return relative(resolve(coordRoot), path).split("\\").join("/");
}

function epochFiles(dir: string): string[] {
  const files: string[] = [];
  const segments = join(dir, "segments");
  if (isDirectory(segments)) {
    for (const name of readdirSync(segments).sort()) {
      if (name.endsWith(".ndjson")) files.push(join(segments, name));
    }
  }
  const events = eventFileV3(dir);
  if (events) files.push(events);
  return files;
}

function normalizeSession(value: string | undefined): string | undefined {
  if (!value) return undefined;
  return value.startsWith("inst_") ? value : `inst_${value}`;
}

function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}
