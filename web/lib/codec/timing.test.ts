import { describe, expect, test } from "bun:test";

import type { Heartbeat } from "@/lib/coord-reader";
import type { CodecSourceEvidence } from "./contracts";
import { projectCodecMeasurements, projectCodecTimings } from "./timing";

const INSTANCE = "inst-timing";

function event(
  event_type: CodecSourceEvidence["event_type"],
  ts: string,
  extra: Partial<CodecSourceEvidence> = {},
): CodecSourceEvidence {
  return {
    schema_version: 2,
    event_id: `${event_type}-${ts}`,
    event_type,
    ts,
    instance_id: INSTANCE,
    ...extra,
  };
}

describe("projectCodecTimings", () => {
  test("partitions a session into working and idle time around explicit waits", () => {
    const timing = projectCodecTimings(
      [
        event("session.started", "2026-09-04T10:00:00.000Z"),
        event("turn.started", "2026-09-04T10:01:00.000Z", { turn_id: "turn-1" }),
        event("wait.started", "2026-09-04T10:03:00.000Z"),
        event("wait.ended", "2026-09-04T10:04:00.000Z"),
        event("turn.completed", "2026-09-04T10:06:00.000Z", { turn_id: "turn-1" }),
      ],
      "2026-09-04T10:10:00.000Z",
    ).get(INSTANCE);

    expect(timing?.value).toEqual({
      session_duration_ms: 600_000,
      last_turn_duration_ms: 300_000,
      working_duration_ms: 240_000,
      idle_duration_ms: 360_000,
      boundary_source: "event",
      session_active: true,
      last_turn_active: false,
      current_bucket: "idle",
    });
  });

  test("keeps open session, turn, and working clocks active", () => {
    const timing = projectCodecTimings(
      [
        event("session.started", "2026-09-04T10:00:00.000Z"),
        event("turn.started", "2026-09-04T10:02:00.000Z"),
      ],
      "2026-09-04T10:05:00.000Z",
    ).get(INSTANCE);

    expect(timing?.value).toMatchObject({
      session_duration_ms: 300_000,
      last_turn_duration_ms: 180_000,
      working_duration_ms: 180_000,
      idle_duration_ms: 120_000,
      session_active: true,
      last_turn_active: true,
      current_bucket: "working",
    });
  });

  test("stops every clock at a terminal session event", () => {
    const timing = projectCodecTimings(
      [
        event("session.started", "2026-09-04T10:00:00.000Z"),
        event("turn.started", "2026-09-04T10:01:00.000Z"),
        event("session.ended", "2026-09-04T10:04:00.000Z"),
      ],
      "2026-09-04T10:10:00.000Z",
    ).get(INSTANCE);

    expect(timing?.value).toMatchObject({
      session_duration_ms: 240_000,
      last_turn_duration_ms: 180_000,
      working_duration_ms: 180_000,
      idle_duration_ms: 60_000,
      session_active: false,
      last_turn_active: false,
      current_bucket: "stopped",
    });
    expect(timing?.observed_at).toBe("2026-09-04T10:04:00.000Z");
  });

  test("a delayed turn completion cannot extend clocks beyond the session end", () => {
    const lateCompletion = event("turn.completed", "2026-09-04T10:08:00.000Z", {
      turn_id: "turn-1",
    });
    const timing = projectCodecTimings(
      [
        event("session.started", "2026-09-04T10:00:00.000Z"),
        event("turn.started", "2026-09-04T10:01:00.000Z", { turn_id: "turn-1" }),
        event("session.ended", "2026-09-04T10:04:00.000Z"),
        lateCompletion,
      ],
      "2026-09-04T10:10:00.000Z",
    ).get(INSTANCE);

    expect(timing?.value).toMatchObject({
      session_duration_ms: 240_000,
      last_turn_duration_ms: 180_000,
      working_duration_ms: 180_000,
      idle_duration_ms: 60_000,
      session_active: false,
      last_turn_active: false,
      current_bucket: "stopped",
    });
    expect(timing?.observed_at).toBe("2026-09-04T10:04:00.000Z");
    expect(timing?.evidence_event_ids).not.toContain(lateCompletion.event_id);
  });

  test("omits timing when the bounded evidence has no session boundary", () => {
    const timings = projectCodecTimings(
      [event("turn.started", "2026-09-04T10:02:00.000Z")],
      "2026-09-04T10:05:00.000Z",
    );
    expect(timings.has(INSTANCE)).toBe(false);
  });

  test("uses a valid heartbeat boundary when no event boundary remains", () => {
    const timing = projectCodecTimings(
      [],
      "2026-09-04T10:05:00.000Z",
      new Map([[INSTANCE, "2026-09-04T10:00:00.000Z"]]),
    ).get(INSTANCE);

    expect(timing).toMatchObject({
      value: {
        session_duration_ms: 300_000,
        working_duration_ms: 0,
        idle_duration_ms: 0,
        boundary_source: "heartbeat",
        session_active: true,
        last_turn_active: false,
        current_bucket: "unknown",
      },
      provenance: "projection",
      confidence: "medium",
      evidence_event_ids: [],
    });
    expect(timing?.value.last_turn_duration_ms).toBeUndefined();
    expect(timing?.value.observed_from).toBe("2026-09-04T10:05:00.000Z");
  });

  test("counts lower-bound buckets from the first observed lifecycle transition", () => {
    const timing = projectCodecTimings(
      [
        event("turn.started", "2026-09-04T10:02:00.000Z", { turn_id: "turn-1" }),
        event("wait.started", "2026-09-04T10:04:00.000Z"),
        event("wait.ended", "2026-09-04T10:05:00.000Z"),
      ],
      "2026-09-04T10:07:00.000Z",
      new Map([[INSTANCE, "2026-09-04T10:00:00.000Z"]]),
    ).get(INSTANCE);

    expect(timing?.value).toEqual({
      session_duration_ms: 420_000,
      last_turn_duration_ms: 300_000,
      working_duration_ms: 240_000,
      idle_duration_ms: 60_000,
      boundary_source: "heartbeat",
      observed_from: "2026-09-04T10:02:00.000Z",
      session_active: true,
      last_turn_active: true,
      current_bucket: "working",
    });
  });

  test("does not use non-lifecycle evidence to invent bucket coverage", () => {
    const timing = projectCodecTimings(
      [event("tool.completed", "2026-09-04T10:03:00.000Z")],
      "2026-09-04T10:05:00.000Z",
      new Map([[INSTANCE, "2026-09-04T10:00:00.000Z"]]),
    ).get(INSTANCE);

    expect(timing?.value).toMatchObject({
      session_duration_ms: 300_000,
      working_duration_ms: 0,
      idle_duration_ms: 0,
      current_bucket: "unknown",
    });
    expect(timing?.value.observed_from).toBe("2026-09-04T10:05:00.000Z");
  });

  test("leaves last-turn duration unavailable without an observed turn start", () => {
    const timing = projectCodecTimings(
      [event("wait.started", "2026-09-04T10:02:00.000Z")],
      "2026-09-04T10:04:00.000Z",
      new Map([[INSTANCE, "2026-09-04T10:00:00.000Z"]]),
    ).get(INSTANCE);

    expect(timing?.value).toMatchObject({
      working_duration_ms: 0,
      idle_duration_ms: 120_000,
      observed_from: "2026-09-04T10:02:00.000Z",
      current_bucket: "idle",
    });
    expect(timing?.value.last_turn_duration_ms).toBeUndefined();
  });

  test("ignores invalid and future heartbeat boundaries", () => {
    const timings = projectCodecTimings(
      [],
      "2026-09-04T10:05:00.000Z",
      new Map([
        [INSTANCE, "not-a-timestamp"],
        ["inst-future", "2026-09-04T10:06:00.000Z"],
      ]),
    );

    expect(timings.size).toBe(0);
  });

  test("prefers an exact event boundary over a heartbeat seed", () => {
    const timing = projectCodecTimings(
      [event("session.started", "2026-09-04T10:01:00.000Z")],
      "2026-09-04T10:05:00.000Z",
      new Map([[INSTANCE, "2026-09-04T10:00:00.000Z"]]),
    ).get(INSTANCE);

    expect(timing).toMatchObject({
      value: {
        session_duration_ms: 240_000,
        boundary_source: "event",
      },
      provenance: "event",
      confidence: "high",
    });
    expect(timing?.value.observed_from).toBeUndefined();
  });
});

describe("session measurements", () => {
  const at = (minute: number) => new Date(Date.UTC(2026, 8, 4, 10, minute)).toISOString();

  test("waits can overlap and late terminals cannot reopen or end an unrelated turn", () => {
    const timing = projectCodecTimings(
      [
        event("session.started", at(0)),
        event("turn.started", at(1), { turn_id: "a" }),
        event("wait.started", at(2), { wait_id: "one" }),
        event("wait.started", at(3), { wait_id: "two" }),
        event("wait.ended", at(4), { wait_id: "one" }),
        event("wait.ended", at(5), { wait_id: "other" }),
        event("wait.ended", at(6), { wait_id: "two" }),
        event("turn.completed", at(7), { turn_id: "a" }),
        event("wait.ended", at(8), { turn_id: "a", wait_id: "two" }),
        event("turn.started", at(9), { turn_id: "b" }),
        event("turn.completed", at(10), { turn_id: "a" }),
        event("wait.started", at(11), { turn_id: "a", wait_id: "late" }),
      ],
      at(12),
    ).get(INSTANCE);
    expect(timing?.value).toMatchObject({
      working_duration_ms: 5 * 60_000,
      idle_duration_ms: 7 * 60_000,
      last_turn_duration_ms: 3 * 60_000,
      last_turn_active: true,
      current_bucket: "working",
    });
  });

  test("a stale authority row stops at the last agent signal and ignores a later sweep", () => {
    const hb = { instance_id: INSTANCE, last_heartbeat: at(3), ledger_state: "live" } as Heartbeat;
    const { timings } = projectCodecMeasurements(
      [
        event("session.started", at(0)),
        event("turn.started", at(1)),
        event("tool.completed", at(5)),
        event("lifecycle.sweep_observed", at(10)),
      ],
      at(40),
      new Map(),
      { active: [], stale: [hb], terminal: [] },
    );
    expect(timings.get(INSTANCE)).toMatchObject({
      observed_at: at(5),
      value: {
        session_duration_ms: 5 * 60_000,
        working_duration_ms: 4 * 60_000,
        last_turn_duration_ms: 4 * 60_000,
        last_turn_active: false,
        session_active: false,
        current_bucket: "stopped",
      },
    });
  });

  test("joins only the heartbeat generation and drops obsolete context after compaction", () => {
    const hb = { instance_id: INSTANCE, generation_id: "current" } as Heartbeat;
    const snapshot = { active: [hb], stale: [], terminal: [] };
    const history = new Map([
      [
        "current",
        [
          event("session.started", at(0), { generation_id: "current", instance_id: "canonical" }),
          event("context.observed", at(1), { generation_id: "current", used_percent: 45 }),
        ],
      ],
      ["unrelated", [event("session.started", at(1), { generation_id: "unrelated" })]],
    ]);
    const live = [
      event("session.started", at(2), { generation_id: "old" }),
      event("context.observed", at(3), { generation_id: "old", used_percent: 98 }),
      event("context.observed", at(11), { generation_id: "current", used_percent: 55 }),
    ];
    const project = () => projectCodecMeasurements(live, at(10), new Map(), snapshot, history);
    expect(project().timings.size).toBe(1);
    expect(project().timings.get(INSTANCE)?.value.session_duration_ms).toBe(10 * 60_000);
    expect(project().contextByInstance.get(INSTANCE)?.used_percent).toBe(45);
    live.push(
      event("context.compaction_completed", at(4), {
        generation_id: "current",
        context_observation_state: "expected_but_missing",
      }),
    );
    expect(project().contextByInstance.has(INSTANCE)).toBe(false);
  });
});
