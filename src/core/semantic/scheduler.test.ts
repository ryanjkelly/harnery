import { describe, expect, test } from "bun:test";
import {
  enqueueSemanticPending,
  SEMANTIC_MIN_AMBIENT_GENERATION_CALL_INTERVAL_MS,
  SEMANTIC_MIN_PRIORITY_GENERATION_CALL_INTERVAL_MS,
  selectSemanticPending,
  semanticAllowance,
  semanticBudget,
  semanticGenerationCallEligible,
  semanticPendingCallIntervalMs,
  semanticPendingEligible,
  semanticPendingPassDue,
  semanticPriorityBand,
  semanticRateCap,
  semanticReaderCooldown,
  semanticRosterSize,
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
      configured_model: "gpt-6-luna",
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
    const history = Array.from({ length: 240 }, () => ({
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

  test("reads an ended session only after every session still working", () => {
    const evidence = {
      generation_id: "gen_ended",
      evidence_digest: "sha256:ended",
      attention: { kind: "error", event_id: "evt_failure" },
      recent: [{ kind: "terminal" }],
    } as unknown as Parameters<typeof semanticPriorityBand>[0];
    const [ended] = enqueueSemanticPending([], evidence, "2026-08-22T20:00:00.000Z");
    expect(ended).toMatchObject({ band: 3 });
    expect(ended).not.toHaveProperty("attention_kind");
    const working = { ...pending("gen_working"), pending_since: "2026-08-22T20:05:00.000Z" };
    const history = [{ generation_id: "gen_working", started_at: "2026-08-22T20:00:00.000Z" }];
    expect(selectSemanticPending([ended!, working], undefined, history)).toBe(working);
    expect(selectSemanticPending([ended!])).toBe(ended);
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
    const callHistory = Array.from({ length: 240 }, (_, index) => ({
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

describe("adaptive reader budget", () => {
  const now = Date.parse("2026-08-22T20:30:00.000Z");
  const call = (seconds: number) => ({
    generation_id: "gen_a",
    started_at: new Date(now - seconds * 1000).toISOString(),
  });

  test("counts recent evidence and charged sessions only once and expires quiet sessions", () => {
    const recent = (id: string, seconds: number) =>
      ({
        generation_id: id,
        source: { observed_through_ts: call(seconds).started_at },
      }) as Parameters<typeof semanticRosterSize>[0][number];
    expect(
      semanticRosterSize(
        [recent("gen_a", 5), recent("gen_b", 3), recent("gen_c", 3600)],
        [
          call(3),
          call(10),
          { ...call(3599), generation_id: "gen_d" },
          { ...call(3600), generation_id: "gen_e" },
        ],
        now,
      ),
    ).toBe(3);
  });

  test("scales with demand and eligible readers while preserving lower operator limits", () => {
    expect(semanticBudget(1, 4).limit).toBe(60);
    expect(semanticBudget(13, 4)).toEqual({
      active_sessions: 13,
      eligible_readers: 4,
      limit: 195,
      priority_reserve: 39,
    });
    expect([0, 1, 2, 3, 4].map((n) => semanticBudget(32, n).limit)).toEqual([
      0, 120, 180, 240, 240,
    ]);
    expect(semanticBudget(30, 4, 7)).toMatchObject({ limit: 7, priority_reserve: 1 });
    expect(semanticBudget(30, 4, 1000).limit).toBe(240);
    expect(semanticAllowance([], now, semanticBudget(3, 0)).shared.available).toBe(0);
  });

  test("protects a fifth for priority work without reserving it twice", () => {
    const calls = Array.from({ length: 48 }, (_, i) => call(i + 1));
    const budget = semanticBudget(3, 2);
    const ready = semanticAllowance(calls, now, budget);
    expect(ready.shared.available).toBe(12);
    expect(ready.routine.available).toBe(0);
    expect(ready.routine.eligible_after).toBe(new Date(now + 3552000).toISOString());
    const after = semanticAllowance(
      [...calls.slice(1), { ...call(1), priority: true }],
      now,
      budget,
    );
    expect(after.routine.available).toBe(1);
    expect(after.shared.available).toBe(12);
  });

  test("after shrinking the ceiling waits until enough charges have expired", () => {
    expect(semanticRateCap([call(1), call(50), call(20)], now, 2).eligible_after).toBe(
      new Date(now + 3580000).toISOString(),
    );
  });

  test("prioritizes the first new incident, then paces repeats", () => {
    const error = { ...pending("gen_a"), band: 1 as const, attention_kind: "error" };
    expect(semanticPendingEligible([call(10)], error, now)).toBe(true);
    expect(semanticPendingEligible([{ ...call(10), attention_kind: "error" }], error, now)).toBe(
      false,
    );
    expect(semanticPendingEligible([{ ...call(120), attention_kind: "error" }], error, now)).toBe(
      true,
    );
    expect(semanticPendingEligible([call(10)], error, now, 60_000)).toBe(false);
  });
});

test("a new incident jumps the backlog only on the transition into attention", () => {
  const urgent = { ...pending("gen_error"), band: 1 as const, attention_kind: "error" };
  const routine = pending("gen_unread");
  const old = { generation_id: "gen_error", started_at: urgent.pending_since };
  expect(selectSemanticPending([routine, urgent], undefined, [old])).toBe(urgent);
  expect(
    selectSemanticPending([routine, urgent], undefined, [{ ...old, attention_kind: "error" }]),
  ).toBe(routine);
});

test("distinct failures get a faster turn but cannot bypass a configured interval or starve peers", () => {
  const now = Date.parse("2026-08-22T20:30:00.000Z");
  const item = {
    ...pending("gen_a"),
    band: 1 as const,
    attention_kind: "error",
    incident_id: "evt_2",
  };
  const previous = {
    generation_id: "gen_a",
    started_at: new Date(now - 30_000).toISOString(),
    attention_kind: "error",
    incident_id: "evt_1",
  };
  expect(semanticPendingEligible([previous], item, now - 1)).toBe(false);
  expect(semanticPendingEligible([previous], item, now)).toBe(true);
  expect(semanticPendingEligible([previous], item, now, 90_000)).toBe(false);
  expect(semanticPendingEligible([previous], { ...item, incident_id: "evt_1" }, now)).toBe(false);
  expect(
    semanticPendingEligible([{ ...previous, incident_id: "evt_2" }, previous], item, now),
  ).toBe(false);
  const peer = pending("gen_other");
  expect(selectSemanticPending([item, peer], undefined, [previous])).toBe(peer);
});
