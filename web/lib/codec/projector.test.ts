import { beforeEach, describe, expect, test } from "bun:test";

import type { AgentsSnapshot, Heartbeat } from "@/lib/coord-reader";

import type { CodecSourceEvidence } from "./contracts";
import { deriveCodecEffects } from "./effects/derive";
import {
  __resetContextBandMemory,
  alignEventInstanceIds,
  canonicalInstanceIds,
  projectScene,
} from "./projector";

const NOW = "2026-08-16T10:05:00.000Z";

function hb(overrides: Partial<Heartbeat>): Heartbeat {
  return {
    instance_id: "inst-1",
    name: "Sara",
    last_heartbeat: "2026-08-16T10:04:50.000Z",
    files_touched: [],
    activity: "working",
    task_state: "active",
    age_seconds: 10,
    ...overrides,
  };
}

function snapshot(
  active: Heartbeat[],
  stale: Heartbeat[] = [],
  terminal: Heartbeat[] = [],
): AgentsSnapshot {
  return {
    active,
    stale,
    terminal,
    claims: [],
    meta: {
      scanned_dir: "/tmp",
      count: active.length + stale.length,
      invalid: [],
      stale_threshold_seconds: 300,
      read_state: { ok: true },
    },
  };
}

let seq = 0;
function ev(overrides: Partial<CodecSourceEvidence>): CodecSourceEvidence {
  seq += 1;
  return {
    schema_version: 2,
    event_id: `01J${String(seq).padStart(23, "0")}`,
    event_type: "coord.status_observed",
    ts: "2026-08-16T10:04:00.000Z",
    instance_id: "inst-1",
    ...overrides,
  };
}

beforeEach(() => {
  __resetContextBandMemory();
});

describe("projectScene", () => {
  test("delegating a child does not turn a working parent idle", () => {
    const scene = projectScene({
      snapshot: snapshot([hb({ activity_updated_at: "2026-08-16T10:04:00.000Z" })]),
      events: [
        ev({ event_type: "tool.requested", ts: "2026-08-16T10:04:01.000Z" }),
        ev({ event_type: "agent.delegated", ts: "2026-08-16T10:04:02.000Z" }),
        ev({ event_type: "agent.started", ts: "2026-08-16T10:04:03.000Z" }),
      ],
      now: NOW,
    });
    expect(scene.panels[0]?.activity).toMatchObject({ value: "working", provenance: "event" });
  });

  test("child completion preserves the parent's active turn with or without a heartbeat", () => {
    for (const heartbeats of [[], [hb({ activity_updated_at: "2026-08-16T10:04:00.000Z" })]]) {
      const started = ev({ event_type: "turn.started", ts: "2026-08-16T10:04:01.000Z" });
      const scene = projectScene({
        snapshot: snapshot(heartbeats),
        events: [
          started,
          ev({
            event_type: "agent.started",
            child_generation_id: "child-1",
            ts: "2026-08-16T10:04:02.000Z",
          }),
          ev({
            event_type: "agent.completed",
            child_generation_id: "child-1",
            ts: "2026-08-16T10:04:03.000Z",
          }),
        ],
        now: NOW,
      });

      expect(scene.panels).toHaveLength(1);
      expect(scene.panels[0]?.activity).toMatchObject({
        value: "working",
        provenance: "event",
        observed_at: started.ts,
        evidence_event_ids: [started.event_id],
      });
    }
  });

  test("child announcements count each generation once and completion closes only that child", () => {
    const events = [
      ev({ event_type: "turn.started", ts: "2026-08-16T10:01:00.000Z" }),
      ev({
        event_type: "agent.delegated",
        child_generation_id: "child-1",
        ts: "2026-08-16T10:02:00.000Z",
      }),
      ev({
        event_type: "agent.started",
        child_generation_id: "child-1",
        ts: "2026-08-16T10:02:01.000Z",
      }),
      ev({
        event_type: "agent.started",
        child_generation_id: "child-2",
        ts: "2026-08-16T10:02:02.000Z",
      }),
    ];
    const expression = () =>
      projectScene({ snapshot: snapshot([hb({})]), events, now: NOW }).panels[0]?.expression.value;

    expect(expression()).toBe("coordinating");
    events.push(
      ev({
        event_type: "agent.completed",
        child_generation_id: "child-1",
        ts: "2026-08-16T10:03:00.000Z",
      }),
      ev({
        event_type: "agent.completed",
        child_generation_id: "child-1",
        ts: "2026-08-16T10:03:01.000Z",
      }),
      ev({
        event_type: "agent.completed",
        child_generation_id: "unannounced-child",
        ts: "2026-08-16T10:03:02.000Z",
      }),
    );
    expect(expression()).toBe("coordinating");
    events.push(
      ev({
        event_type: "agent.completed",
        child_generation_id: "child-2",
        ts: "2026-08-16T10:03:03.000Z",
      }),
    );
    expect(expression()).not.toBe("coordinating");
  });

  test("cold bootstrap from the snapshot alone renders evidence-safe panels", () => {
    const scene = projectScene({
      snapshot: snapshot([
        hb({ task: "Ship the codec view", task_updated_at: "2026-08-16T10:00:00.000Z" }),
      ]),
      events: [],
      now: NOW,
    });
    expect(scene.schema_version).toBe(2);
    expect(scene.panels).toHaveLength(1);
    const panel = scene.panels[0];
    expect(panel).toBeDefined();
    if (!panel) throw new Error("panel missing");
    expect(panel.identity.display_name).toBe("Sara");
    expect(panel.identity.task?.value).toBe("Ship the codec view");
    expect(panel.presence).toMatchObject({ value: "online", provenance: "projection" });
    expect(panel.activity).toMatchObject({ value: "working", provenance: "projection" });
    // No task_state_updated_at and no event evidence → the documented
    // compatibility default, marked inferred rather than declared.
    expect(panel.lifecycle).toMatchObject({ value: "active", provenance: "inferred" });
    expect(panel.context_band).toMatchObject({ value: "unknown", provenance: "unknown" });
    expect(panel.context_usage).toBeUndefined();
    expect(panel.runtime).toMatchObject({
      value: { harness: null, model: null, effort: null, speed: null },
      provenance: "unknown",
    });
    expect(panel.expression.value).toBe("neutral");
    expect(panel.attention.value).toBe("none");
    expect(panel.character.pack_id).toBe("fallback-neutral");
    expect(scene.relationships).toEqual([]);
    expect(scene.transients).toEqual([]);
  });

  test("unnamed heartbeat panels use distinct short instance ids", () => {
    const scene = projectScene({
      snapshot: snapshot([
        hb({ instance_id: "11111111-aaaa-bbbb-cccc-000000000000", name: "" }),
        hb({ instance_id: "22222222-aaaa-bbbb-cccc-000000000000", name: "   " }),
      ]),
      events: [],
      now: NOW,
    });

    expect(scene.panels.map((panel) => panel.identity.display_name)).toEqual([
      "11111111",
      "22222222",
    ]);
  });

  test("projects exact runtime identity and only explicit model-encoded tuning", () => {
    const cursor = projectScene({
      snapshot: snapshot([hb({ platform: "cursor" })]),
      events: [
        ev({
          event_type: "session.started",
          runtime_harness: "cursor",
          runtime_harness_version: "2.4.0",
          runtime_model: "cursor-grok-4.6-high-fast",
          runtime_model_provider: "cursor",
        }),
      ],
      now: NOW,
    }).panels[0];
    expect(cursor?.runtime).toMatchObject({
      value: {
        harness: "cursor",
        harness_version: "2.4.0",
        model: "cursor-grok-4.6-high-fast",
        model_provider: "cursor",
        effort: "high",
        speed: "fast",
      },
      provenance: "event",
      confidence: "high",
    });

    const codex = projectScene({
      snapshot: snapshot([hb({ platform: "codex", model: "gpt-5.6-sol" })]),
      events: [],
      now: NOW,
    }).panels[0];
    expect(codex?.runtime).toMatchObject({
      value: { harness: "codex", model: "gpt-5.6-sol", effort: null, speed: null },
      provenance: "projection",
    });
  });

  test("cold runtime evidence is bound to the same generation and cannot override current tuning", () => {
    const older = ev({
      instance_id: "inst_canonical",
      generation_id: "gen_1",
      event_type: "session.attestation_changed",
      runtime_harness: "antigravity",
      runtime_model: "example-high",
      runtime_effort: "high",
    });
    const runtime = (
      generation_id: string,
      instance = "inst_canonical",
      events: CodecSourceEvidence[] = [],
    ) =>
      projectScene({
        snapshot: snapshot([hb({ generation_id, v3_instance_id: instance })]),
        events,
        earlierRuntime: new Map([["gen_1", older]]),
        now: NOW,
      }).panels[0]?.runtime;
    expect(runtime("gen_1")?.value.effort).toBe("high");
    expect(runtime("gen_2")?.value.model).toBeNull();
    expect(runtime("gen_1", "inst_other")?.value.model).toBeNull();
    expect(
      runtime("gen_1", "inst_canonical", [{ ...older, event_id: "newer", runtime_effort: "low" }])
        ?.value.effort,
    ).toBe("low");
  });

  test("prefers observed tuning over the model-id parse and renders CC/Codex effort", () => {
    // CC: observed effort + speed from the attestation; no model-id tokens.
    const claude = projectScene({
      snapshot: snapshot([hb({ platform: "claude-code" })]),
      events: [
        ev({
          event_type: "session.started",
          runtime_harness: "claude-code",
          runtime_model: "claude-fable-5",
          runtime_model_provider: "anthropic",
          runtime_effort: "high",
          runtime_speed: "standard",
        }),
      ],
      now: NOW,
    }).panels[0];
    expect(claude?.runtime).toMatchObject({
      value: { model: "claude-fable-5", effort: "high", speed: "standard" },
      provenance: "event",
    });

    // A mid-session attestation change (slider move) wins over the start.
    const moved = projectScene({
      snapshot: snapshot([hb({ platform: "claude-code" })]),
      events: [
        ev({
          event_type: "session.started",
          runtime_harness: "claude-code",
          runtime_model: "claude-fable-5",
          runtime_effort: "high",
        }),
        ev({
          event_type: "session.attestation_changed",
          runtime_harness: "claude-code",
          runtime_model: "claude-fable-5",
          runtime_effort: "xhigh",
        }),
      ],
      now: NOW,
    }).panels[0];
    expect(moved?.runtime?.value.effort).toBe("xhigh");

    // Cursor with observed tuning: observed wins over the -low token; the
    // model-id parse remains the fallback when no observation exists.
    const cursor = projectScene({
      snapshot: snapshot([hb({ platform: "cursor" })]),
      events: [
        ev({
          event_type: "session.started",
          runtime_harness: "cursor",
          runtime_model: "cursor-grok-4.6-low",
          runtime_effort: "high",
        }),
      ],
      now: NOW,
    }).panels[0];
    expect(cursor?.runtime?.value.effort).toBe("high");
  });

  test("determinism: same inputs produce the same scene", () => {
    const inputs = {
      snapshot: snapshot([hb({})]),
      events: [ev({ event_type: "context.observed", used_percent: 40 })],
      now: NOW,
    };
    const a = JSON.stringify(projectScene(inputs));
    __resetContextBandMemory();
    const b = JSON.stringify(projectScene(inputs));
    expect(a).toBe(b);
  });

  test("stale leftover heartbeats and ended sessions leave Codec", () => {
    const staleHb = hb({ age_seconds: 900 });
    const noEnd = projectScene({ snapshot: snapshot([], [staleHb]), events: [], now: NOW });
    expect(noEnd.panels).toHaveLength(0);
    expect(noEnd.team_ambience.value).toBe("unknown");

    const ended = projectScene({
      snapshot: snapshot([], [staleHb]),
      events: [
        ev({ event_type: "session.started", ts: "2026-08-16T09:00:00.000Z" }),
        ev({ event_type: "session.ended", ts: "2026-08-16T10:00:00.000Z" }),
      ],
      now: NOW,
    });
    expect(ended.panels).toHaveLength(0);

    // A restart after the recorded end must not read as offline.
    const restarted = projectScene({
      snapshot: snapshot([hb({})]),
      events: [
        ev({ event_type: "session.ended", ts: "2026-08-16T10:00:00.000Z" }),
        ev({ event_type: "session.started", ts: "2026-08-16T10:02:00.000Z" }),
      ],
      now: NOW,
    });
    expect(restarted.panels[0]?.presence.value).toBe("online");
  });

  test("an authority-live generation remains visible when its presence grows stale", () => {
    const staleLive = hb({
      age_seconds: 900,
      ledger_state: "live",
      last_heartbeat: "2026-08-16T09:50:00.000Z",
    });
    const scene = projectScene({ snapshot: snapshot([], [staleLive]), events: [], now: NOW });

    expect(scene.panels).toHaveLength(1);
    expect(scene.panels[0]?.instance_id).toBe(staleLive.instance_id);
    expect(scene.panels[0]?.presence.value).toBe("unknown");
    expect(scene.panels[0]?.expression.value).toBe("dormant");
    expect(scene.panels[0]?.ledger_state?.value).toBe("live");
  });

  test("stale leftover heartbeats do not fill the live scene or make it busy", () => {
    const leftovers = Array.from({ length: 20 }, (_, i) =>
      hb({
        instance_id: `dead-${i}`,
        name: `Dead${i}`,
        age_seconds: 900,
        activity: "working",
      }),
    );
    const scene = projectScene({
      snapshot: snapshot([hb({ activity: "idle" })], leftovers),
      events: [],
      now: NOW,
    });
    expect(scene.panels).toHaveLength(1);
    expect(scene.panels[0]?.identity.display_name).toBe("Sara");
    expect(scene.panels[0]?.presence.value).toBe("online");
    expect(scene.team_ambience.value).toBe("calm");
  });

  test("recent evidence still surfaces a stale heartbeat as online, not unknown", () => {
    const staleWorking = hb({
      age_seconds: 900,
      activity: "working",
      task: "Apply pack feedback",
      task_updated_at: "2026-08-16T09:50:00.000Z",
    });
    const scene = projectScene({
      snapshot: snapshot([], [staleWorking]),
      events: [
        ev({
          event_type: "tool.requested",
          category: "edit",
          outcome: "started",
          ts: "2026-08-16T10:03:00.000Z",
        }),
      ],
      now: NOW,
    });
    expect(scene.panels).toHaveLength(1);
    expect(scene.panels[0]?.identity.display_name).toBe("Sara");
    expect(scene.panels[0]?.identity.task).toMatchObject({
      value: "Apply pack feedback",
      provenance: "projection",
    });
    expect(scene.panels[0]?.presence).toMatchObject({
      value: "online",
      provenance: "event",
      confidence: "medium",
    });
    expect(scene.panels[0]?.activity).toMatchObject({ value: "working", provenance: "event" });
  });

  test("a stale unnamed heartbeat with recent evidence uses the short native id, not a blank header", () => {
    const native = "f60993f5-5a32-4d5a-bd8f-825bca29167e";
    const scene = projectScene({
      snapshot: snapshot([], [hb({ instance_id: native, name: "", age_seconds: 900 })]),
      events: [
        ev({
          instance_id: native,
          event_type: "command.started",
          ts: "2026-08-16T10:03:00.000Z",
        }),
      ],
      now: NOW,
    });
    expect(scene.panels).toHaveLength(1);
    expect(scene.panels[0]?.identity.display_name).toBe("f60993f5");
  });

  test("evidence on a canonical id still inherits the native heartbeat's declared task", () => {
    const native = "f60993f5-5a32-4d5a-bd8f-825bca29167e";
    const canonical = `inst_${native}`;
    const scene = projectScene({
      snapshot: snapshot(
        [],
        [
          hb({
            instance_id: native,
            v3_instance_id: canonical,
            name: "Kestrel",
            age_seconds: 900,
            task: "Wrap session",
            task_updated_at: "2026-08-16T09:50:00.000Z",
          }),
        ],
      ),
      events: [
        ev({
          instance_id: canonical,
          event_type: "tool.requested",
          category: "edit",
          outcome: "started",
          ts: "2026-08-16T10:03:00.000Z",
        }),
      ],
      now: NOW,
    });
    expect(scene.panels).toHaveLength(1);
    expect(scene.panels[0]?.instance_id).toBe(native);
    expect(scene.panels[0]?.identity.display_name).toBe("Kestrel");
    expect(scene.panels[0]?.identity.task?.value).toBe("Wrap session");
  });

  test("an old session.ended on a stale heartbeat does not linger in the scene", () => {
    const scene = projectScene({
      snapshot: snapshot([], [hb({ age_seconds: 7200 })]),
      events: [ev({ event_type: "session.ended", ts: "2026-08-16T08:00:00.000Z" })],
      now: NOW,
    });
    expect(scene.panels).toHaveLength(0);
  });

  test("lifecycle prefers the stamped projection, then event evidence, then the inferred default", () => {
    const stamped = projectScene({
      snapshot: snapshot([
        hb({ task_state: "blocked", task_state_updated_at: "2026-08-16T10:01:00.000Z" }),
      ]),
      events: [],
      now: NOW,
    });
    expect(stamped.panels[0]?.lifecycle).toMatchObject({
      value: "blocked",
      provenance: "projection",
    });

    const fromEvent = projectScene({
      snapshot: snapshot([hb({})]),
      events: [ev({ event_type: "coord.lifecycle_changed", task_state: "done" })],
      now: NOW,
    });
    expect(fromEvent.panels[0]?.lifecycle).toMatchObject({ value: "done", provenance: "event" });
  });

  test("task and lifecycle use the newest declaration, preferring events on timestamp ties", () => {
    for (const [heartbeatAt, eventAt, winner] of [
      ["2026-08-16T10:01:00.000Z", "2026-08-16T10:02:00.000Z", "event"],
      ["2026-08-16T10:03:00.000Z", "2026-08-16T10:02:00.000Z", "projection"],
      ["2026-08-16T10:02:00.000Z", "2026-08-16T10:02:00.000Z", "event"],
    ] as const) {
      const panel = projectScene({
        snapshot: snapshot([
          hb({
            task: "Cached task",
            task_updated_at: heartbeatAt,
            task_state: "blocked",
            task_state_updated_at: heartbeatAt,
          }),
        ]),
        events: [
          ev({ event_type: "coord.task_changed", task: "Event task", ts: eventAt }),
          ev({ event_type: "coord.lifecycle_changed", task_state: "active", ts: eventAt }),
        ],
        now: NOW,
      }).panels[0];
      const eventWins = winner === "event";

      expect(panel?.identity.task).toMatchObject({
        value: eventWins ? "Event task" : "Cached task",
        provenance: winner,
        observed_at: eventWins ? eventAt : heartbeatAt,
      });
      expect(panel?.lifecycle).toMatchObject({
        value: eventWins ? "active" : "blocked",
        provenance: winner,
        observed_at: eventWins ? eventAt : heartbeatAt,
      });
    }
  });

  test("sanitized task changes without display text preserve the snapshot task", () => {
    for (const taskUpdatedAt of ["2026-08-16T10:03:00.000Z", "2026-08-16T10:04:00.000Z"]) {
      for (const ledgerState of [undefined, "live"] as const) {
        const panel = projectScene({
          snapshot: snapshot([
            hb({
              task: "Current snapshot task",
              task_updated_at: taskUpdatedAt,
              ledger_state: ledgerState,
            }),
          ]),
          events: [ev({ event_type: "coord.task_changed", task_cleared: false })],
          now: NOW,
        }).panels[0];
        expect(panel?.identity.task).toMatchObject({
          value: "Current snapshot task",
          provenance: "projection",
          observed_at: taskUpdatedAt,
        });
      }
    }
  });

  test("an unstamped cached task cannot overwrite an explicit event declaration", () => {
    const panel = projectScene({
      snapshot: snapshot([hb({ task: "Cached task" })]),
      events: [ev({ event_type: "coord.task_changed", task: "Declared task" })],
      now: NOW,
    }).panels[0];

    expect(panel?.identity.task).toMatchObject({ value: "Declared task", provenance: "event" });
  });

  test("a newer active heartbeat clears an older blocked expression on both panel paths", () => {
    const heartbeat = hb({
      task_state: "active",
      task_state_updated_at: "2026-08-16T10:04:30.000Z",
    });
    const events = [
      ev({
        event_type: "coord.lifecycle_changed",
        task_state: "blocked",
        ts: "2026-08-16T10:02:00.000Z",
      }),
      ev({ event_type: "turn.started", ts: "2026-08-16T10:04:00.000Z" }),
    ];
    for (const inputSnapshot of [snapshot([heartbeat]), snapshot([], [heartbeat])]) {
      const panel = projectScene({ snapshot: inputSnapshot, events, now: NOW }).panels[0];

      expect(panel?.lifecycle).toMatchObject({ value: "active", provenance: "projection" });
      expect(panel?.expression.value).not.toBe("blocked");
    }

    const evidenceOnly = projectScene({ snapshot: snapshot([]), events, now: NOW }).panels[0];
    expect(evidenceOnly?.lifecycle).toMatchObject({ value: "blocked", provenance: "event" });
    expect(evidenceOnly?.expression.value).toBe("blocked");
  });

  test("a newer task clear suppresses the older label from either source", () => {
    const cachedClear = projectScene({
      snapshot: snapshot([hb({ task_updated_at: "2026-08-16T10:04:30.000Z" })]),
      events: [ev({ event_type: "coord.task_changed", task: "Old event task" })],
      now: NOW,
    }).panels[0];
    expect(cachedClear?.identity.task).toBeUndefined();

    const eventClear = projectScene({
      snapshot: snapshot([
        hb({ task: "Old cached task", task_updated_at: "2026-08-16T10:03:00.000Z" }),
      ]),
      events: [ev({ event_type: "coord.task_changed", task_cleared: true })],
      now: NOW,
    }).panels[0];
    expect(eventClear?.identity.task).toBeUndefined();
  });

  test("newer turn completion overrides stale working activity from the heartbeat cache", () => {
    const scene = projectScene({
      snapshot: snapshot([
        hb({
          activity: "working",
          activity_updated_at: "2026-08-16T10:01:00.000Z",
        }),
      ]),
      events: [
        ev({ event_type: "turn.started", ts: "2026-08-16T10:01:00.000Z" }),
        ev({ event_type: "turn.completed", ts: "2026-08-16T10:04:30.000Z" }),
      ],
      now: NOW,
    });

    expect(scene.panels[0]?.activity).toMatchObject({
      value: "idle",
      provenance: "event",
      observed_at: "2026-08-16T10:04:30.000Z",
    });
  });

  test("newer heartbeat activity still outranks older event evidence", () => {
    const scene = projectScene({
      snapshot: snapshot([
        hb({
          activity: "working",
          activity_updated_at: "2026-08-16T10:04:50.000Z",
        }),
      ]),
      events: [ev({ event_type: "turn.completed", ts: "2026-08-16T10:04:30.000Z" })],
      now: NOW,
    });

    expect(scene.panels[0]?.activity).toMatchObject({
      value: "working",
      provenance: "projection",
      observed_at: "2026-08-16T10:04:50.000Z",
    });
  });

  test("idle activity suppresses stale live cues and keeps the last declared steps", () => {
    const request = ev({
      event_type: "tool.requested",
      span_id: "edit",
      intent: "Update the layout",
      category: "edit",
      ts: "2026-08-16T10:04:30.000Z",
    });
    const idle = hb({ activity: "idle", activity_updated_at: "2026-08-16T10:04:45.000Z" });
    const stopped = ev({ event_type: "turn.completed", ts: "2026-08-16T10:04:55.000Z" });
    for (const input of [
      { snapshot: snapshot([idle]), events: [request] },
      { snapshot: snapshot([]), events: [request, stopped] },
      { snapshot: snapshot([hb({})]), events: [request, stopped] },
    ]) {
      const panel = projectScene({ ...input, now: NOW }).panels[0]!;
      expect(panel.activity.value).toBe("idle");
      expect(panel.expression.value).toBe("neutral");
      expect(panel.progress_rhythm.value).toBe("unknown");
      expect(panel.operation).toBeUndefined();
      expect(panel.focus_bubble).toBeUndefined();
      expect(panel.intent_history?.[0]?.text).toBe("Update the layout");
    }
  });

  test("a late request or wait ending cannot reopen a completed turn", () => {
    const events = [
      ev({ event_type: "turn.started", turn_id: "closed" }),
      ev({ event_type: "turn.completed", turn_id: "closed", ts: "2026-08-16T10:04:40.000Z" }),
    ];
    for (const event_type of [
      "tool.requested",
      "wait.started",
      "wait.ended",
      "command.started",
    ] as const) {
      const late = ev({
        event_type,
        turn_id: "closed",
        span_id: "late",
        ts: "2026-08-16T10:04:50.000Z",
        wait_kind: event_type === "wait.started" ? "permission" : undefined,
      });
      const panel = projectScene({ snapshot: snapshot([]), events: [...events, late], now: NOW })
        .panels[0];
      expect(panel?.activity.value).toBe("idle");
      expect(panel?.operation).toBeUndefined();
      expect(panel?.expression.value).toBe("neutral");
    }
  });

  test("only a turn-scoped command proves work when the event tail lacks its turn start", () => {
    const command = (turn_id?: string) =>
      projectScene({
        snapshot: snapshot([]),
        events: [
          ev({ event_type: "command.started", span_id: "command", turn_id, tool_name: "ls" }),
        ],
        now: NOW,
      }).panels[0];
    expect(command()?.activity.value).toBe("unknown");
    expect(command()?.operation).toBeUndefined();
    expect(command("current")?.activity.value).toBe("working");
    expect(command("current")?.operation).toBeDefined();
  });

  test("stale heartbeat rows and closed waits do not keep old operations on screen", () => {
    const stale = hb({ ledger_state: "live", last_heartbeat: "2026-08-16T09:00:00.000Z" });
    const events = [
      ev({ event_type: "turn.started", ts: "2026-08-16T09:58:00.000Z" }),
      ev({
        event_type: "wait.started",
        ts: "2026-08-16T09:59:00.000Z",
        wait_id: "timer",
        wait_kind: "scheduled",
      }),
    ];
    const panel = projectScene({ snapshot: snapshot([], [stale]), events, now: NOW }).panels[0];
    expect(panel?.presence.value).toBe("unknown");
    expect(panel?.operation).toBeUndefined();
    events.push(
      ev({ event_type: "turn.completed", ts: "2026-08-16T10:04:00.000Z" }),
      ev({ event_type: "turn.started", ts: "2026-08-16T10:04:58.000Z" }),
    );
    const resumed = projectScene({ snapshot: snapshot([]), events, now: NOW }).panels[0];
    expect(resumed?.activity.value).toBe("working");
    expect(resumed?.expression.value).not.toBe("dormant");
    expect(resumed?.progress_rhythm.value).toBe("just-started");
  });

  test("both projection paths pass the tool and a stamped lifecycle declaration to the portrait", () => {
    const events = [
      ev({ event_type: "turn.started" }),
      ev({
        event_type: "tool.requested",
        tool_name: "update_plan",
        ts: "2026-08-16T10:04:59.000Z",
      }),
    ];
    for (const input of [snapshot([]), snapshot([hb({})])]) {
      const scene = projectScene({ snapshot: input, events, now: NOW });
      expect(scene.panels[0]?.expression.value).toBe("planning");
    }
    const blocked = hb({ task_state: "blocked", task_state_updated_at: NOW });
    for (const input of [snapshot([blocked]), snapshot([], [blocked])]) {
      const scene = projectScene({ snapshot: input, events, now: NOW });
      expect(scene.panels[0]?.expression).toMatchObject({
        value: "blocked",
        provenance: "projection",
      });
    }
  });

  test("context bands map remaining capacity and hold at boundaries (hysteresis)", () => {
    const band = (usedPercent: number) =>
      projectScene({
        snapshot: snapshot([hb({})]),
        events: [ev({ event_type: "context.observed", used_percent: usedPercent })],
        now: NOW,
      }).panels[0]?.context_band.value;

    expect(band(30)).toBe("ample"); // 70 remaining
    __resetContextBandMemory();
    expect(band(60)).toBe("reduced"); // 40 remaining
    __resetContextBandMemory();
    expect(band(85)).toBe("low"); // 15 remaining

    // Hysteresis: 49 remaining → reduced; a wiggle to 51 remaining stays
    // reduced because it moved only 2 points across the boundary.
    __resetContextBandMemory();
    expect(band(51)).toBe("reduced");
    expect(band(49)).toBe("reduced");
    // A decisive move clears the hold.
    expect(band(30)).toBe("ample");
  });

  test("a replacement generation or missing measurement resets the context band", () => {
    const band = (generation_id: string, used_percent?: number) =>
      projectScene({
        snapshot: snapshot([hb({ generation_id })]),
        events: [ev({ event_type: "context.observed", generation_id, used_percent })],
        now: NOW,
      }).panels[0]?.context_band.value;
    expect(band("first", 51)).toBe("reduced");
    expect(band("second", 49)).toBe("ample");
    expect(band("second")).toBe("unknown");
    expect(band("second", 51)).toBe("reduced");
  });

  test("gradual context changes leave the hysteresis window in both directions", () => {
    const band = (remaining: number) =>
      projectScene({
        snapshot: snapshot([hb({})]),
        events: [ev({ event_type: "context.observed", used_percent: 100 - remaining })],
        now: NOW,
      }).panels[0]?.context_band.value;

    expect([52, 51, 50, 49, 48, 47].map(band)).toEqual([
      "ample",
      "ample",
      "ample",
      "ample",
      "ample",
      "reduced",
    ]);
    expect([22, 21, 20, 19, 18, 17].map(band)).toEqual([
      "reduced",
      "reduced",
      "reduced",
      "reduced",
      "reduced",
      "low",
    ]);
    expect([18, 19, 20, 21, 22, 23].map(band)).toEqual([
      "low",
      "low",
      "low",
      "low",
      "low",
      "reduced",
    ]);
    expect([48, 49, 50, 51, 52, 53].map(band)).toEqual([
      "reduced",
      "reduced",
      "reduced",
      "reduced",
      "reduced",
      "ample",
    ]);
  });

  test("projects exact context counts alongside the capacity band", () => {
    const panel = projectScene({
      snapshot: snapshot([hb({})]),
      events: [
        ev({
          event_type: "context.observed",
          used_percent: 75,
          context_used_tokens: 150_000,
          context_limit_tokens: 200_000,
          context_remaining_tokens: 50_000,
          context_confidence: "exact",
        }),
      ],
      now: NOW,
    }).panels[0];
    expect(panel?.context_usage).toMatchObject({
      value: {
        used_percent: 75,
        remaining_percent: 25,
        used_tokens: 150_000,
        limit_tokens: 200_000,
        remaining_tokens: 50_000,
      },
      provenance: "event",
      confidence: "high",
    });
  });

  test("projects percentage-only context usage without fabricating exact counts", () => {
    const panel = projectScene({
      snapshot: snapshot([hb({ platform: "cursor" })]),
      events: [
        ev({
          event_type: "context.observed",
          used_percent: 41.25,
          context_confidence: "reported",
        }),
      ],
      now: NOW,
    }).panels[0];
    expect(panel?.context_usage).toMatchObject({
      value: { used_percent: 41.25, remaining_percent: 58.75 },
      provenance: "event",
      confidence: "high",
    });
    expect(panel?.context_usage?.value.used_tokens).toBeUndefined();
    expect(panel?.context_usage?.value.limit_tokens).toBeUndefined();
    expect(panel?.context_band.value).toBe("ample");
  });

  test("progress rhythm follows evidence windows, never silence forecasts", () => {
    const rhythm = (events: CodecSourceEvidence[]) =>
      projectScene({ snapshot: snapshot([hb({})]), events, now: NOW }).panels[0]?.progress_rhythm
        .value;

    expect(rhythm([ev({ event_type: "turn.started", ts: "2026-08-16T10:04:30.000Z" })])).toBe(
      "just-started",
    );
    expect(
      rhythm([
        ev({
          event_type: "tool.completed",
          ts: "2026-08-16T10:04:40.000Z",
          category: "edit",
          outcome: "ok",
        }),
      ]),
    ).toBe("in-motion");
    // A completed turn is idle immediately, even inside the old cue window.
    expect(rhythm([ev({ event_type: "turn.completed", ts: "2026-08-16T10:04:55.000Z" })])).toBe(
      "unknown",
    );
    expect(rhythm([ev({ event_type: "turn.completed", ts: "2026-08-16T09:00:00.000Z" })])).toBe(
      "unknown",
    );

    expect(
      rhythm([
        ev({ event_type: "tool.completed", ts: "2026-08-16T10:03:20.000Z", outcome: "ok" }),
        ev({ event_type: "command.completed", ts: "2026-08-16T10:03:55.000Z", outcome: "ok" }),
        ev({ event_type: "tool.completed", ts: "2026-08-16T10:04:40.000Z", outcome: "ok" }),
      ]),
    ).toBe("steady");

    expect(
      rhythm([
        ev({ event_type: "tool.completed", ts: "2026-08-16T10:04:40.000Z", outcome: "ok" }),
        ev({ event_type: "command.completed", ts: "2026-08-16T10:04:45.000Z", outcome: "ok" }),
        ev({ event_type: "progress.observed", ts: "2026-08-16T10:04:50.000Z", outcome: "ok" }),
        ev({ event_type: "tool.completed", ts: "2026-08-16T10:04:55.000Z", outcome: "ok" }),
      ]),
    ).toBe("bursty");

    const duplicate = ev({
      event_type: "tool.completed",
      ts: "2026-08-16T10:04:55.000Z",
      outcome: "ok",
    });
    expect(rhythm([duplicate, duplicate, duplicate, duplicate])).toBe("in-motion");
  });

  test("last failure keeps its own span and timestamp after three other successes", () => {
    const parent = ev({
      event_type: "tool.requested",
      span_id: "shell",
      intent: "Verify the page",
    });
    const start = ev({
      event_type: "command.started",
      parent_span_id: "shell",
      span_id: "verify",
      tool_name: "sample",
    });
    const other = ev({
      event_type: "command.started",
      span_id: "build",
      intent: "Build the client",
      ts: "2026-08-16T10:04:50.000Z",
    });
    const failure = ev({
      event_type: "command.completed",
      span_id: "verify",
      outcome: "error",
      exit_code: 1,
      failure_class: "page_content_mismatch",
      ts: "2026-08-16T10:04:55.000Z",
    });
    const successes = [56, 57, 58].map((second) =>
      ev({ event_type: "tool.completed", outcome: "ok", ts: `2026-08-16T10:04:${second}.000Z` }),
    );
    const events = [parent, start, other, failure, ...successes];
    const project = (now: string) =>
      projectScene({ snapshot: snapshot([hb({})]), events, now }).panels[0]!;
    const panel = project(NOW);
    expect(panel.recent_actions.map((a) => a.outcome)).toEqual(["ok", "ok", "ok"]);
    expect(panel.operation?.value.intent).toBe("Build the client");
    expect(panel.last_failure).toMatchObject({
      value: { action: "Verify the page", reason: "Expected text missing from page", exit_code: 1 },
      observed_at: failure.ts,
      evidence_event_ids: [start.event_id, failure.event_id],
    });
    expect(project("2026-08-16T10:10:00.000Z").last_failure).toBeUndefined();
  });

  test("failures outlive a busy action trail and only the matching retry can clear them", () => {
    const project = (events: CodecSourceEvidence[]) =>
      projectScene({ snapshot: snapshot([hb({})]), events, now: NOW }).panels[0]!;
    const start = ev({
      event_type: "turn.started",
      turn_id: "turn",
      ts: "2026-08-16T09:55:00.000Z",
    });
    const command = (span_id: string, tool_name: string, ts: string) =>
      ev({
        event_type: "command.started",
        outcome: "started",
        turn_id: "turn",
        ts,
        span_id,
        tool_name,
        tool_namespace: "command",
        intent: "Verify the sample page",
        operation_fingerprint: { digest: "same-argv", scope: "generation", key_epoch: "key" },
      });
    const fail = ev({
      event_type: "command.completed",
      span_id: "one",
      turn_id: "turn",
      ts: "2026-08-16T09:55:02.000Z",
      outcome: "error",
      failure_class: "page_content_mismatch",
      exit_code: 1,
    });
    const events = [start, command("one", "check", "2026-08-16T09:55:01.000Z"), fail];
    for (let i = 0; i < 80; i++)
      events.push(ev({ event_type: "tool.completed", outcome: "ok", turn_id: "turn" }));
    events.push(command("other", "different", "2026-08-16T10:04:56.000Z"));
    expect(project(events).operation?.value.state).toBe("active");
    events.push(
      ev({
        event_type: "command.completed",
        outcome: "ok",
        turn_id: "turn",
        span_id: "other",
        ts: "2026-08-16T10:04:57.000Z",
      }),
    );
    expect(
      project(events.map((row) => (row === fail ? { ...row, turn_id: undefined } : row)))
        .last_failure,
    ).toBeDefined();
    const noisy = project(events);
    expect(noisy.last_failure?.value).toMatchObject({
      reason: "Expected text missing from page",
      action: "Verify the sample page",
      exit_code: 1,
    });
    expect(noisy.last_recovery).toBeUndefined();
    expect(noisy.expression.value).not.toBe("recovering");
    expect(noisy.attention.value).toBe("none");
    const retry = command("retry", "check", "2026-08-16T10:04:58.000Z");
    const success = ev({
      event_type: "command.completed",
      outcome: "ok",
      span_id: "retry",
      turn_id: "turn",
      ts: "2026-08-16T10:04:59.000Z",
    });
    expect(project([...events, retry]).operation?.value.state).toBe("retrying");
    const recovered = project([...events, retry, success]);
    expect(recovered.last_failure).toBeUndefined();
    expect(recovered.last_recovery).toMatchObject({
      value: {
        reason: "Expected text missing from page",
        failed_at: fail.ts,
        action: "Verify the sample page",
      },
      observed_at: success.ts,
      evidence_event_ids: [events[1]!.event_id, fail.event_id, success.event_id],
    });
    expect(recovered.expression.value).toBe("recovering");
    expect(recovered.friction).toBeUndefined();
    expect(
      project([...events, ev({ event_type: "turn.started", turn_id: "next", ts: NOW })])
        .last_failure,
    ).toBeUndefined();
    expect(
      project([...events, ev({ event_type: "coord.task_changed", ts: NOW })]).last_failure,
    ).toBeUndefined();
  });

  test("a classified search miss is quiet, an ordinary error prompts investigation and an explicit access failure alerts", () => {
    const project = (events: CodecSourceEvidence[]) =>
      projectScene({ snapshot: snapshot([hb({})]), events, now: NOW });
    const failure = (failure_class: string) =>
      ev({
        event_type: "command.completed",
        ts: NOW,
        outcome: "error",
        parent_span_id: "parent",
        failure_outcome: "failed",
        failure_class,
        exit_code: 1,
      });
    const wrapper = ev({
      event_type: "tool.completed",
      outcome: "error",
      span_id: "parent",
      ts: NOW,
    });
    const miss = project([failure("search_no_match"), wrapper]);
    const quiet = miss.panels[0]!;
    expect(quiet.last_failure).toBeUndefined();
    expect(quiet.recent_actions.map((a) => a.outcome)).toEqual(["no match"]);
    expect(quiet.friction).toBeUndefined();
    expect(quiet.attention.value).toBe("none");
    expect(deriveCodecEffects(project([]), miss)).toEqual([]);
    const regular = project([failure("unknown_option")]);
    expect(regular.panels[0]!.expression.value).toBe("investigating");
    expect(deriveCodecEffects(miss, regular)).toEqual([]);
    const denied = project([failure("permission_denied")]);
    expect(denied.panels[0]!.last_failure?.value.reason).toBe("Permission denied");
    expect(denied.panels[0]!.expression.value).toBe("alert");
    expect(denied.panels[0]!.lifecycle.value).not.toBe("blocked");
    expect(deriveCodecEffects(regular, denied).map((cue) => cue.kind)).toEqual(["error"]);
  });

  test("repeated denials keep the first citation but do not replay the alarm", () => {
    const events = ["a", "b"].flatMap((span_id) => [
      ev({
        event_type: "tool.requested",
        span_id,
        tool_name: "Write",
        ts: NOW,
        outcome: "started",
        operation_fingerprint: { digest: "same-write", scope: "root", key_epoch: "key" },
      }),
      ev({
        event_type: "tool.completed",
        span_id,
        ts: NOW,
        outcome: "error",
        failure_outcome: "denied",
      }),
    ]);
    const project = (count: number) =>
      projectScene({ snapshot: snapshot([hb({})]), events: events.slice(0, count), now: NOW });
    const failed = project(2);
    const retry = project(3);
    const denied = project(4);
    expect(failed.panels[0]?.attention.value).toBe("error");
    expect(denied.panels[0]?.last_failure?.value).toMatchObject({
      count: 2,
      first_event_id: events[1]!.event_id,
      severity: "blocker",
    });
    expect(denied.panels[0]?.attention.value).toBe("friction");
    expect(deriveCodecEffects(retry, denied)).toEqual([]);
  });

  test("recent actions keep the newest three closed actions only", () => {
    const scene = projectScene({
      snapshot: snapshot([hb({})]),
      events: [
        ev({
          event_type: "tool.completed",
          category: "research",
          outcome: "ok",
          ts: "2026-08-16T10:01:00.000Z",
        }),
        ev({
          event_type: "tool.completed",
          category: "edit",
          outcome: "ok",
          ts: "2026-08-16T10:02:00.000Z",
        }),
        ev({
          event_type: "command.completed",
          category: "diagnostic",
          outcome: "error",
          ts: "2026-08-16T10:03:00.000Z",
        }),
        ev({
          event_type: "tool.completed",
          category: "test",
          outcome: "ok",
          ts: "2026-08-16T10:04:00.000Z",
        }),
        ev({
          event_type: "tool.requested",
          category: "build",
          outcome: "started",
          ts: "2026-08-16T10:04:30.000Z",
        }),
      ],
      now: NOW,
    });
    const trail = scene.panels[0]?.recent_actions ?? [];
    expect(trail).toHaveLength(3);
    expect(trail.map((a) => a.category)).toEqual(["test", "diagnostic", "edit"]);
  });

  test("intent history keeps the newest three bounded labels with source metadata", () => {
    const scene = projectScene({
      snapshot: snapshot([hb({})]),
      events: [
        ev({
          event_type: "tool.requested",
          category: "research",
          tool_name: "Read",
          intent: "Read the oldest source",
          ts: "2026-08-16T10:01:00.000Z",
        }),
        ev({
          event_type: "command.started",
          category: "diagnostic",
          tool_name: "Bash",
          intent: "Measure the first overflow",
          ts: "2026-08-16T10:02:00.000Z",
        }),
        ev({
          event_type: "tool.requested",
          category: "edit",
          tool_name: "apply_patch",
          intent: "Clip the animated paint",
          ts: "2026-08-16T10:03:00.000Z",
        }),
        ev({
          event_type: "tool.requested",
          adapter: "codex",
          category: "test",
          tool_name: "exec_command",
          intent: "Verify the repaired viewport",
          live_overlay: true,
          ts: "2026-08-16T10:04:00.000Z",
        }),
      ],
      now: NOW,
    });

    expect(scene.panels[0]?.intent_history).toEqual([
      expect.objectContaining({
        text: "Verify the repaired viewport",
        category: "test",
        tool_name: "exec_command",
        adapter: "codex",
        live_overlay: true,
      }),
      expect.objectContaining({ text: "Clip the animated paint", category: "edit" }),
      expect.objectContaining({ text: "Measure the first overflow", category: "diagnostic" }),
    ]);
  });

  test("an inherited command label does not crowd the previous step out of history", () => {
    const events = [
      ev({ event_type: "tool.requested", intent: "Read the guide" }),
      ev({ event_type: "tool.requested", intent: "Check status" }),
      ev({ event_type: "command.started", intent: "Check status" }),
    ];
    const panel = projectScene({ snapshot: snapshot([hb({})]), events, now: NOW }).panels[0];
    expect(panel?.intent_history?.map((item) => item.text)).toEqual([
      "Check status",
      "Read the guide",
    ]);
    expect(panel?.intent_history?.[0]?.event_id).toBe(events[2]!.event_id);
  });

  test("evidence-backed panel survives a swept heartbeat; noise and stale evidence do not", () => {
    const events = [
      ev({
        event_type: "coord.identity_attested",
        identity_name: "Quentin",
        ts: "2026-08-16T09:00:00.000Z",
      }),
      ev({
        event_type: "coord.task_changed",
        task: "Review fixes",
        ts: "2026-08-16T09:30:00.000Z",
      }),
      ev({
        event_type: "tool.requested",
        category: "research",
        outcome: "started",
        ts: "2026-08-16T10:03:00.000Z",
      }),
      // a different instance with only incidental evidence: no panel
      ev({
        event_type: "coord.status_observed",
        instance_id: "inst-noise",
        ts: "2026-08-16T10:03:00.000Z",
      }),
      // a third instance whose evidence is far outside the window: no panel
      ev({
        event_type: "tool.requested",
        instance_id: "inst-old",
        category: "edit",
        ts: "2026-08-16T05:00:00.000Z",
      }),
      ev({
        event_type: "coord.identity_attested",
        instance_id: "inst-old",
        identity_name: "Old",
        ts: "2026-08-16T05:00:00.000Z",
      }),
    ];
    const scene = projectScene({ snapshot: snapshot([]), events, now: NOW });
    expect(scene.panels.map((p) => p.identity.display_name)).toEqual(["Quentin"]);
    const q = scene.panels[0];
    if (!q) throw new Error("panel missing");
    // Non-end evidence 2 minutes old: online, event-backed, medium confidence.
    expect(q.presence).toMatchObject({
      value: "online",
      provenance: "event",
      confidence: "medium",
    });
    expect(q.activity).toMatchObject({ value: "working", provenance: "event" });
    expect(q.identity.task?.value).toBe("Review fixes");

    // A completed generation no longer occupies an evidence-only tile.
    const endedScene = projectScene({
      snapshot: snapshot([]),
      events: [...events, ev({ event_type: "session.ended", ts: "2026-08-16T10:04:00.000Z" })],
      now: NOW,
    });
    expect(endedScene.panels).toHaveLength(0);
  });

  test("stale-sweep observations never resurrect a dormant instance as online", () => {
    // The exact shape found on 2026-09-09: real work the previous evening, no
    // session.ended (nobody ran harn-end), then two fresh sweep observations
    // written by the sweeper and the finalizer about this instance.
    const events = [
      ev({
        event_type: "coord.identity_attested",
        identity_name: "Erika",
        ts: "2026-08-15T21:57:00.000Z",
      }),
      ev({
        event_type: "coord.task_changed",
        task: "Shopify theme token auth",
        ts: "2026-08-15T21:57:10.000Z",
      }),
      ev({ event_type: "turn.started", ts: "2026-08-15T21:57:20.000Z" }),
      ev({
        event_type: "tool.completed",
        category: "edit",
        outcome: "ok",
        ts: "2026-08-15T21:57:59.000Z",
      }),
      ev({ event_type: "lifecycle.sweep_observed", ts: "2026-08-16T10:04:58.000Z" }),
      ev({ event_type: "lifecycle.sweep_observed", ts: "2026-08-16T10:04:58.500Z" }),
    ];
    const scene = projectScene({ snapshot: snapshot([]), events, now: NOW });
    expect(scene.panels.filter((p) => p.presence.value === "online")).toHaveLength(0);
    expect(scene.panels).toHaveLength(0);

    // A termination observation is the same kind of statement about absence.
    const terminated = projectScene({
      snapshot: snapshot([]),
      events: [
        ...events.slice(0, 4),
        ev({ event_type: "session.termination_observed", ts: "2026-08-16T10:04:58.000Z" }),
      ],
      now: NOW,
    });
    expect(terminated.panels).toHaveLength(0);
  });

  test("a swept heartbeat with live work still renders online after a sweep observation", () => {
    // The guard the evidence-backed path exists for: the sweeper can remove a
    // heartbeat while the agent's own events keep arriving. The sweep must not
    // demote that agent, and it must not be what keeps the agent visible either.
    const events = [
      ev({
        event_type: "coord.identity_attested",
        identity_name: "Quentin",
        ts: "2026-08-16T10:02:00.000Z",
      }),
      ev({ event_type: "lifecycle.sweep_observed", ts: "2026-08-16T10:02:30.000Z" }),
      ev({
        event_type: "tool.requested",
        category: "research",
        outcome: "started",
        ts: "2026-08-16T10:03:00.000Z",
      }),
      ev({ event_type: "lifecycle.sweep_observed", ts: "2026-08-16T10:04:50.000Z" }),
    ];
    const scene = projectScene({ snapshot: snapshot([]), events, now: NOW });
    expect(scene.panels.map((p) => p.identity.display_name)).toEqual(["Quentin"]);
    const q = scene.panels[0];
    if (!q) throw new Error("panel missing");
    expect(q.presence).toMatchObject({ value: "online", provenance: "event" });
    // Recency is the agent's own newest event, not the sweeper's.
    expect(q.presence.observed_at).toBe("2026-08-16T10:03:00.000Z");
    expect(q.updated_at).toBe("2026-08-16T10:03:00.000Z");
  });

  test("a heartbeat panel's expression recency ignores sweep observations", () => {
    const stale = hb({
      instance_id: "inst-stale",
      name: "Rafael",
      last_heartbeat: "2026-08-16T09:30:00.000Z",
      age_seconds: 2100,
      ledger_state: "live",
    });
    const scene = projectScene({
      snapshot: snapshot([], [stale]),
      events: [
        ev({
          event_type: "lifecycle.sweep_observed",
          instance_id: "inst-stale",
          ts: "2026-08-16T10:04:58.000Z",
        }),
      ],
      now: NOW,
    });
    const panel = scene.panels.find((p) => p.instance_id === "inst-stale");
    if (!panel) throw new Error("panel missing");
    expect(panel.presence.value).toBe("unknown");
    expect(panel.updated_at).toBe("2026-08-16T09:30:00.000Z");
  });

  test("coord.identity_attested alone is incidental and does not create a panel", () => {
    const scene = projectScene({
      snapshot: snapshot([]),
      events: [
        ev({
          event_type: "coord.identity_attested",
          identity_name: "Ghost",
          instance_id: "inst-ghost",
          ts: "2026-08-16T10:04:00.000Z",
        }),
      ],
      now: NOW,
    });
    expect(scene.panels).toHaveLength(0);
  });

  test("quiet stale evidence does not linger as unknown panels", () => {
    const scene = projectScene({
      snapshot: snapshot([]),
      events: [
        ev({
          event_type: "coord.identity_attested",
          identity_name: "Quentin",
          ts: "2026-08-16T09:50:00.000Z",
        }),
        ev({
          event_type: "tool.requested",
          category: "research",
          outcome: "started",
          ts: "2026-08-16T09:50:00.000Z",
        }),
      ],
      now: NOW,
    });
    expect(scene.panels).toHaveLength(0);
  });

  test("a heartbeat panel is never duplicated by evidence", () => {
    const scene = projectScene({
      snapshot: snapshot([hb({})]),
      events: [
        ev({ event_type: "tool.requested", category: "research", ts: "2026-08-16T10:03:00.000Z" }),
      ],
      now: NOW,
    });
    expect(scene.panels).toHaveLength(1);
  });

  test("mixed-adapter sessions keep their operation evidence isolated", () => {
    const scene = projectScene({
      snapshot: snapshot([
        hb({ instance_id: "inst-claude", name: "Claude" }),
        hb({ instance_id: "inst-codex", name: "Codex" }),
        hb({ instance_id: "inst-cursor", name: "Cursor" }),
      ]),
      events: [
        ev({
          event_type: "tool.requested",
          instance_id: "inst-claude",
          span_id: "span-claude",
          tool_namespace: "claude-code",
          tool_name: "Read",
          category: "research",
        }),
        ev({
          event_type: "tool.requested",
          instance_id: "inst-codex",
          span_id: "span-codex",
          tool_namespace: "functions",
          tool_name: "apply_patch",
          category: "edit",
        }),
        ev({
          event_type: "tool.requested",
          instance_id: "inst-cursor",
          span_id: "span-cursor",
          tool_namespace: "cursor",
          tool_name: "StrReplace",
          category: "edit",
        }),
      ],
      now: NOW,
    });

    expect(
      Object.fromEntries(
        scene.panels.map((panel) => [panel.identity.display_name, panel.operation?.value.label]),
      ),
    ).toEqual({ Claude: "Reading", Codex: "Editing files", Cursor: "Editing with StrReplace" });
    expect(scene.team_ambience.value).toBe("busy");
  });

  test("ping transients render only unexpired and only between rendered panels", () => {
    const panels = snapshot([hb({}), hb({ instance_id: "inst-2", name: "Kai" })]);
    const scene = projectScene({
      snapshot: panels,
      events: [
        // fresh ping between two panels: renders
        ev({
          event_type: "coord.message_observed",
          ping_to: "inst-2",
          ts: "2026-08-16T10:04:57.000Z",
        }),
        // expired ping: suppressed
        ev({
          event_type: "coord.message_observed",
          ping_to: "inst-2",
          ts: "2026-08-16T10:00:00.000Z",
        }),
        // ping to an un-paneled instance: suppressed, never guessed
        ev({
          event_type: "coord.message_observed",
          ping_to: "inst-ghost",
          ts: "2026-08-16T10:04:58.000Z",
        }),
      ],
      now: NOW,
    });
    expect(scene.transients).toHaveLength(1);
    expect(scene.transients[0]).toMatchObject({
      kind: "message",
      from_instance_id: "inst-1",
      to_instance_id: "inst-2",
      provenance: "event",
    });
    expect(Date.parse(scene.transients[0]?.expires_at ?? "")).toBeGreaterThan(Date.parse(NOW));
  });

  test("team ambience is deterministic from activity", () => {
    const busy = projectScene({
      snapshot: snapshot([hb({}), hb({ instance_id: "inst-2", name: "Kai" })]),
      events: [],
      now: NOW,
    });
    expect(busy.team_ambience.value).toBe("busy");

    const alert = projectScene({
      snapshot: snapshot([hb({ activity: "needs_input" })]),
      events: [],
      now: NOW,
    });
    expect(alert.team_ambience.value).toBe("alert");

    const empty = projectScene({ snapshot: snapshot([]), events: [], now: NOW });
    expect(empty.team_ambience.value).toBe("unknown");
  });

  test("joins parentage through V3 generation ids, not parent_session_id", () => {
    const parentGen = "gen_11111111-1111-7111-8111-111111111111";
    const childGen = "gen_22222222-2222-7222-8222-222222222222";
    const scene = projectScene({
      snapshot: snapshot([
        hb({ instance_id: "inst-parent", name: "Parent", generation_id: parentGen }),
        hb({ instance_id: "inst-child", name: "Child", generation_id: childGen }),
      ]),
      events: [
        ev({
          instance_id: "inst-child",
          event_type: "session.started",
          generation_id: childGen,
          parent_generation_id: parentGen,
        }),
        ev({
          instance_id: "inst-parent",
          event_type: "agent.started",
          generation_id: parentGen,
          child_generation_id: childGen,
        }),
      ],
      now: NOW,
    });
    const child = scene.panels.find((panel) => panel.instance_id === "inst-child");
    expect(child?.parent_instance_id?.value).toBe("inst-parent");
  });

  test("a parent announcement links each heartbeat-only child using its own event", () => {
    const children = ["one", "two"];
    const announcements = children.map((id) =>
      ev({
        event_type: "agent.started",
        instance_id: "parent",
        generation_id: "parent-gen",
        child_generation_id: id,
      }),
    );
    const scene = projectScene({
      snapshot: snapshot([
        hb({ instance_id: "parent", generation_id: "parent-gen" }),
        ...children.map((id) => hb({ instance_id: id, generation_id: id })),
      ]),
      events: announcements,
      now: NOW,
    });
    for (const announcement of announcements) {
      const child = scene.panels.find(
        (panel) => panel.instance_id === announcement.child_generation_id,
      );
      expect(child?.parent_instance_id).toMatchObject({
        value: "parent",
        evidence_event_ids: [announcement.event_id],
      });
    }
  });

  test("a fresh generation cannot inherit the previous generation's parent, task or wait", () => {
    const scene = projectScene({
      snapshot: snapshot([
        hb({ instance_id: "parent", generation_id: "parent-gen" }),
        hb({ instance_id: "child", generation_id: "new", activity: "idle" }),
      ]),
      events: [
        ev({
          event_type: "session.started",
          instance_id: "child",
          generation_id: "old",
          parent_generation_id: "parent-gen",
        }),
        ev({
          event_type: "coord.task_changed",
          instance_id: "child",
          generation_id: "old",
          task: "Old",
        }),
        ev({
          event_type: "wait.started",
          instance_id: "child",
          generation_id: "old",
          wait_kind: "needs_input",
          ts: "2026-08-16T10:04:55.000Z",
        }),
      ],
      now: NOW,
    });
    const child = scene.panels.find((panel) => panel.instance_id === "child");
    expect(child?.activity.value).toBe("idle");
    expect(child?.identity.task).toBeUndefined();
    expect(child?.parent_instance_id).toBeUndefined();
  });

  test("new work survives a delayed heartbeat after restart without inheriting stale state", () => {
    const previous = hb({
      generation_id: "old",
      last_heartbeat: "2026-08-16T10:01:00.000Z",
      task: "Previous task",
      activity: "needs_input",
    });
    const events = [
      ev({ event_type: "coord.task_changed", generation_id: "old", task: "Previous task" }),
      ev({ event_type: "session.started", generation_id: "new", ts: "2026-08-16T10:04:10.000Z" }),
      ev({ event_type: "turn.started", generation_id: "new", ts: "2026-08-16T10:04:20.000Z" }),
    ];
    for (const rows of [snapshot([]), snapshot([previous]), snapshot([], [previous])]) {
      const scene = projectScene({ snapshot: rows, events, now: NOW });
      expect(scene.panels).toHaveLength(1);
      expect(scene.panels[0]?.presence.provenance).toBe("event");
      expect(scene.panels[0]?.activity.value).toBe("working");
      expect(scene.panels[0]?.identity.task).toBeUndefined();
    }
  });

  test("terminal ledger snapshots leave Codec immediately", () => {
    const scene = projectScene({
      snapshot: snapshot(
        [],
        [],
        [
          hb({
            instance_id: "inst-done",
            name: "Done",
            ledger_state: "terminal",
            started_at: "2026-08-16T10:00:00.000Z",
            last_heartbeat: "2026-08-16T10:00:00.000Z",
            age_seconds: 300,
          }),
        ],
      ),
      events: [
        ev({
          instance_id: "inst-done",
          event_type: "session.ended",
          ts: "2026-08-16T10:04:00.000Z",
        }),
      ],
      now: NOW,
    });
    expect(scene.panels).toHaveLength(0);
  });

  test("event evidence cannot recreate a terminal row from the active snapshot", () => {
    const scene = projectScene({
      snapshot: snapshot([hb({ ledger_state: "terminal" })]),
      events: [ev({ event_type: "turn.started", ts: "2026-08-16T10:04:00.000Z" })],
      now: NOW,
    });
    expect(scene.panels).toHaveLength(0);
  });

  test("session end removes a fresh leftover cache but a later heartbeat can restore it", () => {
    const ended = ev({ event_type: "session.ended", ts: "2026-08-16T10:04:00.000Z" });
    const oldCache = hb({ last_heartbeat: "2026-08-16T10:03:59.000Z", age_seconds: 61 });
    expect(
      projectScene({ snapshot: snapshot([oldCache]), events: [ended], now: NOW }).panels,
    ).toHaveLength(0);

    const resumedCache = hb({ last_heartbeat: "2026-08-16T10:04:30.000Z", age_seconds: 30 });
    expect(
      projectScene({ snapshot: snapshot([resumedCache]), events: [ended], now: NOW }).panels,
    ).toHaveLength(1);
  });

  test("recovery-required ledger state presents as recovering", () => {
    const scene = projectScene({
      snapshot: snapshot([
        hb({ ledger_state: "recovery-required", last_heartbeat: "2026-08-16T10:04:50.000Z" }),
      ]),
      events: [],
      now: NOW,
    });
    expect(scene.panels[0]?.ledger_state?.value).toBe("recovery-required");
    expect(scene.panels[0]?.expression.value).toBe("recovering");
  });

  test("projects open span activity without replacing declared task", () => {
    const scene = projectScene({
      snapshot: snapshot([hb({ task: "Ship Codec activity" })]),
      events: [
        ev({
          event_type: "tool.requested",
          ts: "2026-08-16T10:04:30.000Z",
          span_id: "span-open",
          tool_namespace: "functions",
          tool_name: "apply_patch",
          category: "edit",
          outcome: "started",
        }),
      ],
      now: NOW,
    });
    expect(scene.panels[0]?.identity.task?.value).toBe("Ship Codec activity");
    expect(scene.panels[0]?.operation?.value).toMatchObject({
      label: "Editing files",
      category: "edit",
      state: "active",
      elapsed_ms: 30_000,
    });
    expect(scene.panels[0]?.telemetry?.value).toBe("unknown");
  });

  test("typed waits ask for operator attention only when the wait kind does", () => {
    const permission = projectScene({
      snapshot: snapshot([]),
      events: [
        ev({ event_type: "turn.started", ts: "2026-08-16T10:03:00.000Z" }),
        ev({
          event_type: "wait.started",
          ts: "2026-08-16T10:04:00.000Z",
          wait_id: "permission-1",
          wait_kind: "permission",
        }),
      ],
      now: NOW,
    });
    expect(permission.panels[0]?.activity.value).toBe("needs-input");
    expect(permission.panels[0]?.operation?.value.label).toBe("Waiting for permission");

    const scheduled = projectScene({
      snapshot: snapshot([]),
      events: [
        ev({ event_type: "turn.started", ts: "2026-08-16T10:03:00.000Z" }),
        ev({
          event_type: "wait.started",
          ts: "2026-08-16T10:04:00.000Z",
          wait_id: "schedule-1",
          wait_kind: "scheduled",
        }),
      ],
      now: NOW,
    });
    expect(scheduled.panels[0]?.activity.value).toBe("idle");
    expect(scheduled.panels[0]?.operation?.value.label).toBe("Scheduled wait");
  });

  test("a historical recovery event is not a sticky recovering expression", () => {
    const scene = projectScene({
      snapshot: snapshot([hb({ activity: "idle" })]),
      events: [
        ev({
          event_type: "lifecycle.recovered",
          ts: "2026-08-16T09:00:00.000Z",
          recovered: true,
          recovery_reason: "span_salvage",
        }),
      ],
      now: NOW,
    });
    expect(scene.panels[0]?.expression.value).toBe("neutral");
  });
});

// Heartbeat rows and ledger evidence key the same session differently: a row
// with an adapter-native owner id reports it as `instance_id` and carries the
// canonical `inst_*` id in `v3_instance_id`, while ledger evidence is always
// canonical. These cover the join, and the fixtures above deliberately do not:
// they use one id for both sides, which is exactly why an unaligned projection
// looked correct in tests while duplicating every named panel in production.
describe("canonical and native instance ids", () => {
  const NATIVE = "d70c0519-5824-457f-8d27-3672b653e20b";
  const CANONICAL = `inst_${NATIVE}`;

  test("a previous alias cannot split evidence from the current row or create a second panel", () => {
    const native = hb({ instance_id: NATIVE, v3_instance_id: CANONICAL });
    const canonical = hb({ instance_id: CANONICAL });
    for (const [current, older] of [
      [native, canonical],
      [canonical, native],
    ] as const) {
      const scene = projectScene({
        snapshot: snapshot([current], [{ ...older, ledger_state: "live" }]),
        events: [ev({ instance_id: CANONICAL, event_type: "coord.task_changed", task: "Current" })],
        now: NOW,
      });
      expect(scene.panels).toHaveLength(1);
      expect(scene.panels[0]?.instance_id).toBe(current.instance_id);
      expect(scene.panels[0]?.identity.task?.value).toBe("Current");
    }
  });

  test("evidence keyed canonically lands on the aliased row's own panel", () => {
    const scene = projectScene({
      snapshot: snapshot([
        hb({
          instance_id: NATIVE,
          v3_instance_id: CANONICAL,
          name: "Yvonne",
          started_at: "2026-08-16T10:00:00.000Z",
        }),
      ]),
      events: [
        ev({
          event_type: "turn.started",
          instance_id: CANONICAL,
          turn_id: "turn-yvonne",
          ts: "2026-08-16T10:04:00.000Z",
        }),
        ev({
          event_type: "coord.task_changed",
          instance_id: CANONICAL,
          task: "Fix the codec panels",
          ts: "2026-08-16T10:04:30.000Z",
        }),
        ev({
          event_type: "tool.completed",
          instance_id: CANONICAL,
          tool_name: "Edit",
          category: "edit",
          outcome: "ok",
          ts: "2026-08-16T10:04:40.000Z",
        }),
      ],
      now: NOW,
    });
    // One panel, not the heartbeat panel plus a truncated-id duplicate.
    expect(scene.panels).toHaveLength(1);
    const panel = scene.panels[0];
    if (!panel) throw new Error("panel missing");
    expect(panel.instance_id).toBe(NATIVE);
    expect(panel.identity.display_name).toBe("Yvonne");
    // The evidence attached rather than folding under a second key.
    expect(panel.identity.task?.value).toBe("Fix the codec panels");
    expect(panel.recent_actions.length).toBeGreaterThan(0);
    expect(panel.timing).toMatchObject({
      value: {
        session_duration_ms: 300_000,
        last_turn_duration_ms: 60_000,
        working_duration_ms: 60_000,
        idle_duration_ms: 0,
        boundary_source: "heartbeat",
        observed_from: "2026-08-16T10:04:00.000Z",
        current_bucket: "working",
      },
      provenance: "projection",
      confidence: "medium",
    });
  });

  test("ping endpoints join through the alias", () => {
    const peerNative = "52e6e328-c3a0-4379-b011-eb7358b604d4";
    const scene = projectScene({
      snapshot: snapshot([
        hb({ instance_id: NATIVE, v3_instance_id: CANONICAL, name: "Yvonne" }),
        hb({ instance_id: peerNative, v3_instance_id: `inst_${peerNative}`, name: "Winifred" }),
      ]),
      events: [
        ev({
          event_type: "coord.message_observed",
          instance_id: CANONICAL,
          ping_to: `inst_${peerNative}`,
          ts: "2026-08-16T10:04:55.000Z",
        }),
      ],
      now: NOW,
    });
    expect(scene.transients).toHaveLength(1);
    expect(scene.transients[0]).toMatchObject({
      from_instance_id: NATIVE,
      to_instance_id: peerNative,
    });
  });

  test("a canonical id with no attested row keeps its own panel and a native stub name", () => {
    const orphan = "inst_ab12cd34-0000-0000-0000-000000000000";
    const scene = projectScene({
      snapshot: snapshot([]),
      events: [
        ev({
          event_type: "turn.started",
          instance_id: orphan,
          ts: "2026-08-16T10:04:45.000Z",
        }),
      ],
      now: NOW,
    });
    expect(scene.panels).toHaveLength(1);
    const panel = scene.panels[0];
    if (!panel) throw new Error("panel missing");
    expect(panel.instance_id).toBe(orphan);
    // The stub shows the native id, never eight characters of the `inst_` prefix.
    expect(panel.identity.display_name).toBe("ab12cd34");
  });

  test("canonicalInstanceIds maps attested native ids to their canonical id and nothing else", () => {
    const snap = snapshot(
      [hb({ instance_id: "native-1", v3_instance_id: "inst_native-1" })],
      [hb({ instance_id: "inst_projection-only", v3_instance_id: "inst_projection-only" })],
      [hb({ instance_id: "native-3", v3_instance_id: "inst_native-3" })],
    );
    const map = canonicalInstanceIds(snap);
    expect([...map.entries()]).toEqual([
      ["native-1", "inst_native-1"],
      ["native-3", "inst_native-3"],
    ]);
    // A binding key derived from this map is stable across a panel's id flip:
    // the evidence-only panel and the heartbeat panel resolve to one id.
    expect(map.get("native-1") ?? "native-1").toBe("inst_native-1");
    expect(map.get("inst_native-1") ?? "inst_native-1").toBe("inst_native-1");
  });

  test("aligning aligned events changes nothing", () => {
    const snap = snapshot([hb({ instance_id: NATIVE, v3_instance_id: CANONICAL, name: "Yvonne" })]);
    const events = [ev({ instance_id: CANONICAL, ts: "2026-08-16T10:04:30.000Z" })];
    const once = alignEventInstanceIds(events, snap);
    const twice = alignEventInstanceIds(once, snap);
    expect(once.map((e) => e.instance_id)).toEqual([NATIVE]);
    expect(twice).toEqual(once);
  });

  test("a row without an alias is left alone", () => {
    const events = [ev({ instance_id: CANONICAL })];
    expect(alignEventInstanceIds(events, snapshot([hb({ instance_id: "unrelated" })]))).toEqual(
      events,
    );
  });
});
