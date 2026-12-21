import { describe, expect, test } from "bun:test";
import {
  capabilityDriftPayloadsV3,
  measurableDeliveriesV3,
  OpenClawDeliveryTracker,
} from "./capability-drift.ts";
import type { EventV3 } from "./contract.ts";

describe("event ledger V3 capability drift", () => {
  test("waits for a generation terminal before reporting", () => {
    expect(
      capabilityDriftPayloadsV3("claude-code", [event("turn.started")], {
        generation_ended: false,
      }),
    ).toEqual([]);
  });

  test("reports a promised derived duration that never materialized", () => {
    const events = healthyGeneration();
    const terminal = events.find((candidate) => type(candidate) === "tool.completed");
    record(record((terminal as { payload?: unknown } | undefined)?.payload).span).duration_ms = {
      state: "expected_but_missing",
      capability: "tool_duration",
      reason: "lost",
    };

    expect(capabilityDriftPayloadsV3("claude-code", events)).toContainEqual({
      signal: "tool_duration",
      promised: "derived",
      expected_count: 1,
      observed_count: 0,
      generation_ended: true,
    });
  });

  test("keeps a coherent generation clean and exposes auditable counts", () => {
    const events = healthyGeneration();
    expect(capabilityDriftPayloadsV3("claude-code", events)).toEqual([]);
    expect(measurableDeliveriesV3(events)).toEqual(
      expect.arrayContaining([
        { signal: "tool_duration", expected_count: 1, observed_count: 1 },
        { signal: "harness_timing", expected_count: 1, observed_count: 1 },
        { signal: "context_usage", expected_count: 1, observed_count: 1 },
      ]),
    );
  });

  test("never treats unsupported Cursor economics as drift", () => {
    const events = [event("session.started"), event("session.ended")];
    expect(capabilityDriftPayloadsV3("cursor", events)).not.toEqual(
      expect.arrayContaining([
        expect.objectContaining({ signal: "model_usage" }),
        expect.objectContaining({ signal: "inference_timing" }),
      ]),
    );
  });

  test("keeps a complete OpenClaw turn free of false timing drift", () => {
    const events = [
      event("session.started", {
        runtime_attestation: { model: { state: "unsupported" } },
      }),
      event("turn.started"),
      event("tool.requested"),
      event("tool.completed", {
        span: { duration_ms: { state: "expected_but_missing" } },
      }),
      event("turn.completed", {
        harness: { state: "unsupported", capability: "harness_timing" },
        usage: { state: "unsupported", capability: "model_usage" },
        inference: { state: "unsupported", capability: "inference_timing" },
      }),
      event("session.ended"),
    ];

    expect(capabilityDriftPayloadsV3("openclaw", events)).toEqual([]);
    expect(measurableDeliveriesV3(events)).toEqual(
      expect.arrayContaining([
        { signal: "tool_duration", expected_count: 1, observed_count: 0 },
        { signal: "harness_timing", expected_count: 1, observed_count: 0 },
      ]),
    );
  });
});

function healthyGeneration(): EventV3[] {
  return [
    event("session.started", {
      runtime_attestation: { model: { state: "observed" } },
    }),
    event("turn.started"),
    event("tool.requested"),
    event("tool.completed", {
      span: { duration_ms: { state: "observed", value: 10 } },
    }),
    event("context.observed", { measurement: { state: "observed" } }),
    event("turn.completed", {
      harness: { state: "observed" },
      usage: { state: "observed" },
      inference: { state: "observed" },
    }),
    event("session.ended"),
  ];
}

function event(event_type: string, payload: Record<string, unknown> = {}): EventV3 {
  return { event_type, payload } as unknown as EventV3;
}

function type(event: EventV3): string {
  return String((event as { event_type?: unknown }).event_type ?? "");
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

describe("OpenClaw delivery tracking", () => {
  function row(kind: string, sequence: number, generation = "g"): EventV3 {
    return {
      ...event(kind),
      event_id: `e${sequence}`,
      scope: { generation_id: generation },
      producer: { producer_id: "prd_openclaw-plugin", boot_id: "boot", sequence },
    } as unknown as EventV3;
  }
  test("only certifies balanced sessions and consumes the proof once", () => {
    for (const omit of ["", "turn.started", "turn.completed", "tool.requested", "tool.completed"]) {
      const tracker = new OpenClawDeliveryTracker();
      const steps = [
        "session.started",
        "turn.started",
        "tool.requested",
        "tool.completed",
        "turn.completed",
      ].filter((k) => k !== omit);
      for (const [i, kind] of steps.entries()) tracker.observe(row(kind, i + 1), `e${i}`, true);
      const end = row("session.ended", steps.length + 1);
      expect(tracker.finish(end, `e${steps.length}`)).toBe(!omit);
      expect(tracker.finish(end, `e${steps.length}`)).toBe(false);
    }
  });
  test("uncertain writes, missed events, new workers and foreign generations need history", () => {
    for (const failure of [
      "write",
      "gap",
      "foreign",
      "missing",
      "worker",
      "previous",
      "boot",
      "drift",
    ]) {
      const tracker = new OpenClawDeliveryTracker();
      tracker.observe(row("session.started", 1), undefined, true);
      if (failure === "write") tracker.observe(row("turn.started", 2), "e1", false);
      if (failure === "drift") tracker.observe(row("health.capability_drift", 2), "e1", true);
      const end = row(
        "session.ended",
        failure === "gap" || failure === "drift" ? 3 : 2,
        failure === "foreign" ? "other" : "g",
      );
      if (failure === "boot") Object.assign(end.producer, { boot_id: "other" });
      const worker = failure === "worker" ? new OpenClawDeliveryTracker() : tracker;
      expect(
        worker.finish(
          end,
          failure === "missing"
            ? undefined
            : failure === "previous"
              ? "other"
              : failure === "drift"
                ? "e2"
                : "e1",
        ),
      ).toBe(false);
    }
  });
  test("eviction costs a read and cannot certify an incomplete session", () => {
    const tracker = new OpenClawDeliveryTracker();
    for (let i = 0; i <= 1024; i++)
      tracker.observe(row("session.started", 1, String(i)), undefined, true);
    expect(tracker.finish(row("session.ended", 2, "0"), "e1")).toBe(false);
    expect(tracker.finish(row("session.ended", 2, "1024"), "e1")).toBe(true);
  });
});
