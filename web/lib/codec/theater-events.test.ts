import { expect, test } from "bun:test";
import type { CodecPanelScene, CodecScene, Presented } from "./contracts";
import { deriveTheaterEvents, recentDepartures } from "./theater-events";

const start = "2026-09-03T12:00:00.000Z";
const end = "2026-09-03T12:00:04.000Z";

function shown<T>(value: T): Presented<T> {
  return { value, provenance: "projection", confidence: "high", observed_at: end };
}

function panel(id: string, overrides: Partial<CodecPanelScene> = {}): CodecPanelScene {
  return {
    instance_id: id,
    identity: { display_name: "Aster" },
    presence: shown("online"),
    activity: shown("working"),
    lifecycle: shown("active"),
    expression: shown("focused"),
    attention: shown("none"),
    context_band: shown("ample"),
    progress_rhythm: shown("steady"),
    recent_actions: [],
    character: { pack_id: "test", pack_version: "1" },
    updated_at: end,
    ...overrides,
  };
}

function scene(at: string, ...panels: CodecPanelScene[]): CodecScene {
  return {
    schema_version: 2,
    freshness: shown("live"),
    panels,
    remote_machines: [],
    relationships: [],
    transients: [],
    team_ambience: shown("busy"),
    generated_at: at,
  };
}

function joining(id: string, duration = 1_500) {
  return panel(id, {
    timing: shown({
      session_duration_ms: duration,
      working_duration_ms: duration,
      idle_duration_ms: 0,
      boundary_source: "event",
      session_active: true,
      last_turn_active: true,
      current_bucket: "working",
    }),
  });
}

const exit = { instance_id: "inst_a", event_id: "evt_exit", observed_at: end };

test("a snapshot, repeated scene or interrupted feed cannot stage old arrivals", () => {
  const next = scene(end, joining("a"));
  expect(deriveTheaterEvents(null, next)).toEqual([]);
  expect(deriveTheaterEvents(next, next)).toEqual([]);
  expect(deriveTheaterEvents(next, scene(start, joining("b")))).toEqual([]);
  const stale = scene(start);
  stale.freshness.value = "stale";
  expect(deriveTheaterEvents(stale, next)).toEqual([]);
  next.freshness.value = "reconnecting";
  expect(deriveTheaterEvents(scene(start), next)).toEqual([]);
});

test("only a recent start joins and a native/canonical id switch is the same agent", () => {
  const events = deriveTheaterEvents(
    scene(start, panel("inst_a")),
    scene(end, joining("a"), joining("b"), joining("old", 60000), panel("unknown")),
  );
  expect(events).toHaveLength(1);
  expect(events[0]).toMatchObject({ kind: "joined", instanceId: "b", name: "Aster" });
  expect(
    deriveTheaterEvents(scene(start, panel("a"), panel("inst_a")), scene(end, joining("a"))),
  ).toEqual([]);
});

test("a signoff needs an end signal, never just a missing tile, stale connection or machine switch", () => {
  const before = scene(start, panel("a"));
  expect(deriveTheaterEvents(before, scene(end))).toEqual([]);
  const ended = { ...scene(end), departures: [exit, exit] };
  expect(deriveTheaterEvents(before, ended).map((e) => e.kind)).toEqual(["departed"]);
  expect(deriveTheaterEvents({ ...before, departures: [exit] }, ended)).toEqual([]);
  expect(deriveTheaterEvents(before, { ...ended, panels: [panel("inst_a")] })).toEqual([]);
  expect(deriveTheaterEvents(scene(start, panel("a", { machine: "other" })), ended)).toEqual([]);
  expect(
    deriveTheaterEvents(before, scene(end, panel("a", { presence: shown("unknown") }))),
  ).toEqual([]);
  expect(
    deriveTheaterEvents(before, scene(end, panel("a", { presence: shown("offline") })))[0]?.kind,
  ).toBe("departed");
  expect(
    deriveTheaterEvents(
      before,
      scene(end, panel("a", { machine: "other", lifecycle: shown("done") })),
    ),
  ).toEqual([]);
});

test("a new remote agent needs continuity and a newer healthy peer publication", () => {
  const next = scene(
    end,
    panel("b", {
      machine: "peer",
      remote_source: { relay: shown({ state: "fresh", age_ms: 0 }) },
    }),
  );
  const before = scene(start);
  expect(deriveTheaterEvents(before, next)).toEqual([]);
  const peer: CodecScene["remote_machines"][number] = {
    machine: "peer",
    state: "aging",
    observed_at: start,
    age_ms: 140000,
    visible_agent_count: 0,
  };
  before.remote_machines.push(peer);
  expect(deriveTheaterEvents(before, next)).toEqual([]);
  peer.state = "fresh";
  expect(deriveTheaterEvents(before, next)[0]).toMatchObject({
    kind: "joined",
    machine: "peer",
    instanceId: "b",
  });
  peer.observed_at = end;
  expect(deriveTheaterEvents(before, next)).toEqual([]);
});

test("an assignment completing as the panel signs off gets one cue, and each proof plays once", () => {
  const before = scene(start, panel("a"));
  const done = panel("a", {
    lifecycle: { ...shown("done" as const), evidence_event_ids: ["evt_done"] },
    presence: shown("offline"),
  });
  const next = scene(end, done);
  const events = deriveTheaterEvents(before, next);
  expect(events.map((e) => e.kind)).toEqual(["completed"]);
  expect(deriveTheaterEvents(before, next, { seenIds: new Set(events.map((e) => e.id)) })).toEqual(
    [],
  );
  done.lifecycle.observed_at = "2026-09-03T10:00:00.000Z";
  expect(deriveTheaterEvents(before, scene(end, { ...done, presence: shown("online") }))).toEqual(
    [],
  );
});

test("only the confirmed successful retry cues recovery, including a coalesced failure and retry", () => {
  const prior = panel("a", { last_failure: shown({ reason: "Timeout" }) });
  const next = panel("a", {
    recent_actions: [{ category: "test", outcome: "ok", observed_at: end, event_id: "unrelated" }],
  });
  expect(deriveTheaterEvents(scene(start, prior), scene(end, next))).toEqual([]);
  next.last_recovery = {
    ...shown({ reason: "Timeout", failed_at: start }),
    provenance: "event",
    evidence_event_ids: ["failure", "retry"],
  };
  expect(deriveTheaterEvents(scene(start, prior), scene(end, next))[0]?.kind).toBe("recovered");
  expect(deriveTheaterEvents(scene(start, panel("a")), scene(end, next))[0]?.kind).toBe(
    "recovered",
  );
  expect(deriveTheaterEvents(scene(start, next), scene(end, next))).toEqual([]);
  expect(
    deriveTheaterEvents(scene(start, prior), scene(end, { ...next, lifecycle: shown("done") })).map(
      (cue) => cue.kind,
    ),
  ).toEqual(["completed"]);
  next.last_failure = prior.last_failure;
  expect(deriveTheaterEvents(scene(start, prior), scene(end, next))).toEqual([]);
});

test("a burst favors completed assignments and never queues more than three cues", () => {
  const before = scene(start, panel("a"));
  const next = scene(
    end,
    joining("b"),
    joining("c"),
    joining("d"),
    joining("e"),
    panel("a", { lifecycle: shown("done") }),
  );
  expect(deriveTheaterEvents(before, next).map((e) => e.kind)).toEqual([
    "completed",
    "joined",
    "joined",
  ]);
});

test("only recent session ends can leave the server as minimal exit proofs", () => {
  const ended = {
    event_type: "session.ended",
    ts: end,
    instance_id: exit.instance_id,
    event_id: exit.event_id,
    task: "private",
  } as const;
  expect(
    recentDepartures(
      [
        ended,
        { ...ended, event_type: "turn.completed" },
        { ...ended, ts: "invalid" },
        { ...ended, ts: "2026-09-03T11:59:43.000Z" },
        { ...ended, ts: "2026-09-03T12:00:12.000Z" },
      ],
      end,
    ),
  ).toEqual([exit]);
  expect(recentDepartures(Array(40).fill(ended), end)).toHaveLength(32);
});

test("first sight of an established agent with partial timing does not count as joining", () => {
  const existing = joining("existing");
  existing.timing!.value.observed_from = start;
  expect(deriveTheaterEvents(scene(start), scene(end, existing))).toEqual([]);
});
