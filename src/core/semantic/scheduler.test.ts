import { describe, expect, test } from "bun:test";
import {
  SEMANTIC_MIN_AMBIENT_GENERATION_CALL_INTERVAL_MS,
  SEMANTIC_MIN_PRIORITY_GENERATION_CALL_INTERVAL_MS,
  selectSemanticPending,
  semanticGenerationCallEligible,
  semanticPendingCallIntervalMs,
  semanticPendingPassDue,
  semanticPriorityBand,
  semanticRateCap,
  semanticReaderCooldown,
} from "./scheduler.ts";

const pending = (generationId: string, pendingSince = "2026-08-22T20:00:00.000Z") => ({
  generation_id: generationId,
  evidence_digest: `sha256:${"a".repeat(64)}` as const,
  band: 2 as const,
  pending_since: pendingSince,
});

describe("semantic fair scheduler", () => {
  test("two consecutive outages pause only that model until the retry time", () => {
    const at = "2026-08-22T20:00:00.000Z";
    const now = Date.parse(at);
    const reader = {
      harness: "codex",
      configured_model: "gpt-5.6-luna",
      available: true,
      discovered_at: at,
    } as const;
    const failure = {
      generation_id: "gen_a",
      started_at: at,
      source_harness: reader.harness,
      configured_model: reader.configured_model,
      outcome: "unavailable",
      reason_code: "model_unavailable",
    } as const;
    expect(semanticReaderCooldown([failure], reader, now)).toBeUndefined();
    const interrupted = [failure, { ...failure, outcome: "accepted" as const }, failure];
    expect(semanticReaderCooldown(interrupted, reader, now)).toBeUndefined();
    const history = [
      failure,
      { ...failure, source_harness: "cursor" as const, outcome: "accepted" as const },
      failure,
    ];
    expect(semanticReaderCooldown(history, reader, now)).toBe("model_unavailable");
    expect(semanticReaderCooldown(history, reader, now + 300_000)).toBeUndefined();
  });

  test("serves first-band items in a stable round robin", () => {
    const pending = [
      {
        generation_id: "gen_a",
        evidence_digest: `sha256:${"a".repeat(64)}` as const,
        band: 1 as const,
        pending_since: "2026-08-22T20:00:00.000Z",
      },
      {
        generation_id: "gen_b",
        evidence_digest: `sha256:${"b".repeat(64)}` as const,
        band: 1 as const,
        pending_since: "2026-08-22T20:00:01.000Z",
      },
      {
        generation_id: "gen_c",
        evidence_digest: `sha256:${"c".repeat(64)}` as const,
        band: 1 as const,
        pending_since: "2026-08-22T20:00:02.000Z",
      },
      {
        generation_id: "gen_d",
        evidence_digest: `sha256:${"d".repeat(64)}` as const,
        band: 2 as const,
        pending_since: "2026-08-22T19:59:00.000Z",
      },
    ];
    expect(selectSemanticPending(pending)?.generation_id).toBe("gen_a");
    expect(selectSemanticPending(pending, "gen_a")?.generation_id).toBe("gen_b");
    expect(selectSemanticPending(pending, "gen_b")?.generation_id).toBe("gen_c");
    expect(selectSemanticPending(pending, "gen_c")?.generation_id).toBe("gen_a");
    expect(selectSemanticPending(pending, "gen_missing")?.generation_id).toBe("gen_a");
  });

  test("covers every pending generation before refreshing a hot generation", () => {
    const queue = [
      {
        generation_id: "gen_hot",
        evidence_digest: `sha256:${"a".repeat(64)}` as const,
        band: 1 as const,
        pending_since: "2026-08-22T20:00:00.000Z",
      },
      pending("gen_waiting", "2026-08-22T20:00:01.000Z"),
    ];
    const history = [{ generation_id: "gen_hot", started_at: "2026-08-22T20:00:30.000Z" }];

    expect(selectSemanticPending(queue, "gen_hot", history)?.generation_id).toBe("gen_waiting");
  });

  test("hard-caps any configured hourly limit and names the next eligible time", () => {
    const history = Array.from({ length: 120 }, () => ({
      generation_id: "gen_a",
      started_at: "2026-08-22T20:00:00.000Z",
    }));
    expect(semanticRateCap(history, Date.parse("2026-08-22T20:30:00.000Z"), 10_000)).toEqual({
      available: 0,
      eligible_after: "2026-08-22T21:00:00.000Z",
    });
  });

  test("holds one hot generation for two minutes without delaying its peers", () => {
    const history = [{ generation_id: "gen_a", started_at: "2026-08-22T20:00:00.000Z" }];
    expect(
      semanticGenerationCallEligible(history, "gen_a", Date.parse("2026-08-22T20:01:59.999Z")),
    ).toBe(false);
    expect(
      semanticGenerationCallEligible(history, "gen_b", Date.parse("2026-08-22T20:00:01.000Z")),
    ).toBe(true);
    expect(
      semanticGenerationCallEligible(history, "gen_a", Date.parse("2026-08-22T20:02:00.000Z")),
    ).toBe(true);
  });

  test("paces routine readings at five minutes while urgent evidence keeps the short interval", () => {
    expect(SEMANTIC_MIN_AMBIENT_GENERATION_CALL_INTERVAL_MS).toBe(5 * 60_000);
    expect(SEMANTIC_MIN_PRIORITY_GENERATION_CALL_INTERVAL_MS).toBe(2 * 60_000);
    expect(semanticPendingCallIntervalMs(pending("gen_ambient"))).toBe(5 * 60_000);
    expect(semanticPendingCallIntervalMs({ ...pending("gen_priority"), band: 1 as const })).toBe(
      2 * 60_000,
    );
  });

  test("does not keep a resumed active lifecycle in the priority band", () => {
    const evidence = {
      lifecycle: { state: "active", event_id: "evt_fixture" },
      recent: [],
    } as unknown as Parameters<typeof semanticPriorityBand>[0];
    expect(semanticPriorityBand(evidence)).toBe(2);
    expect(
      semanticPriorityBand({
        ...evidence,
        lifecycle: { ...evidence.lifecycle!, state: "blocked" },
      }),
    ).toBe(1);
  });

  test("does not start a pass while every pending generation is still held", () => {
    const nowMs = Date.parse("2026-08-22T20:04:59.999Z");
    expect(
      semanticPendingPassDue({
        pending: [pending("gen_a")],
        callHistory: [{ generation_id: "gen_a", started_at: "2026-08-22T20:00:00.000Z" }],
        nowMs,
        debounceMs: 5_000,
      }),
    ).toBe(false);
  });

  test("starts when any matured generation is eligible without delaying it behind a hot peer", () => {
    const nowMs = Date.parse("2026-08-22T20:05:00.000Z");
    expect(
      semanticPendingPassDue({
        pending: [pending("gen_a"), pending("gen_b")],
        callHistory: [{ generation_id: "gen_a", started_at: "2026-08-22T20:00:00.000Z" }],
        nowMs,
        debounceMs: 5_000,
      }),
    ).toBe(true);
  });

  test("waits for debounce before running otherwise eligible pending work", () => {
    expect(
      semanticPendingPassDue({
        pending: [pending("gen_a", "2026-08-22T20:00:08.000Z")],
        callHistory: [],
        nowMs: Date.parse("2026-08-22T20:00:10.000Z"),
        debounceMs: 5_000,
      }),
    ).toBe(false);
  });

  test("runs one matured pass at the hourly cap so deferred receipts can be published", () => {
    const callHistory = Array.from({ length: 120 }, (_, index) => ({
      generation_id: `gen_${index}`,
      started_at: "2026-08-22T20:00:00.000Z",
    }));
    expect(
      semanticPendingPassDue({
        pending: [pending("gen_waiting")],
        callHistory,
        nowMs: Date.parse("2026-08-22T20:30:00.000Z"),
        debounceMs: 5_000,
      }),
    ).toBe(true);
  });
});
