import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { removeDir } from "../../../tests/helpers/remove-dir.ts";
import { createStorageCatalog } from "../storage/catalog.ts";
import { encodeLogRecord, type HarneryLogRecordV1 } from "../storage/jsonl.ts";
import { legacyLogFields } from "../storage/logger.ts";
import { FileSegmentSink } from "../storage/segments.ts";
import type { SemanticAgentReadModelV2 } from "./contract.ts";
import { SEMANTIC_PROMPT_CONTRACT_VERSION } from "./contract.ts";
import { readSemanticSoakReport, semanticSoakReadings } from "./soak.ts";
import { semanticPaths, writeSemanticAgentDocument } from "./storage.ts";

const roots: string[] = [];
const generationId = "gen_01922e33-7abc-7def-8abc-0123456789ab";
const originalSharedLogs = process.env.HARNERY_SHARED_LOGS;
const interval = { minutes: 10, now: new Date("2026-08-24T10:10:00.000Z") };

afterEach(() => {
  if (originalSharedLogs === undefined) delete process.env.HARNERY_SHARED_LOGS;
  else process.env.HARNERY_SHARED_LOGS = originalSharedLogs;
  for (const root of roots.splice(0)) removeDir(root);
});

describe("semantic soak", () => {
  test("projects accepted readings without stable ledger identifiers or prose", () => {
    const root = fixture();
    writeSemanticAgentDocument(root, acceptedDocument());

    const readings = semanticSoakReadings(root, [
      {
        generation_id: generationId,
        source_harness: "claude-code",
        configured_model: "gpt-5.6-luna",
        action: "accepted",
        model_call: true,
      },
    ]);

    expect(readings).toEqual([
      {
        subject_id: expect.stringMatching(/^subject_[a-f0-9]{16}$/),
        generated_at: "2026-08-24T10:00:00.000Z",
        source_harness: "claude-code",
        reader_harness: "codex",
        configured_model: "gpt-5.6-luna",
        resolved_model_id: "gpt-5.6-luna",
        model_attestation: "requested-only",
        origin: "model-call",
        phase: "verifying",
        phase_confidence: "high",
        expression_cue: "verifying",
        expression_confidence: "medium",
      },
    ]);
    expect(JSON.stringify(readings)).not.toContain(generationId);
    expect(JSON.stringify(readings)).not.toContain("Verify the semantic contract");
  });

  test("summarizes interval usage, cue frequency, and rapid reversals", () => {
    const root = fixture();
    const path = semanticPaths(root).log;
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(
      path,
      `${[
        { schema_version: 1, ts: "2026-08-24T09:55:00.000Z", event: "service_started" },
        pass("2026-08-24T10:00:00.000Z", "verifying", "accepted", 100),
        pass("2026-08-24T10:04:00.000Z", "planning", "accepted", 100),
        pass("2026-08-24T10:08:00.000Z", "verifying", "accepted", 100),
        legacyPass("2026-08-24T10:09:00.000Z"),
      ]
        .map((row) => JSON.stringify(row))
        .join("\n")}\n`,
    );

    const report = readSemanticSoakReport(root, {
      minutes: 10,
      now: new Date("2026-08-24T10:10:00.000Z"),
    });

    expect(report.window).toMatchObject({ window_complete: true });
    expect(report.coverage).toEqual({
      pass_count: 4,
      instrumented_pass_count: 3,
      legacy_pass_count: 1,
      accepted_reading_count: 3,
      cached_reading_count: 0,
    });
    expect(report.outcomes).toEqual({ accepted: 3, invalid: 1, unavailable: 0, deferred: 0 });
    expect(report.usage).toMatchObject({
      call_count: 4,
      native_tokens: { input_tokens: 350, output_tokens: 35 },
    });
    expect(report.readings).toMatchObject({
      phase_counts: { verifying: 2, planning: 1 },
      expression_counts: { verifying: 2, planning: 1 },
      expression_confidence_counts: { medium: 3 },
      by_harness: { codex: 3 },
    });
    expect(report.stability).toMatchObject({
      subject_count: 1,
      subjects_with_repeat_observations: 1,
      adjacent_comparisons: 2,
      unchanged_cues: 0,
      cue_changes: 2,
      rapid_reversals: 1,
      stable_repeat_rate: 0,
      transitions: [
        { from: "planning", to: "verifying", count: 1 },
        { from: "verifying", to: "planning", count: 1 },
      ],
    });
  });

  test("merges manifest-backed shared generations with unique historical entries", async () => {
    delete process.env.HARNERY_SHARED_LOGS;
    const root = fixture();
    const family = createStorageCatalog({ coord_root: root }).require("semantic-service-log");
    const directory = join(root, ".harnery", "logs", "semantic-service");
    const sink = new FileSegmentSink({ directory, family, max_segment_bytes: 1 });
    const first = pass("2026-08-24T10:00:00.000Z", "verifying", "accepted", 100);
    const second = pass("2026-08-24T10:04:00.000Z", "planning", "accepted", 100);
    await sink.append([sharedPassRecord(family, 1, first)]);
    await sink.append([sharedPassRecord(family, 2, second)]);

    const legacy = semanticPaths(root).log;
    mkdirSync(dirname(legacy), { recursive: true });
    writeFileSync(
      legacy,
      `${[
        { schema_version: 1, ts: "2026-08-24T09:55:00.000Z", event: "service_started" },
        first,
        pass("2026-08-24T10:08:00.000Z", "verifying", "accepted", 100),
      ]
        .map((row) => JSON.stringify(row))
        .join("\n")}\n`,
    );
    mkdirSync(join(directory, "segments"), { recursive: true });
    writeFileSync(join(directory, "segments", "unmanifested.jsonl.gz"), "ignored");

    const report = readSemanticSoakReport(root, {
      minutes: 10,
      now: new Date("2026-08-24T10:10:00.000Z"),
    });
    expect(report.coverage).toMatchObject({
      pass_count: 3,
      instrumented_pass_count: 3,
      legacy_pass_count: 0,
      accepted_reading_count: 3,
    });
    expect(report.outcomes.accepted).toBe(3);
    expect(report.window.window_complete).toBeTrue();
  });

  test("reads only the bounded legacy stream when shared logging is rolled back", async () => {
    process.env.HARNERY_SHARED_LOGS = "0";
    const root = fixture();
    const family = createStorageCatalog({ coord_root: root }).require("semantic-service-log");
    const directory = join(root, ".harnery", "logs", "semantic-service");
    const sink = new FileSegmentSink({ directory, family });
    await sink.append([
      sharedPassRecord(family, 1, pass("2026-08-24T10:00:00.000Z", "verifying", "accepted", 100)),
    ]);
    const legacy = semanticPaths(root).log;
    mkdirSync(dirname(legacy), { recursive: true });
    writeFileSync(legacy, `${JSON.stringify(legacyPass("2026-08-24T10:01:00.000Z"))}\n`);

    const report = readSemanticSoakReport(root, {
      minutes: 10,
      now: new Date("2026-08-24T10:10:00.000Z"),
    });
    expect(report.coverage.pass_count).toBe(1);
    expect(report.outcomes).toEqual({ accepted: 0, invalid: 1, unavailable: 0, deferred: 0 });
  });

  test("reads the active tail before archives and skips the split leading record", () => {
    delete process.env.HARNERY_SHARED_LOGS;
    const root = fixture();
    const family = createStorageCatalog({ coord_root: root }).require("semantic-service-log");
    const directory = join(root, ".harnery", "logs", "semantic-service");
    mkdirSync(directory, { recursive: true });
    const old = sharedPassRecord(
      family,
      1,
      pass("2026-08-24T09:45:00.000Z", "planning", "accepted", 1),
    );
    const recent = sharedPassRecord(
      family,
      2,
      pass("2026-08-24T10:05:00.000Z", "verifying", "accepted", 3),
    );
    writeFileSync(
      join(directory, "active.jsonl"),
      old.toString().repeat(Math.ceil((2 * 1024 * 1024) / old.byteLength) + 1) + recent,
    );

    const report = readSemanticSoakReport(root, interval);
    expect(report.window).toMatchObject({
      available_through: "2026-08-24T10:05:00.000Z",
      truncated: true,
      malformed_records: 0,
      partial_tail: false,
      window_complete: true,
    });
    expect(report.usage.native_tokens.input_tokens).toBe(3);
    expect(report.coverage.pass_count).toBe(1);
  });

  test("keeps a busy hour above the legacy half-MiB limit across a rotation", async () => {
    delete process.env.HARNERY_SHARED_LOGS;
    const root = fixture();
    const family = createStorageCatalog({ coord_root: root }).require("semantic-service-log");
    const directory = join(root, ".harnery", "logs", "semantic-service");
    const boundary = sharedPassRecord(
      family,
      1,
      pass("2026-08-24T09:59:59.000Z", "planning", "accepted", 1),
    );
    const rows = Array.from({ length: 240 }, (_, i) =>
      sharedPassRecord(
        family,
        i + 2,
        pass(
          new Date(Date.parse("2026-08-24T10:00:00.000Z") + i * 15000).toISOString(),
          "verifying",
          "accepted",
          10,
        ),
        undefined,
        "x".repeat(1600),
      ),
    );
    const sink = new FileSegmentSink({ directory, family });
    await sink.append([boundary, ...rows.slice(0, 20)]);
    const rotate = new FileSegmentSink({ directory, family, max_segment_bytes: 1 });
    await rotate.append([rows[20]!]);
    const body = Buffer.concat(rows.slice(20));
    expect(body.byteLength).toBeGreaterThan(512 * 1024);
    writeFileSync(join(directory, "active.jsonl"), body);
    const report = readSemanticSoakReport(root, {
      minutes: 60,
      now: new Date("2026-08-24T11:00:00.000Z"),
    });
    expect(report.window.window_complete).toBe(true);
    expect(report.coverage.pass_count).toBe(240);
  });

  test("keeps active and newest sealed passes when an older archive exceeds the inflation budget", async () => {
    delete process.env.HARNERY_SHARED_LOGS;
    const root = fixture();
    const family = createStorageCatalog({ coord_root: root }).require("semantic-service-log");
    const directory = join(root, ".harnery", "logs", "semantic-service");
    const old = sharedPassRecord(
      family,
      1,
      pass("2026-08-24T09:55:00.000Z", "verifying", "accepted", 100),
    );
    const records = Math.ceil((12.5 * 1024 * 1024 + 1) / old.byteLength);
    const sink = new FileSegmentSink({
      directory,
      family,
      max_segment_bytes: old.byteLength * records,
    });
    await sink.append(Array(records).fill(old));
    const second = sharedPassRecord(
      family,
      2,
      pass("2026-08-24T10:01:00.000Z", "planning", "accepted", 2),
    );
    await sink.append([second]);
    const rotate = new FileSegmentSink({ directory, family, max_segment_bytes: 1 });
    await rotate.append([
      sharedPassRecord(family, 3, pass("2026-08-24T10:04:00.000Z", "verifying", "accepted", 3)),
    ]);

    const report = readSemanticSoakReport(root, interval);
    expect(report.window).toMatchObject({
      truncated: true,
      window_complete: false,
      unreadable_sources: 0,
      available_from: "2026-08-24T10:01:00.000Z",
    });
    expect(report.coverage.pass_count).toBe(2);
    expect(report.usage.native_tokens.input_tokens).toBe(5);
    expect(report.stability.transitions).toEqual([{ from: "planning", to: "verifying", count: 1 }]);
  });

  test("retains valid passes around a corrupt gzip but never claims uninterrupted coverage", async () => {
    delete process.env.HARNERY_SHARED_LOGS;
    const root = fixture();
    const family = createStorageCatalog({ coord_root: root }).require("semantic-service-log");
    const directory = join(root, ".harnery", "logs", "semantic-service");
    const sink = new FileSegmentSink({ directory, family, max_segment_bytes: 1 });
    for (const [i, time] of ["09:55", "10:01", "10:04"].entries()) {
      await sink.append([
        sharedPassRecord(
          family,
          i + 1,
          pass(`2026-08-24T${time}:00.000Z`, "verifying", "accepted", 100),
        ),
      ]);
    }
    const segments = join(directory, "segments");
    writeFileSync(join(segments, readdirSync(segments).sort()[1]!), "bad gzip");
    const report = readSemanticSoakReport(root, interval);
    expect(report.window).toMatchObject({
      available_from: "2026-08-24T09:55:00.000Z",
      unreadable_sources: 1,
      window_complete: false,
    });
    expect(report.coverage.pass_count).toBe(1);
  });

  test("keeps the latest legacy passes within both bounds, including in rollback mode", () => {
    process.env.HARNERY_SHARED_LOGS = "0";
    const root = fixture();
    const path = semanticPaths(root).log;
    mkdirSync(dirname(path), { recursive: true });
    const latest = JSON.stringify(legacyPass("2026-08-24T10:09:00.000Z"));
    const old = JSON.stringify({ ts: "2026-08-24T09:59:00.000Z", event: "old" });
    writeFileSync(path, `${old}\n${"x\n".repeat(10_000)}${latest}\n`);
    const limited = readSemanticSoakReport(root, interval);
    expect(limited.window).toMatchObject({
      truncated: true,
      malformed_records: 9999,
      window_complete: false,
    });
    expect(limited.coverage.pass_count).toBe(1);
    writeFileSync(path, `${"x".repeat(600_000)}\n${latest}\n`);
    const tail = readSemanticSoakReport(root, interval);
    expect(tail.window).toMatchObject({
      truncated: true,
      malformed_records: 0,
      window_complete: false,
    });
    expect(tail.coverage.pass_count).toBe(1);
  });

  test("aggregates observed quality and known latency across shared and fallback logs", async () => {
    delete process.env.HARNERY_SHARED_LOGS;
    const root = fixture();
    const family = createStorageCatalog({ coord_root: root }).require("semantic-service-log");
    const directory = join(root, ".harnery", "logs", "semantic-service");
    const sink = new FileSegmentSink({ directory, family });
    const quality = {
      failures_observed: 0,
      failures_explained: 3,
      failures_recovered: 2,
      missing_reason: 0,
      current_summaries: 3,
      stale_summaries: 1,
      explanation_ms: [1300, 0, 240],
    };
    const first = pass("2026-08-24T10:02:00.000Z", "verifying", "accepted", 10);
    await sink.append([sharedPassRecord(family, 1, first, quality)]);
    const legacy = semanticPaths(root).log;
    mkdirSync(dirname(legacy), { recursive: true });
    writeFileSync(
      legacy,
      `${[
        { ...first, quality },
        {
          ...legacyPass("2026-08-24T10:03:00.000Z"),
          quality: {
            ...quality,
            failures_observed: 1,
            missing_reason: 1,
            failures_explained: 2,
            explanation_ms: [80],
          },
        },
        legacyPass("2026-08-24T10:04:00.000Z"),
        { ...first, ts: "2026-08-24T10:05:00.000Z", quality: { ...quality, explanation_ms: [-1] } },
        { ...first, ts: "2026-08-24T10:11:00.000Z", quality },
      ]
        .map((row) => JSON.stringify(row))
        .join("\n")}\n`,
    );
    const report = readSemanticSoakReport(root, interval);
    expect(report.quality).toEqual({
      pass_count: 2,
      unknown_pass_count: 2,
      failures_observed: 1,
      failures_explained: 5,
      failures_recovered: 4,
      missing_reason: 1,
      current_summaries: 6,
      stale_summaries: 2,
      explanation_ms: { count: 4, p50: 80, p95: 1300, max: 1300 },
      invalid_reasons: { schema: 2 },
    });
    expect(report.window.malformed_records).toBe(1);
    expect(report.limitations).toContain(
      "Explanation times were available for 4 of 5 explanations.",
    );
  });

  test("separates measured zero from clipped, oversized and absent quality data", async () => {
    delete process.env.HARNERY_SHARED_LOGS;
    const root = fixture();
    const family = createStorageCatalog({ coord_root: root }).require("semantic-service-log");
    const directory = join(root, ".harnery", "logs", "semantic-service");
    const sink = new FileSegmentSink({ directory, family });
    const zero = {
      failures_observed: 0,
      failures_explained: 0,
      failures_recovered: 0,
      current_summaries: 0,
      stale_summaries: 0,
      missing_reason: 0,
      explanation_ms: [],
    };
    const rows = [
      zero,
      '{"failures_observed":3,"explanation_ms":[',
      { ...zero, failures_explained: 3000, explanation_ms: Array(3000).fill(1) },
      undefined,
    ];
    await sink.append(
      rows.map((quality, i) =>
        sharedPassRecord(
          family,
          i + 1,
          pass(`2026-08-24T10:0${i}:00.000Z`, "verifying", "accepted", 1),
          quality,
        ),
      ),
    );
    const report = readSemanticSoakReport(root, interval);
    expect(report.coverage.accepted_reading_count).toBe(4);
    expect(report.window.malformed_records).toBe(1);
    expect(report.quality).toMatchObject({
      pass_count: 1,
      unknown_pass_count: 3,
      failures_observed: 0,
      failures_explained: 0,
      explanation_ms: { count: 0 },
    });
  });

  test("bad payloads older than the requested interval cannot invalidate a complete hour", () => {
    const root = fixture();
    const path = semanticPaths(root).log;
    mkdirSync(dirname(path), { recursive: true });
    const old = { ts: "2026-08-24T09:59:59.000Z", event: "pass", usage: "malformed" };
    const recent = legacyPass("2026-08-24T10:00:00.000Z");
    writeFileSync(
      path,
      `old-invalid-line
${JSON.stringify(old)}
${JSON.stringify(recent)}
`,
    );
    const report = readSemanticSoakReport(root, interval);
    expect(report.window).toMatchObject({ window_complete: true, malformed_records: 0 });
    expect(report.coverage.pass_count).toBe(1);
  });

  test("skips partial and malformed lines without exposing arbitrary rejection details", () => {
    const root = fixture();
    const path = semanticPaths(root).log;
    mkdirSync(dirname(path), { recursive: true });
    const row = legacyPass("2026-08-24T10:03:00.000Z");
    const unsafe = {
      ...row,
      usage: { ...row.usage, invalid_reasons: { "private task text": 1 } },
      semantic_readings_omitted: "private task text",
    };
    writeFileSync(
      path,
      [
        JSON.stringify({ ts: "2026-08-24T09:59:00.000Z", event: "service_started" }),
        "{not JSON",
        JSON.stringify(unsafe),
        JSON.stringify(row),
        '{"ts":"private task text',
      ].join("\n"),
    );
    const report = readSemanticSoakReport(root, interval);
    expect(report.window).toMatchObject({
      malformed_records: 2,
      partial_tail: true,
      window_complete: false,
    });
    expect(report.quality).toMatchObject({
      pass_count: 0,
      unknown_pass_count: 2,
      explanation_ms: { count: 0 },
      invalid_reasons: { schema: 1 },
    });
    expect(report.quality.explanation_ms.p50).toBeUndefined();
    expect(JSON.stringify(report)).not.toContain("private task text");
  });
});

function fixture(): string {
  const root = mkdtempSync(join(tmpdir(), "harnery-semantic-soak-"));
  roots.push(root);
  return root;
}

function acceptedDocument(): SemanticAgentReadModelV2 {
  const evidence = "evt_01922e33-7abc-7def-8abc-0123456789ab";
  const field = <T>(value: T, confidence: "high" | "medium") => ({
    value,
    basis: "model-synthesis" as const,
    confidence,
    evidence_event_ids: [evidence],
  });
  return {
    schema_version: 2,
    instance_id: "inst_fixture",
    generation_id: generationId,
    source: {
      ledger_genesis_id: "gex_fixture",
      evidence_digest: `sha256:${"a".repeat(64)}`,
      observed_through_event_id: evidence,
      observed_through_ts: "2026-08-24T09:59:59.000Z",
    },
    generated_at: "2026-08-24T10:00:00.000Z",
    reader_outcome: "accepted",
    reader: {
      harness: "codex",
      configured_model: "gpt-5.6-luna",
      resolved_model_id: "gpt-5.6-luna",
      model_attestation: "requested-only",
      prompt_contract_version: SEMANTIC_PROMPT_CONTRACT_VERSION,
    },
    meaning: {
      headline: field("Verifying", "high"),
      summary: field("Verify the semantic contract", "high"),
      phase: field("verifying" as const, "high"),
      expression_cue: field("verifying" as const, "medium"),
    },
  };
}

function pass(ts: string, cue: "verifying" | "planning", outcome: "accepted", inputTokens: number) {
  return {
    schema_version: 1,
    ts,
    event: "pass",
    semantic_readings: [
      {
        subject_id: "subject_0123456789abcdef",
        generated_at: ts,
        source_harness: "codex",
        configured_model: "gpt-5.6-luna",
        origin: "model-call",
        phase: cue,
        phase_confidence: "high",
        expression_cue: cue,
        expression_confidence: "medium",
      },
    ],
    usage: usage(outcome, inputTokens, Math.floor(inputTokens / 10)),
  };
}

function legacyPass(ts: string) {
  return {
    schema_version: 1,
    ts,
    event: "pass",
    usage: usage("invalid", 50, 5),
  };
}

function usage(outcome: "accepted" | "invalid", input: number, output: number) {
  return {
    call_count: 1,
    outcomes: {
      accepted: outcome === "accepted" ? 1 : 0,
      invalid: outcome === "invalid" ? 1 : 0,
      unavailable: 0,
      deferred: 0,
    },
    invalid_reasons: outcome === "invalid" ? { schema: 1 } : {},
    native_tokens: { input_tokens: input, output_tokens: output },
    estimated_tokens: {},
    unreported_calls: 0,
    breakdowns: [],
  };
}

function sharedPassRecord(
  family: ReturnType<typeof createStorageCatalog>["families"][number],
  sequence: number,
  row: ReturnType<typeof pass>,
  quality?: unknown,
  metrics?: string,
): Buffer {
  const record: HarneryLogRecordV1 = {
    schema: "harnery.log-record/v1",
    kind: "record",
    emitted_at: row.ts,
    family_id: family.id,
    policy_version: family.policy.policy_version,
    component_id: "semantic-service",
    level: "info",
    event: row.event,
    writer_id: "semantic-soak-fixture",
    writer_seq: sequence,
    context: {},
    fields: {
      ...legacyLogFields({ quality }),
      ...(metrics ? { harness_metrics: metrics } : {}),
      usage: JSON.stringify(row.usage),
      semantic_readings: JSON.stringify(row.semantic_readings),
    },
  };
  return encodeLogRecord(record, family);
}
