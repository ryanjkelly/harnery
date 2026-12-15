import { createHash } from "node:crypto";
import { closeSync, fstatSync, openSync, readSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { gunzipSync } from "node:zlib";

import { coordEnv } from "../../lib/env.ts";
import { createStorageCatalog } from "../storage/catalog.ts";
import { parseLogRecord } from "../storage/jsonl.ts";
import {
  familyLogDirectory,
  type HarneryLogSegmentV1,
  logManifestFingerprint,
  readSegmentManifest,
} from "../storage/segments.ts";
import {
  SEMANTIC_CONFIGURED_MODELS,
  SEMANTIC_EXPRESSION_CUES,
  SEMANTIC_HARNESSES,
  SEMANTIC_INVALID_REASON_CODES,
  SEMANTIC_PHASES,
  type SemanticConfidence,
  type SemanticConfiguredModel,
  type SemanticExpressionCue,
  type SemanticHarness,
  type SemanticPhase,
} from "./contract.ts";
import type { SemanticOnceOutcome } from "./once.ts";
import { readSemanticServiceStatus } from "./service-status.ts";
import { readSemanticAgentDocument, semanticPaths } from "./storage.ts";
import {
  emptySemanticUsageAggregate,
  mergeSemanticUsageAggregates,
  type SemanticUsageAggregate,
} from "./usage.ts";

export const SEMANTIC_SOAK_SCHEMA_VERSION = 1 as const;
export const SEMANTIC_SOAK_DEFAULT_MINUTES = 60;
export const SEMANTIC_SOAK_REVERSAL_WINDOW_MS = 10 * 60_000;
// A full rolling hour at 240 attempts can exceed the legacy half-MiB log.
// Reserve space for a complete 10 MiB rotation too, since gzip has no tail seek.
const ACTIVE_TAIL_BYTES = 2 * 1024 * 1024;
const LEGACY_TAIL_BYTES = 512 * 1024;
const MAX_LOG_BYTES = ACTIVE_TAIL_BYTES + LEGACY_TAIL_BYTES + 10 * 1024 * 1024;
const MAX_LOG_RECORDS = 10_000;
const SUBJECT_DIGEST_LENGTH = 16;

export interface SemanticSoakReadingV1 {
  subject_id: string;
  generated_at: string;
  source_harness: SemanticHarness;
  reader_harness?: SemanticHarness;
  configured_model: SemanticConfiguredModel;
  resolved_model_id?: string;
  model_attestation?: "verified" | "requested-only";
  origin: "model-call" | "cache";
  phase: SemanticPhase;
  phase_confidence: SemanticConfidence;
  expression_cue?: SemanticExpressionCue;
  expression_confidence?: SemanticConfidence;
}

/** Incident transitions and summary observations, without identifiers or text. */
export interface SemanticSoakQuality {
  failures_observed: number;
  failures_explained: number;
  failures_recovered: number;
  missing_reason: number;
  explanation_ms: number[];
  current_summaries: number;
  stale_summaries: number;
}

interface LogCoverage {
  truncated: boolean;
  malformed_records: number;
  unreadable_sources: number;
  partial_tail: boolean;
}

export interface SemanticSoakReportV1 {
  schema_version: typeof SEMANTIC_SOAK_SCHEMA_VERSION;
  generated_at: string;
  window: LogCoverage & {
    requested_minutes: number;
    requested_start_at: string;
    ended_at: string;
    available_from?: string;
    available_through?: string;
    window_complete: boolean;
  };
  service: {
    running: boolean;
    stale: boolean;
  };
  coverage: {
    pass_count: number;
    instrumented_pass_count: number;
    legacy_pass_count: number;
    accepted_reading_count: number;
    cached_reading_count: number;
  };
  outcomes: SemanticUsageAggregate["outcomes"];
  usage: SemanticUsageAggregate;
  quality: Omit<SemanticSoakQuality, "explanation_ms"> & {
    pass_count: number;
    unknown_pass_count: number;
    explanation_ms: { count: number; p50?: number; p95?: number; max?: number };
    invalid_reasons: SemanticUsageAggregate["invalid_reasons"];
  };
  readings: {
    phase_counts: Partial<Record<SemanticPhase, number>>;
    expression_counts: Partial<Record<SemanticExpressionCue | "abstained", number>>;
    expression_confidence_counts: Partial<Record<SemanticConfidence, number>>;
    by_harness: Partial<Record<SemanticHarness, number>>;
  };
  stability: {
    subject_count: number;
    subjects_with_repeat_observations: number;
    adjacent_comparisons: number;
    unchanged_cues: number;
    cue_changes: number;
    rapid_reversals: number;
    stable_repeat_rate?: number;
    transitions: Array<{
      from: SemanticExpressionCue | "abstained";
      to: SemanticExpressionCue | "abstained";
      count: number;
    }>;
  };
  limitations: string[];
}

interface SemanticServiceLogEntry {
  ts: string;
  event: string;
  model_calls?: number;
  cache_hits?: number;
  usage?: SemanticUsageAggregate;
  quality?: SemanticSoakQuality;
  semantic_readings?: SemanticSoakReadingV1[];
  semantic_readings_truncated?: boolean;
  semantic_readings_omitted?: number;
}

interface TimedReading {
  captured_at: string;
  reading: SemanticSoakReadingV1;
}

/**
 * Project accepted pass outcomes into bounded log tokens. No task text, model
 * prose, event IDs, instance IDs, or generation IDs cross this boundary.
 */
export function semanticSoakReadings(
  coordRootRaw: string,
  outcomes: readonly SemanticOnceOutcome[],
): SemanticSoakReadingV1[] {
  const coordRoot = resolve(coordRootRaw);
  return outcomes.flatMap((outcome) => {
    if (outcome.action !== "accepted" && outcome.action !== "cached") return [];
    const document = readSemanticAgentDocument(coordRoot, outcome.generation_id);
    if (document?.reader_outcome !== "accepted") return [];
    const cue = document.meaning.expression_cue;
    return [
      {
        subject_id: semanticSubjectId(outcome.generation_id),
        generated_at: document.generated_at,
        source_harness: outcome.source_harness,
        reader_harness: document.reader.harness,
        configured_model: document.reader.configured_model,
        ...(document.reader.resolved_model_id
          ? { resolved_model_id: document.reader.resolved_model_id }
          : {}),
        ...(document.reader.model_attestation
          ? { model_attestation: document.reader.model_attestation }
          : {}),
        origin: outcome.action === "cached" ? "cache" : "model-call",
        phase: document.meaning.phase.value,
        phase_confidence: document.meaning.phase.confidence,
        ...(cue
          ? {
              expression_cue: cue.value,
              expression_confidence: cue.confidence,
            }
          : {}),
      },
    ];
  });
}

export function readSemanticSoakReport(
  coordRootRaw: string,
  options: { minutes?: number; now?: Date } = {},
): SemanticSoakReportV1 {
  const coordRoot = resolve(coordRootRaw);
  const minutes = positiveMinutes(options.minutes ?? SEMANTIC_SOAK_DEFAULT_MINUTES);
  const now = options.now ?? new Date();
  const endedAt = now.toISOString();
  const requestedStart = new Date(now.getTime() - minutes * 60_000).toISOString();
  const { entries: timestamped, coverage, gap } = readSemanticServiceLog(coordRoot, requestedStart);
  const passEntries = timestamped.filter(
    (entry) => entry.event === "pass" && entry.ts >= requestedStart && entry.ts <= endedAt,
  );
  const usage = passEntries.reduce(
    (total, entry) => (entry.usage ? mergeSemanticUsageAggregates(total, entry.usage) : total),
    emptySemanticUsageAggregate(),
  );
  const readings = passEntries.flatMap(
    (entry) =>
      entry.semantic_readings?.map((reading) => ({ captured_at: entry.ts, reading })) ?? [],
  );
  const accepted = readings.filter(({ reading }) => reading.origin === "model-call");
  const cached = readings.filter(({ reading }) => reading.origin === "cache");
  const omittedReadings = passEntries.reduce(
    (total, entry) => total + (entry.semantic_readings_omitted ?? 0),
    0,
  );
  const service = readSemanticServiceStatus(coordRoot);
  const availableFrom = timestamped[0]?.ts;
  const availableThrough = timestamped.at(-1)?.ts;
  const quality = summarizeQuality(passEntries, usage);
  const windowComplete = !gap && availableFrom !== undefined && availableFrom <= requestedStart;
  return {
    schema_version: SEMANTIC_SOAK_SCHEMA_VERSION,
    generated_at: endedAt,
    window: {
      ...coverage,
      requested_minutes: minutes,
      requested_start_at: requestedStart,
      ended_at: endedAt,
      ...(availableFrom ? { available_from: availableFrom } : {}),
      ...(availableThrough ? { available_through: availableThrough } : {}),
      window_complete: windowComplete,
    },
    service: { running: service.running, stale: service.stale },
    coverage: {
      pass_count: passEntries.length,
      instrumented_pass_count: passEntries.filter((entry) => Array.isArray(entry.semantic_readings))
        .length,
      legacy_pass_count: passEntries.filter((entry) => !Array.isArray(entry.semantic_readings))
        .length,
      accepted_reading_count: accepted.length,
      cached_reading_count: cached.length,
    },
    outcomes: usage.outcomes,
    usage,
    quality,
    readings: summarizeReadings(accepted),
    stability: summarizeStability(accepted),
    limitations: [
      ...(omittedReadings > 0
        ? [`${omittedReadings} semantic readings were omitted at bounded log element boundaries.`]
        : []),
      ...(!windowComplete
        ? [
            "The log covers only part of the requested window. Counts include observed records only.",
          ]
        : []),
      ...(coverage.truncated
        ? [
            "Older records reached a file, byte or record limit. Check window_complete for the requested period.",
          ]
        : []),
      ...(coverage.malformed_records || coverage.unreadable_sources || coverage.partial_tail
        ? ["The scan skipped unreadable log data. Valid fields from damaged records still count."]
        : []),
      ...(quality.unknown_pass_count
        ? [
            `Passes without quality data (${quality.unknown_pass_count}) contribute no incident or summary counts.`,
          ]
        : []),
      ...(quality.explanation_ms.count < quality.failures_explained
        ? [
            `Explanation times were available for ${quality.explanation_ms.count} of ${quality.failures_explained} explanations.`,
          ]
        : []),
      "Failure counts track separate events. An explanation or recovery may refer to a failure from an earlier window.",
      "Summary counts are observations across passes. A summary can appear more than once.",
      "Expression frequency counts accepted model readings, not on-screen dwell time.",
      "Cue transitions can reflect real work changes; rapid reversals are review candidates, not proven flicker.",
      "Inference correctness requires labeled review and is not computed by this report.",
    ],
  };
}

function summarizeQuality(
  passes: readonly SemanticServiceLogEntry[],
  usage: SemanticUsageAggregate,
): SemanticSoakReportV1["quality"] {
  const result: SemanticSoakReportV1["quality"] = {
    pass_count: 0,
    unknown_pass_count: 0,
    failures_observed: 0,
    failures_explained: 0,
    failures_recovered: 0,
    missing_reason: 0,
    current_summaries: 0,
    stale_summaries: 0,
    explanation_ms: { count: 0 },
    invalid_reasons: usage.invalid_reasons,
  };
  const delays: number[] = [];
  for (const { quality } of passes) {
    if (!quality) {
      result.unknown_pass_count++;
      continue;
    }
    result.pass_count++;
    result.failures_observed += quality.failures_observed;
    result.failures_explained += quality.failures_explained;
    result.failures_recovered += quality.failures_recovered;
    result.missing_reason += quality.missing_reason;
    result.current_summaries += quality.current_summaries;
    result.stale_summaries += quality.stale_summaries;
    for (const ms of quality.explanation_ms) delays.push(ms);
  }
  if (delays.length) {
    delays.sort((a, b) => a - b);
    result.explanation_ms = {
      count: delays.length,
      p50: delays[Math.ceil(delays.length * 0.5) - 1],
      p95: delays[Math.ceil(delays.length * 0.95) - 1],
      max: delays.at(-1),
    };
  }
  return result;
}

function summarizeReadings(readings: readonly TimedReading[]): SemanticSoakReportV1["readings"] {
  const phaseCounts: Partial<Record<SemanticPhase, number>> = {};
  const expressionCounts: Partial<Record<SemanticExpressionCue | "abstained", number>> = {};
  const confidenceCounts: Partial<Record<SemanticConfidence, number>> = {};
  const byHarness: Partial<Record<SemanticHarness, number>> = {};
  for (const { reading } of readings) {
    increment(phaseCounts, reading.phase);
    increment(expressionCounts, reading.expression_cue ?? "abstained");
    if (reading.expression_confidence) increment(confidenceCounts, reading.expression_confidence);
    increment(byHarness, reading.source_harness);
  }
  return {
    phase_counts: phaseCounts,
    expression_counts: expressionCounts,
    expression_confidence_counts: confidenceCounts,
    by_harness: byHarness,
  };
}

function summarizeStability(readings: readonly TimedReading[]): SemanticSoakReportV1["stability"] {
  const bySubject = new Map<string, TimedReading[]>();
  for (const item of readings) {
    const subject = bySubject.get(item.reading.subject_id) ?? [];
    subject.push(item);
    bySubject.set(item.reading.subject_id, subject);
  }
  let repeatedSubjects = 0;
  let adjacentComparisons = 0;
  let unchangedCues = 0;
  let cueChanges = 0;
  let rapidReversals = 0;
  const transitions = new Map<
    string,
    {
      from: SemanticExpressionCue | "abstained";
      to: SemanticExpressionCue | "abstained";
      count: number;
    }
  >();
  for (const subjectReadings of bySubject.values()) {
    subjectReadings.sort((left, right) => left.captured_at.localeCompare(right.captured_at));
    if (subjectReadings.length > 1) repeatedSubjects += 1;
    for (let index = 1; index < subjectReadings.length; index += 1) {
      adjacentComparisons += 1;
      const from = cueOf(subjectReadings[index - 1]!.reading);
      const to = cueOf(subjectReadings[index]!.reading);
      if (from === to) {
        unchangedCues += 1;
      } else {
        cueChanges += 1;
        const key = `${from}\u0000${to}`;
        const current = transitions.get(key) ?? { from, to, count: 0 };
        current.count += 1;
        transitions.set(key, current);
      }
      if (index < 2) continue;
      const earlier = subjectReadings[index - 2]!;
      const middle = subjectReadings[index - 1]!;
      const latest = subjectReadings[index]!;
      if (
        cueOf(earlier.reading) === cueOf(latest.reading) &&
        cueOf(earlier.reading) !== cueOf(middle.reading) &&
        Date.parse(latest.captured_at) - Date.parse(earlier.captured_at) <=
          SEMANTIC_SOAK_REVERSAL_WINDOW_MS
      ) {
        rapidReversals += 1;
      }
    }
  }
  return {
    subject_count: bySubject.size,
    subjects_with_repeat_observations: repeatedSubjects,
    adjacent_comparisons: adjacentComparisons,
    unchanged_cues: unchangedCues,
    cue_changes: cueChanges,
    rapid_reversals: rapidReversals,
    ...(adjacentComparisons > 0
      ? { stable_repeat_rate: Number((unchangedCues / adjacentComparisons).toFixed(3)) }
      : {}),
    transitions: [...transitions.values()].sort(
      (left, right) =>
        right.count - left.count ||
        `${left.from}/${left.to}`.localeCompare(`${right.from}/${right.to}`),
    ),
  };
}

interface LogScan {
  bytesLeft: number;
  recordsLeft: number;
  coverage: LogCoverage;
  gap: boolean;
}

function readSemanticServiceLog(coordRoot: string, requestedStart: string) {
  const scan: LogScan = {
    bytesLeft: MAX_LOG_BYTES,
    recordsLeft: MAX_LOG_RECORDS,
    coverage: {
      truncated: false,
      malformed_records: 0,
      unreadable_sources: 0,
      partial_tail: false,
    },
    gap: false,
  };
  const shared: SemanticServiceLogEntry[] = [];
  const legacy: SemanticServiceLogEntry[] = [];
  const legacyPath = semanticPaths(coordRoot).log;
  const readLegacy = () => readLogSource(scan, legacy, requestedStart, legacyPath, "legacy");
  const useShared = coordEnv("SHARED_LOGS") !== "0";
  if (useShared) {
    const family = createStorageCatalog({ coord_root: coordRoot }).require("semantic-service-log");
    const directory = familyLogDirectory(family);
    const activePath = join(directory, "active.jsonl");
    const snapshot = () => {
      try {
        return readSegmentManifest(directory, family);
      } catch {
        scan.coverage.unreadable_sources++;
        return undefined;
      }
    };
    const manifest = snapshot();
    // A fallback writer can be newer than an inactive shared stream. Avoid
    // spending the whole budget on an old stream while the other is live.
    const legacyFirst = modifiedAt(legacyPath) > modifiedAt(activePath);
    if (legacyFirst) readLegacy();
    readLogSource(scan, shared, requestedStart, activePath, "shared");
    if (manifest) {
      for (let index = manifest.segments.length - 1; index >= 0; index--) {
        const oldest = shared.at(-1);
        if (scan.gap || (oldest && oldest.ts < requestedStart)) break;
        const segment = manifest.segments[index]!;
        // Deflate has no random access. Do not inflate a large archive to
        // retrieve its tail or skip across the gap to older observations.
        if (segment.bytes > scan.bytesLeft || !scan.recordsLeft) {
          scan.coverage.truncated = true;
          scan.gap = true;
          break;
        }
        readLogSource(
          scan,
          shared,
          requestedStart,
          join(directory, segment.file),
          "shared",
          segment,
        );
      }
      const after = snapshot();
      if (after && logManifestFingerprint(manifest) !== logManifestFingerprint(after)) {
        // Rotation during the scan can leave a gap. Keep observed records
        // without spending the same byte budget again on a second generation.
        scan.coverage.unreadable_sources++;
      }
    }
    if (!legacyFirst && (scan.bytesLeft || modifiedAt(legacyPath) >= Date.parse(requestedStart)))
      readLegacy();
  } else {
    readLegacy();
  }
  const { coverage } = scan;
  return {
    entries: mergeSemanticServiceEntries(shared, legacy),
    coverage,
    gap:
      scan.gap ||
      coverage.partial_tail ||
      coverage.malformed_records > 0 ||
      coverage.unreadable_sources > 0,
  };
}

function modifiedAt(path: string): number {
  try {
    return statSync(path, { throwIfNoEntry: false })?.mtimeMs ?? 0;
  } catch {
    // The attempted open below records an unreadable source.
    return 0;
  }
}

function readLogSource(
  scan: LogScan,
  entries: SemanticServiceLogEntry[],
  requestedStart: string,
  path: string,
  format: "legacy" | "shared",
  segment?: HarneryLogSegmentV1,
): void {
  const { coverage } = scan;
  try {
    if (!segment && !statSync(path, { throwIfNoEntry: false })) return;
    if (!scan.bytesLeft || !scan.recordsLeft) {
      coverage.truncated = true;
      scan.gap = true;
      return;
    }
    const { body, truncated } = readBoundedLogSource(
      path,
      scan,
      format === "legacy" ? LEGACY_TAIL_BYTES : ACTIVE_TAIL_BYTES,
      segment,
    );
    const first = entries.length;
    const lines = body.split("\n");
    if (lines.pop()) coverage.partial_tail = true;
    // The byte boundary may bisect a character or a record.
    if (truncated) lines.shift();
    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i]!;
      if (!line) continue;
      if (!scan.recordsLeft) {
        coverage.truncated = true;
        scan.gap ||= entries.length === first || entries.at(-1)!.ts > requestedStart;
        return;
      }
      scan.recordsLeft--;
      try {
        const entry = parseServiceEntry(line, format, coverage, requestedStart);
        entries.push(entry);
        // Each stream is append-only. Keep the preceding timestamp as
        // coverage evidence, without auditing old payloads on every query.
        if (entry.ts < requestedStart) break;
      } catch {
        coverage.malformed_records++;
      }
    }
    if (truncated) {
      coverage.truncated = true;
      scan.gap ||= entries.length === first || entries.at(-1)!.ts > requestedStart;
    }
  } catch {
    coverage.unreadable_sources++;
  }
}

function parseServiceEntry(
  line: string,
  format: "legacy" | "shared",
  coverage: LogCoverage,
  requestedStart: string,
): SemanticServiceLogEntry {
  const record = format === "shared" ? parseLogRecord(line) : undefined;
  if (record && record.family_id !== "semantic-service-log")
    throw new Error("Unexpected log family");
  const fields = objectValue(record ? record.fields : JSON.parse(line));
  const ts = record ? record.emitted_at : fields?.ts;
  const event = record ? record.event : fields?.event;
  if (!fields || !validTimestamp(ts) || typeof event !== "string")
    throw new Error("Invalid service record");
  const timestamp = new Date(ts).toISOString();
  if (timestamp < requestedStart) return { ts: timestamp, event };
  const usage = parseJsonField(fields.usage);
  const quality = parseJsonField(fields.quality);
  const readings = parseJsonField(fields.semantic_readings);
  const validReadings = Array.isArray(readings)
    ? readings.filter(isSemanticSoakReading)
    : undefined;
  const entry: SemanticServiceLogEntry = {
    ts: timestamp,
    event,
    model_calls: nonNegativeInteger(fields.model_calls),
    cache_hits: nonNegativeInteger(fields.cache_hits),
    usage: isSemanticUsageAggregate(usage) ? usage : undefined,
    quality: isSemanticSoakQuality(quality) ? quality : undefined,
    semantic_readings: validReadings,
    semantic_readings_truncated: fields.semantic_readings_truncated === true,
    semantic_readings_omitted: nonNegativeInteger(fields.semantic_readings_omitted),
  };
  if (
    (fields.usage !== undefined && !entry.usage) ||
    (fields.quality !== undefined && !entry.quality) ||
    (fields.semantic_readings !== undefined &&
      (!Array.isArray(readings) || readings.length !== validReadings?.length))
  ) {
    coverage.malformed_records++;
  }
  return entry;
}

function mergeSemanticServiceEntries(
  shared: readonly SemanticServiceLogEntry[],
  legacy: readonly SemanticServiceLogEntry[],
): SemanticServiceLogEntry[] {
  const merged = new Map<string, SemanticServiceLogEntry>();
  for (const entry of shared) merged.set(logEntryIdentity(entry), entry);
  for (const entry of legacy) {
    const identity = logEntryIdentity(entry);
    if (!merged.has(identity)) merged.set(identity, entry);
  }
  return [...merged.entries()]
    .sort(
      ([leftIdentity, left], [rightIdentity, right]) =>
        left.ts.localeCompare(right.ts) || leftIdentity.localeCompare(rightIdentity),
    )
    .map(([, entry]) => entry);
}

function logEntryIdentity(entry: SemanticServiceLogEntry): string {
  return createHash("sha256")
    .update(
      stableJson([
        entry.ts,
        entry.event,
        entry.model_calls ?? null,
        entry.cache_hits ?? null,
        entry.usage ?? null,
        entry.quality ?? null,
        entry.semantic_readings ?? null,
        entry.semantic_readings_truncated ?? false,
        entry.semantic_readings_omitted ?? 0,
      ]),
    )
    .digest("hex");
}

function readBoundedLogSource(
  path: string,
  scan: LogScan,
  tailBytes: number,
  segment?: HarneryLogSegmentV1,
): { body: string; truncated: boolean } {
  const descriptor = openSync(path, "r");
  try {
    const stat = fstatSync(descriptor);
    if (!stat.isFile()) throw new Error("Expected a log file");
    const size = Math.min(stat.size, scan.bytesLeft, segment ? stat.size : tailBytes);
    if (segment && stat.size > size) throw new Error("Compressed segment exceeds the scan budget");
    // Charge both compressed input and inflation against the same upper
    // bound, including on short reads, corrupt gzip or a digest mismatch.
    scan.bytesLeft -= Math.max(size, segment?.bytes ?? 0);
    const buffer = Buffer.allocUnsafe(size);
    let offset = 0;
    while (offset < size) {
      const count = readSync(descriptor, buffer, offset, size - offset, stat.size - size + offset);
      if (!count) throw new Error("Short log read");
      offset += count;
    }
    if (!segment) return { body: buffer.toString("utf8"), truncated: size < stat.size };
    const body = gunzipSync(buffer, { maxOutputLength: segment.bytes });
    if (
      body.length !== segment.bytes ||
      createHash("sha256").update(body).digest("hex") !== segment.sha256
    ) {
      throw new Error("Invalid log segment");
    }
    return { body: body.toString("utf8"), truncated: false };
  } finally {
    closeSync(descriptor);
  }
}

function parseJsonField(value: unknown): unknown {
  if (typeof value !== "string") return value;
  try {
    return JSON.parse(value) as unknown;
  } catch {
    return undefined;
  }
}

function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.entries(value as Record<string, unknown>)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, child]) => `${JSON.stringify(key)}:${stableJson(child)}`)
      .join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

function semanticSubjectId(generationId: string): string {
  return `subject_${createHash("sha256").update(generationId).digest("hex").slice(0, SUBJECT_DIGEST_LENGTH)}`;
}

function cueOf(reading: SemanticSoakReadingV1): SemanticExpressionCue | "abstained" {
  return reading.expression_cue ?? "abstained";
}

function increment<T extends string>(target: Partial<Record<T, number>>, key: T): void {
  target[key] = (target[key] ?? 0) + 1;
}

function positiveMinutes(value: number): number {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new Error("minutes must be a positive integer");
  }
  return value;
}

function isSemanticSoakQuality(value: unknown): value is SemanticSoakQuality {
  const row = objectValue(value);
  return (
    !!row &&
    nonNegativeInteger(row.failures_observed) !== undefined &&
    nonNegativeInteger(row.failures_explained) !== undefined &&
    nonNegativeInteger(row.failures_recovered) !== undefined &&
    nonNegativeInteger(row.missing_reason) !== undefined &&
    (row.missing_reason as number) <= (row.failures_observed as number) &&
    nonNegativeInteger(row.current_summaries) !== undefined &&
    nonNegativeInteger(row.stale_summaries) !== undefined &&
    Array.isArray(row.explanation_ms) &&
    row.explanation_ms.length <= (row.failures_explained as number) &&
    row.explanation_ms.every((value) => nonNegativeInteger(value) !== undefined)
  );
}

function isSemanticUsageAggregate(value: unknown): value is SemanticUsageAggregate {
  const row = objectValue(value);
  return (
    !!row &&
    nonNegativeInteger(row.call_count) !== undefined &&
    nonNegativeInteger(row.unreported_calls) !== undefined &&
    isUsageOutcomes(row.outcomes) &&
    (row.invalid_reasons === undefined || isInvalidReasons(row.invalid_reasons)) &&
    isTokenTotals(row.native_tokens) &&
    isTokenTotals(row.estimated_tokens) &&
    Array.isArray(row.breakdowns) &&
    row.breakdowns.every(isUsageBreakdown)
  );
}

function isSemanticSoakReading(value: unknown): value is SemanticSoakReadingV1 {
  const row = objectValue(value);
  return (
    !!row &&
    typeof row.subject_id === "string" &&
    /^subject_[a-f0-9]{16}$/.test(row.subject_id) &&
    validTimestamp(row.generated_at) &&
    (row.origin === "model-call" || row.origin === "cache") &&
    member(SEMANTIC_HARNESSES, row.source_harness) &&
    (row.reader_harness === undefined || member(SEMANTIC_HARNESSES, row.reader_harness)) &&
    member(SEMANTIC_CONFIGURED_MODELS, row.configured_model) &&
    member(SEMANTIC_PHASES, row.phase) &&
    confidence(row.phase_confidence) &&
    (row.expression_cue === undefined || member(SEMANTIC_EXPRESSION_CUES, row.expression_cue)) &&
    (row.expression_confidence === undefined || confidence(row.expression_confidence))
  );
}

function isUsageOutcomes(value: unknown): boolean {
  const row = objectValue(value);
  return (
    !!row &&
    Object.keys(row).length === 4 &&
    ["accepted", "invalid", "unavailable", "deferred"].every(
      (key) => nonNegativeInteger(row[key]) !== undefined,
    )
  );
}

function isInvalidReasons(value: unknown): boolean {
  const row = objectValue(value);
  return (
    !!row &&
    Object.entries(row).every(
      ([key, count]) =>
        member(SEMANTIC_INVALID_REASON_CODES, key) && nonNegativeInteger(count) !== undefined,
    )
  );
}

function isTokenTotals(value: unknown): boolean {
  const row = objectValue(value);
  if (!row) return false;
  return Object.entries(row).every(
    ([key, count]) =>
      [
        "input_tokens",
        "cached_input_tokens",
        "cache_creation_input_tokens",
        "output_tokens",
        "reasoning_tokens",
        "total_tokens",
      ].includes(key) && nonNegativeInteger(count) !== undefined,
  );
}

function isUsageBreakdown(value: unknown): boolean {
  const row = objectValue(value);
  return (
    !!row &&
    // The usage merger copies whole breakdowns. Keep unexpected fields and
    // free-form rejection details out of the exported report.
    Object.keys(row).every((key) =>
      [
        "harness",
        "configured_model",
        "resolved_model_id",
        "model_attestation",
        "call_count",
        "unreported_calls",
        "outcomes",
        "native_tokens",
        "estimated_tokens",
        "invalid_reasons",
      ].includes(key),
    ) &&
    (row.harness === undefined || member(SEMANTIC_HARNESSES, row.harness)) &&
    (row.configured_model === undefined ||
      member(SEMANTIC_CONFIGURED_MODELS, row.configured_model)) &&
    (row.resolved_model_id === undefined ||
      (typeof row.resolved_model_id === "string" &&
        /^[a-zA-Z0-9][a-zA-Z0-9./:+@_-]{0,159}$/.test(row.resolved_model_id))) &&
    (row.model_attestation === undefined ||
      row.model_attestation === "verified" ||
      row.model_attestation === "requested-only") &&
    nonNegativeInteger(row.call_count) !== undefined &&
    nonNegativeInteger(row.unreported_calls) !== undefined &&
    isUsageOutcomes(row.outcomes) &&
    isTokenTotals(row.native_tokens) &&
    isTokenTotals(row.estimated_tokens) &&
    isInvalidReasons(row.invalid_reasons)
  );
}

function objectValue(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function nonNegativeInteger(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

function validTimestamp(value: unknown): value is string {
  return typeof value === "string" && Number.isFinite(Date.parse(value));
}

function member<T extends string>(values: readonly T[], value: unknown): value is T {
  return typeof value === "string" && values.includes(value as T);
}

function confidence(value: unknown): value is SemanticConfidence {
  return value === "high" || value === "medium" || value === "low";
}
