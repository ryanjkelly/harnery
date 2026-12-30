import { closeSync, existsSync, openSync, readSync } from "node:fs";
import {
  COMPRESSED_EVENT_FILE_SUFFIX_V3,
  isCompressedEventFileV3,
  readEventFileV3,
} from "./event-file.ts";
import type { EventHistoryEpochV3, EventHistoryGroupV3, EventHistoryRowV3 } from "./history.ts";

/**
 * The per-epoch half of the V3 history reader (`history.ts`). It streams one
 * epoch's files line by line, validates each line exactly as the whole-file
 * reader did (a line counts only when it parses and names
 * `time.recorded_at` and `event_type`), and feeds matching rows to one sink.
 * Epochs are independent (a completion joins only to an opener in its own
 * epoch), so each one is scanned on its own and the results are merged.
 */

/** A history filter normalized once for every epoch scan. */
export interface EpochFilterV3 {
  sinceMs?: number;
  untilMs?: number;
  types?: string[];
  /** Already normalized to start with `inst_`. */
  session?: string;
  /** Lower-cased. */
  subject?: string;
  /** Lower-cased. */
  outcome?: string;
}

export type EpochSinkV3 =
  | { kind: "summary" }
  | { kind: "all" }
  | { kind: "count"; by: EventHistoryGroupV3; timeZone?: string }
  | { kind: "newest"; limit: number };

export interface EpochTaskV3 {
  name: string;
  dir: string;
  relative_path: string;
  files: string[];
}

export interface EpochResultV3 {
  summary: EventHistoryEpochV3;
  matches: number;
  /** `all`: every matching row in file order. `newest`: the newest `limit` rows in sort order. */
  rows?: EventHistoryRowV3[];
  /** `count`: one entry per group key. */
  counts?: EpochCountV3[];
}

/**
 * A group's count in one epoch, with the group's first row in history order
 * (`recorded_at`, `event_id`, then file order as `seq`). The whole-file
 * reader counted sorted rows, so it saw groups in that order, and the final
 * stable sort keeps it for groups whose counts and keys compare equal.
 */
export interface EpochCountV3 {
  key: string;
  count: number;
  first_at: string;
  first_id: string;
  first_seq: number;
}

const CHUNK_BYTES = 64 * 1024;

/**
 * Call `onLine` for every non-empty `\n`-separated line of `file`, decoded as
 * `readFileSync(file, "utf8").split("\n")` would decode it, and return the
 * `Buffer.byteLength` of that decoded text. Lines split on the newline byte,
 * which UTF-8 never uses inside a multi-byte sequence, so decoding one line
 * at a time matches decoding the whole file. A compressed file is expanded in
 * memory first (one epoch, bounded by the rotation size) and reports its
 * expanded bytes, so a scan's result does not depend on how the epoch is stored.
 */
function forEachLine(file: string, onLine: (line: string) => void): number {
  const source = openLineSource(file);
  let buffer = Buffer.allocUnsafe(CHUNK_BYTES);
  let carry = 0;
  let bytes = 0;
  const emit = (start: number, end: number) => {
    if (end === start) return;
    const line = buffer.toString("utf8", start, end);
    // Invalid UTF-8 decodes to U+FFFD, which has its own encoded length.
    bytes += line.includes("�") ? Buffer.byteLength(line) : end - start;
    onLine(line);
  };
  try {
    for (;;) {
      if (carry === buffer.length) {
        const grown = Buffer.allocUnsafe(buffer.length * 2);
        buffer.copy(grown, 0, 0, carry);
        buffer = grown;
      }
      const read = source.read(buffer, carry);
      const end = carry + read;
      if (read === 0) {
        emit(0, end);
        return bytes;
      }
      let start = 0;
      for (;;) {
        const newline = buffer.indexOf(10, start);
        if (newline === -1 || newline >= end) break;
        bytes++;
        emit(start, newline);
        start = newline + 1;
      }
      buffer.copy(buffer, 0, start, end);
      carry = end - start;
    }
  } finally {
    source.close();
  }
}

interface LineSource {
  /** Fill `buffer` from `offset` and return the bytes read; 0 at the end. */
  read(buffer: Buffer, offset: number): number;
  close(): void;
}

function openLineSource(file: string): LineSource {
  if (isCompressedEventFileV3(file)) {
    const expanded = readEventFileV3(file);
    let position = 0;
    return {
      read(buffer, offset) {
        const copied = expanded.copy(buffer, offset, position);
        position += copied;
        return copied;
      },
      close() {},
    };
  }
  let fd: number;
  try {
    fd = openSync(file, "r");
  } catch (error) {
    // Compaction can replace the file between the plan and this read.
    const compressed = `${file}${COMPRESSED_EVENT_FILE_SUFFIX_V3}`;
    if ((error as NodeJS.ErrnoException).code !== "ENOENT" || !existsSync(compressed)) throw error;
    return openLineSource(compressed);
  }
  return {
    read: (buffer, offset) => readSync(fd, buffer, offset, buffer.length - offset, null),
    close: () => closeSync(fd),
  };
}

/** Scan one epoch into its summary and the requested sink. */
export function scanEpochV3(
  task: EpochTaskV3,
  filter: EpochFilterV3,
  sink: EpochSinkV3,
): EpochResultV3 {
  const summary: EventHistoryEpochV3 = {
    name: task.name,
    relative_path: task.relative_path,
    files: task.files.map((file) => file.slice(task.dir.length + 1)),
    bytes: 0,
    events: 0,
    malformed_lines: 0,
    first_at: null,
    last_at: null,
  };
  const typeMatch = typeMatcher(filter.types);
  const { sinceMs, untilMs, session, subject, outcome } = filter;
  const by = sink.kind === "count" ? sink.by : undefined;
  const stamp = localStamper(sink.kind === "count" ? sink.timeZone : undefined);
  // A count needs the joined subject only to group or filter by it.
  const joins = sink.kind === "all" || sink.kind === "newest" || by === "subject" || !!subject;
  // Completions carry no tool name or executable; join them to their opening event.
  const openers = new Map<string, string>();
  const openerTargets = new Map<string, string>();
  const rows: EventHistoryRowV3[] = [];
  const counts = new Map<string, EpochCountV3>();
  const newest = new NewestRows(sink.kind === "newest" ? sink.limit : 0);
  let matches = 0;

  const onLine = (line: string) => {
    let event: Record<string, unknown>;
    try {
      event = JSON.parse(line) as Record<string, unknown>;
    } catch {
      summary.malformed_lines++;
      return;
    }
    const recordedAt = str(obj(event.time)?.recorded_at);
    const eventType = str(event.event_type);
    if (!recordedAt || !eventType) {
      summary.malformed_lines++;
      return;
    }
    summary.events++;
    if (!summary.first_at || recordedAt < summary.first_at) summary.first_at = recordedAt;
    if (!summary.last_at || recordedAt > summary.last_at) summary.last_at = recordedAt;
    if (sink.kind === "summary") return;

    const payload = obj(event.payload) ?? {};
    const eventId = str(event.event_id) ?? "";
    let opener: string | null = null;
    let openerTargetValue: string | null = null;
    if (joins) {
      opener = openerSubject(eventType, payload);
      if (opener) openers.set(eventId, opener);
      openerTargetValue = openerTarget(eventType, payload);
      if (openerTargetValue) openerTargets.set(eventId, openerTargetValue);
    }

    if (sinceMs !== undefined || untilMs !== undefined) {
      const at = Date.parse(recordedAt);
      if (sinceMs !== undefined && at < sinceMs) return;
      if (untilMs !== undefined && at >= untilMs) return;
    }
    if (typeMatch && !typeMatch(eventType)) return;
    const instanceId = str(obj(event.scope)?.instance_id) ?? null;
    if (session && !(instanceId ?? "").startsWith(session)) return;
    const openEventId = joins ? str(obj(payload.span)?.open_event_id) : undefined;
    const rowSubject = opener ?? (openEventId ? (openers.get(openEventId) ?? null) : null);
    if (subject && rowSubject?.toLowerCase() !== subject) return;
    const rowOutcome = str(payload.outcome) ?? null;
    if (outcome && rowOutcome?.toLowerCase() !== outcome) return;
    matches++;

    if (sink.kind === "count") {
      const key = groupKey(
        sink.by,
        stamp,
        task.name,
        eventType,
        recordedAt,
        instanceId,
        rowSubject,
        rowOutcome,
      );
      const group = counts.get(key);
      if (!group) {
        counts.set(key, {
          key,
          count: 1,
          first_at: recordedAt,
          first_id: eventId,
          first_seq: matches,
        });
      } else {
        group.count++;
        // A strictly earlier row only: on a tie the earlier line stays first.
        if (compareKeys(recordedAt, eventId, group.first_at, group.first_id) < 0) {
          group.first_at = recordedAt;
          group.first_id = eventId;
          group.first_seq = matches;
        }
      }
      return;
    }
    if (sink.kind === "newest" && !newest.admits(recordedAt, eventId)) return;
    const row: EventHistoryRowV3 = {
      epoch: task.name,
      event_id: eventId,
      event_type: eventType,
      recorded_at: recordedAt,
      instance_id: instanceId,
      component: str(obj(event.producer)?.component) ?? null,
      subject: rowSubject,
      outcome: rowOutcome,
      duration_ms: observedNumber(payload.duration_ms),
      exit_code: typeof payload.exit_code === "number" ? payload.exit_code : null,
      target: openerTargetValue ?? (openEventId ? (openerTargets.get(openEventId) ?? null) : null),
    };
    if (sink.kind === "newest") newest.add(row);
    else rows.push(row);
  };

  for (const file of task.files) summary.bytes += forEachLine(file, onLine);

  const result: EpochResultV3 = { summary, matches };
  if (sink.kind === "all") result.rows = rows;
  if (sink.kind === "newest") result.rows = newest.rows();
  if (sink.kind === "count") result.counts = [...counts.values()];
  return result;
}

/** The history's row order: `recorded_at`, then `event_id`, by `localeCompare`. */
export function compareHistoryRowsV3(left: EventHistoryRowV3, right: EventHistoryRowV3): number {
  return compareKeys(left.recorded_at, left.event_id, right.recorded_at, right.event_id);
}

export function compareKeys(
  leftAt: string,
  leftId: string,
  rightAt: string,
  rightId: string,
): number {
  if (leftAt !== rightAt) {
    // Two canonical UTC instants share every separator and first differ at a
    // digit, where code-unit order equals collation order; skip ICU for them.
    if (isCanonicalInstant(leftAt) && isCanonicalInstant(rightAt)) return leftAt < rightAt ? -1 : 1;
    const order = leftAt.localeCompare(rightAt);
    if (order !== 0) return order;
  }
  return leftId.localeCompare(rightId);
}

/**
 * The newest `limit` rows of one epoch, in the order a stable sort of every
 * row would leave them (rows with equal keys stay in file order). A ring
 * buffer sorted oldest first: a ledger is written in nearly ascending order,
 * so a new row usually lands at the end after one comparison.
 */
class NewestRows {
  private readonly slots: EventHistoryRowV3[] = [];
  private start = 0;
  private size = 0;
  private position = 0;

  constructor(private readonly limit: number) {}

  /** Whether a row with these keys, read after every kept row, would be kept. */
  admits(recordedAt: string, eventId: string): boolean {
    if (this.limit === 0) return false;
    let position = this.size;
    // A later row with an equal key sorts after the kept one, so stop at `<=`.
    while (position > 0) {
      const kept = this.at(position - 1);
      if (compareKeys(kept.recorded_at, kept.event_id, recordedAt, eventId) <= 0) break;
      position--;
    }
    if (this.size === this.limit && position === 0) return false;
    this.position = position;
    return true;
  }

  /** Insert the row that `admits` just accepted, dropping the oldest when full. */
  add(row: EventHistoryRowV3): void {
    let position = this.position;
    if (this.size === this.limit) {
      this.start = (this.start + 1) % this.limit;
      this.size--;
      position--;
    }
    for (let i = this.size; i > position; i--) {
      this.slots[(this.start + i) % this.limit] = this.at(i - 1);
    }
    this.slots[(this.start + position) % this.limit] = row;
    this.size++;
  }

  rows(): EventHistoryRowV3[] {
    return Array.from({ length: this.size }, (_, i) => this.at(i));
  }

  private at(i: number): EventHistoryRowV3 {
    return this.slots[(this.start + i) % this.limit] as EventHistoryRowV3;
  }
}

function isCanonicalInstant(value: string): boolean {
  return value.length === 24 && CANONICAL_UTC_INSTANT.test(value);
}

/** Hours stop at 23: `T24:00:00.000Z` is a valid instant but `T24:00:00.001Z` is not. */
const CANONICAL_UTC_INSTANT = /^\d{4}-\d{2}-\d{2}T([01]\d|2[0-3]):\d{2}:\d{2}\.\d{3}Z$/;

function groupKey(
  by: EventHistoryGroupV3,
  stamp: (iso: string) => string,
  epoch: string,
  eventType: string,
  recordedAt: string,
  instanceId: string | null,
  subject: string | null,
  outcome: string | null,
): string {
  switch (by) {
    case "type":
      return eventType;
    case "session":
      return instanceId ?? "(none)";
    case "subject":
      return subject ?? "(none)";
    case "outcome":
      return outcome ?? "(none)";
    case "epoch":
      return epoch;
    case "day":
      return stamp(recordedAt).slice(0, 10);
    case "hour":
      return `${stamp(recordedAt).slice(0, 13)}:00`;
  }
}

/**
 * A `localStamp` for one time zone, scoped to one scan: it builds its
 * formatter once (on first use, so an invalid zone still throws) and caches
 * stamps by UTC second. Zone offsets change only on whole seconds, so every
 * instant within one UTC second prints the same local second. A new stamper
 * reads the default zone afresh, so a later scan sees a changed `TZ`.
 */
export function localStamper(timeZone?: string): (iso: string) => string {
  let format: Intl.DateTimeFormat | undefined;
  const cache = new Map<string, string>();
  return (iso) => {
    const key = isCanonicalInstant(iso) ? iso.slice(0, 19) : undefined;
    const cached = key === undefined ? undefined : cache.get(key);
    if (cached !== undefined) return cached;
    format ??= stampFormat(timeZone);
    const stamp = formatStamp(format, iso);
    if (key !== undefined) {
      if (cache.size >= 100_000) cache.clear();
      cache.set(key, stamp);
    }
    return stamp;
  };
}

/** `YYYY-MM-DD HH:MM:SS` in the given (or local) time zone. */
export function localStamp(iso: string, timeZone?: string): string {
  return formatStamp(stampFormat(timeZone), iso);
}

function stampFormat(timeZone: string | undefined): Intl.DateTimeFormat {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  });
}

function formatStamp(format: Intl.DateTimeFormat, iso: string): string {
  const parts = format.formatToParts(new Date(iso));
  const get = (type: string) => parts.find((part) => part.type === type)?.value ?? "00";
  return `${get("year")}-${get("month")}-${get("day")} ${get("hour")}:${get("minute")}:${get("second")}`;
}

function typeMatcher(types: string[] | undefined): ((type: string) => boolean) | undefined {
  if (!types || types.length === 0) return undefined;
  const exact = new Set<string>();
  const prefixes: string[] = [];
  for (const raw of types.flatMap((value) => value.split(","))) {
    const value = raw.trim();
    if (!value) continue;
    if (value.endsWith("*")) prefixes.push(value.slice(0, -1));
    else if (value.endsWith(".")) prefixes.push(value);
    else exact.add(value);
  }
  return (type) => exact.has(type) || prefixes.some((prefix) => type.startsWith(prefix));
}

function openerSubject(eventType: string, payload: Record<string, unknown>): string | null {
  if (eventType === "tool.requested") return str(obj(payload.tool)?.name) ?? null;
  if (eventType === "command.started") return str(payload.executable) ?? null;
  return null;
}

function openerTarget(eventType: string, payload: Record<string, unknown>): string | null {
  if (eventType !== "tool.requested" || !Array.isArray(payload.targets)) return null;
  for (const target of payload.targets) {
    const display = str(obj(target)?.display);
    if (display) return display;
  }
  return null;
}

function observedNumber(value: unknown): number | null {
  const metric = obj(value);
  return metric?.state === "observed" && typeof metric.value === "number" ? metric.value : null;
}

function obj(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function str(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}
