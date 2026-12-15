import { describe, expect, test } from "bun:test";

import {
  deriveExpressiveChannels,
  type ExpressiveAction,
  type ExpressiveInputs,
} from "./expression";

const NOW = "2026-08-16T12:00:00.000Z";

function at(secondsAgo: number): string {
  return new Date(Date.parse(NOW) - secondsAgo * 1000).toISOString();
}

let seq = 0;
function action(overrides: Partial<ExpressiveAction>): ExpressiveAction {
  seq += 1;
  return {
    category: "research",
    outcome: "ok",
    event_id: `ev-${seq}`,
    ts: at(5),
    ...overrides,
  };
}

function inputs(overrides: Partial<ExpressiveInputs>): ExpressiveInputs {
  return {
    presence: "online",
    activity: "working",
    lastTurnStarted: { ts: at(300), event_id: "prompt-1" },
    actions: [],
    openSubagents: 0,
    ...overrides,
  };
}

describe("deriveExpressiveChannels", () => {
  test("waiting holds on authoritative needs-input and sets input attention", () => {
    const c = deriveExpressiveChannels(inputs({ activity: "needs-input" }), NOW);
    expect(c.expression.value).toBe("waiting");
    expect(c.attention.value).toBe("input");
    expect(c.attention.expires_at).toBeDefined();
  });

  test("only an explicit obstacle triggers an error flash, then decays into friction", () => {
    const blocker = (age: number) =>
      action({
        outcome: "error",
        ts: at(age),
        event_id: "blocked",
        failure: { severity: "blocker", first_event_id: "blocked", first_observed_at: at(age) },
      });
    const fresh = deriveExpressiveChannels(inputs({ actions: [blocker(3)] }), NOW);
    expect(fresh.expression.value).toBe("alert");
    expect(fresh.attention.value).toBe("error");

    const decayed = deriveExpressiveChannels(inputs({ actions: [blocker(60)] }), NOW);
    expect(decayed.attention.value).toBe("friction");
    expect(decayed.expression.value).not.toBe("alert");

    const gone = deriveExpressiveChannels(inputs({ actions: [blocker(400)] }), NOW);
    expect(gone.attention.value).toBe("none");
  });

  test("recovering: a retry after a failure inside the open turn", () => {
    const c = deriveExpressiveChannels(
      inputs({
        actions: [
          action({ outcome: "error", ts: at(40), category: "build" }),
          action({ outcome: "ok", ts: at(20), category: "build", recovered_failure_id: "failure" }),
        ],
      }),
      NOW,
    );
    expect(c.expression.value).toBe("recovering");
    expect(c.expression.evidence_event_ids).toHaveLength(2);
  });

  test.each([
    true,
    false,
  ])("a previous turn's failure does not imply recovery (prompt=%s)", (prompt) => {
    const c = deriveExpressiveChannels(
      inputs({
        lastTurnStarted: prompt ? { ts: at(30), event_id: "new-prompt" } : undefined,
        lastTurnCompleted: { ts: at(60), event_id: "prior-stop" },
        actions: [
          action({ outcome: "error", ts: at(80), category: "build" }),
          action({ event_id: "new-edit", outcome: "ok", ts: at(20), category: "edit" }),
        ],
      }),
      NOW,
    );

    expect(c.expression.value).toBe("building");
    expect(c.expression.evidence_event_ids).toEqual(["new-edit"]);
  });

  test("celebrating on a fresh successful build/test, low confidence, brief", () => {
    const c = deriveExpressiveChannels(
      inputs({ actions: [action({ category: "test", outcome: "ok", ts: at(3) })] }),
      NOW,
    );
    expect(c.expression.value).toBe("celebrating");
    expect(c.expression.confidence).toBe("low");
    expect(c.attention.value).toBe("completion");

    const later = deriveExpressiveChannels(
      inputs({ actions: [action({ category: "test", outcome: "ok", ts: at(30) })] }),
      NOW,
    );
    expect(later.expression.value).toBe("verifying");
  });

  test.each([
    "idle",
    "unknown",
  ] as const)("%s does not inherit work, focus, children or a recent victory", (activity) => {
    for (const category of ["edit", "test", "coordinate"] as const) {
      const c = deriveExpressiveChannels(
        inputs({
          activity,
          actions: [action({ category, ts: at(2), intent: "Finish the task" })],
          openSubagents: 3,
          lastCompaction: { phase: "completed", ts: at(1), event_id: "compact" },
          lastImageObserved: { ts: at(1), event_id: "image" },
        }),
        NOW,
      );
      expect(c.expression.value).toBe("neutral");
      expect(c.attention.value).toBe("none");
      expect(c.focus_bubble).toBeUndefined();
    }
  });

  test("a new turn drops earlier work and success, even inside the celebration window", () => {
    const c = deriveExpressiveChannels(
      inputs({
        lastTurnStarted: { ts: at(1), event_id: "new" },
        lastTurnCompleted: { ts: at(2), event_id: "prior" },
        actions: [action({ category: "test", ts: at(3) })],
        lastImageObserved: { ts: at(4), event_id: "prior-image" },
      }),
      NOW,
    );
    expect(c.expression.value).toBe("focused");
    expect(c.attention.value).toBe("none");
  });

  test("coordinating while a subagent is open or coordination evidence is current", () => {
    expect(deriveExpressiveChannels(inputs({ openSubagents: 1 }), NOW).expression.value).toBe(
      "coordinating",
    );
    expect(
      deriveExpressiveChannels(
        inputs({ actions: [action({ category: "coordinate", ts: at(10) })] }),
        NOW,
      ).expression.value,
    ).toBe("coordinating");
  });

  test("investigating needs repeated research in one turn; curious is a single glance", () => {
    const investigate = deriveExpressiveChannels(
      inputs({
        actions: [
          action({ ts: at(90) }),
          action({ category: "diagnostic", ts: at(60) }),
          action({ ts: at(10) }),
        ],
      }),
      NOW,
    );
    expect(investigate.expression.value).toBe("investigating");

    const glance = deriveExpressiveChannels(inputs({ actions: [action({ ts: at(10) })] }), NOW);
    expect(glance.expression.value).toBe("curious");
  });

  test("an uncategorized action triggers neither building nor curious", () => {
    const c = deriveExpressiveChannels(
      inputs({ actions: [action({ category: "other", ts: at(5) })] }),
      NOW,
    );
    expect(c.expression.value).toBe("focused");
  });

  test("fresh, specific operations supersede a search streak and background children", () => {
    const reads = [action({ ts: at(18) }), action({ ts: at(15) }), action({ ts: at(12) })];
    for (const [current, expression] of [
      [action({ category: "edit" }), "building"],
      [action({ category: "test", outcome: "started" }), "verifying"],
      [action({ category: "coordinate", tool_name: "update_plan" }), "planning"],
      [action({ category: "research", tool_name: "view_image" }), "observing"],
      [action({ category: "diagnostic", intent: "Compare both approaches" }), "weighing"],
      [action({ category: "diagnostic", intent: "Run focused regression tests" }), "verifying"],
    ] as const) {
      const c = deriveExpressiveChannels(
        inputs({ actions: [...reads, current], openSubagents: 3 }),
        NOW,
      );
      expect(c.expression.value).toBe(expression);
      expect(c.expression.evidence_event_ids).toEqual([current.event_id]);
    }
  });

  test("research counts distinct consecutive operations, then pauses and fades", () => {
    const actions = [
      action({ ts: at(50) }),
      action({ ts: at(45), category: "edit" }),
      action({ ts: at(40), span_id: "one", outcome: "started" }),
      action({ ts: at(35), span_id: "one" }),
      action({ ts: at(8), span_id: "two" }),
    ];
    const readAt = (seconds: number) =>
      deriveExpressiveChannels(inputs({ actions }), at(-seconds)).expression.value;
    expect(readAt(0)).toBe("curious");
    actions.push(action({ ts: at(2), span_id: "three" }));
    expect(readAt(0)).toBe("investigating");
    expect(readAt(18)).toBe("deliberating");
    expect(readAt(62)).toBe("focused");
  });

  test("a run of opaque commands is not a search, and weighing needs completed results", () => {
    const commands = [8, 6, 4].map((t) => action({ category: "diagnostic", ts: at(t) }));
    const read = (when: string) =>
      deriveExpressiveChannels(inputs({ actions: commands }), when).expression;
    expect(read(at(3)).value).toBe("focused");
    expect(read(NOW)).toMatchObject({
      value: "weighing",
      confidence: "low",
      provenance: "inferred",
    });
    expect(read(at(-8)).value).toBe("deliberating");
    commands[2]!.outcome = "started";
    expect(read(NOW).value).toBe("focused");
  });

  test("specific declared operations and namespaced tools precede generic diagnostics", () => {
    for (const [operation, expected] of [
      [{ tool_name: "mcp__t3_code__preview_snapshot" }, "observing"],
      [{ tool_name: "TodoWrite" }, "planning"],
      [{ intent: "Confirm the export matches" }, "verifying"],
      [{ intent: "Draft a plan for the migration" }, "planning"],
      [{ intent: "Apply the patch to the dashboard" }, "building"],
      [{ intent: "Read a document about how to verify tests" }, "curious"],
    ] as const) {
      const actions = [action({ category: "diagnostic", ...operation })];
      expect(deriveExpressiveChannels(inputs({ actions }), NOW).expression.value).toBe(expected);
      expect(
        deriveExpressiveChannels(inputs({ activity: "idle", actions }), NOW).expression.value,
      ).toBe("neutral");
    }
  });

  test("a shell result borrows a declared comparison only from its own span", () => {
    const compare = action({
      category: "diagnostic",
      outcome: "started",
      ts: at(8),
      intent: "Compare build outputs",
      span_id: "comparison",
    });
    const result = (span_id: string) =>
      deriveExpressiveChannels(
        inputs({
          actions: [compare, action({ category: "diagnostic", span_id })],
        }),
        NOW,
      ).expression;
    expect(result("comparison")).toMatchObject({
      value: "weighing",
      provenance: "inferred",
      confidence: "low",
      evidence_event_ids: [compare.event_id],
    });
    expect(result("different").value).toBe("curious");
  });

  test("deliberating: research then a short quiet interval, inferred and low", () => {
    const c = deriveExpressiveChannels(inputs({ actions: [action({ ts: at(35) })] }), NOW);
    expect(c.expression.value).toBe("deliberating");
    expect(c.expression.provenance).toBe("inferred");
    expect(c.expression.confidence).toBe("low");
  });

  test("no open turn means turn-scoped rules cannot fire", () => {
    // Prompt and action both predate the last turn.completed: the turn is closed.
    const c = deriveExpressiveChannels(
      inputs({
        activity: "idle",
        lastTurnStarted: { ts: at(600), event_id: "prompt-1" },
        lastTurnCompleted: { ts: at(500), event_id: "stop-1" },
        actions: [action({ ts: at(550), intent: "stale intent" })],
      }),
      NOW,
    );
    expect(c.expression.value).not.toBe("deliberating");
    expect(c.expression.value).not.toBe("focused");
    expect(c.focus_bubble).toBeUndefined();
  });

  test("action evidence after the last stop opens a turn without a prompt row", () => {
    // Adapters on this stream emit no turn.started; a tool action newer
    // than the last turn.completed is the honest turn-open signal.
    const c = deriveExpressiveChannels(
      inputs({
        lastTurnStarted: undefined,
        lastTurnCompleted: { ts: at(500), event_id: "stop-1" },
        actions: [action({ category: "other", ts: at(5) })],
      }),
      NOW,
    );
    expect(c.expression.value).toBe("focused");
  });

  test("focus bubble: event-backed, summarizes without a clipping ellipsis and cites its event", () => {
    const c = deriveExpressiveChannels(
      inputs({
        actions: [
          action({
            ts: at(20),
            outcome: "started",
            intent: "review the historical project Codex config changes so every adapter agrees",
          }),
        ],
      }),
      NOW,
    );
    expect(c.focus_bubble?.value.text).toBe("review the historical project");
    expect(c.focus_bubble?.value.basis).toBe("event-backed");
    expect(c.focus_bubble?.expires_at).toBeDefined();
    expect(c.focus_bubble?.evidence_event_ids).toHaveLength(1);
  });

  test("neutral is the fallback with no evidence", () => {
    const c = deriveExpressiveChannels(
      inputs({ activity: "idle", lastTurnStarted: undefined }),
      NOW,
    );
    expect(c.expression.value).toBe("neutral");
    expect(c.attention.value).toBe("none");
  });
});

describe("extended-tier expressions", () => {
  test("blocked lifecycle outranks everything except needs-input waiting", () => {
    const blocked = deriveExpressiveChannels(
      inputs({
        lifecycleState: { value: "blocked", ts: at(30), event_id: "lc-1" },
        actions: [action({ category: "edit", ts: at(5) })],
      }),
      NOW,
    );
    expect(blocked.expression.value).toBe("blocked");
    const waiting = deriveExpressiveChannels(
      inputs({
        activity: "needs-input",
        lifecycleState: { value: "blocked", ts: at(30), event_id: "lc-1" },
      }),
      NOW,
    );
    expect(waiting.expression.value).toBe("waiting");
  });

  test("dormant on a long open timer wait, but never on input-like waits", () => {
    const dormant = deriveExpressiveChannels(
      inputs({ openWait: { kind: "timer", ts: at(90), event_id: "w-1" }, actions: [] }),
      NOW,
    );
    expect(dormant.expression.value).toBe("dormant");
    const farWake = deriveExpressiveChannels(
      inputs({
        openWait: {
          kind: "timer",
          ts: at(5),
          wake_at: new Date(Date.parse(NOW) + 600_000).toISOString(),
          event_id: "w-2",
        },
      }),
      NOW,
    );
    expect(farWake.expression.value).toBe("dormant");
    const inputWait = deriveExpressiveChannels(
      inputs({ openWait: { kind: "permission", ts: at(90), event_id: "w-3" } }),
      NOW,
    );
    expect(inputWait.expression.value).not.toBe("dormant");
  });

  test("dormant when presence is stale or an ended session is past its grace", () => {
    const stale = deriveExpressiveChannels(
      inputs({
        presence: "unknown",
        activity: "working",
        lastObservedAt: at(600),
      }),
      NOW,
    );
    expect(stale.expression).toMatchObject({
      value: "dormant",
      provenance: "projection",
      confidence: "medium",
    });

    const freshlyEnded = deriveExpressiveChannels(
      inputs({
        presence: "offline",
        activity: "idle",
        lastObservedAt: at(30),
        lastTurnCompleted: { ts: at(30), event_id: "stop-fresh" },
        lifecycleState: { value: "done", ts: at(30), event_id: "lc-fresh" },
      }),
      NOW,
    );
    expect(freshlyEnded.expression.value).toBe("wrapping-up");

    const sleeping = deriveExpressiveChannels(
      inputs({
        presence: "offline",
        activity: "idle",
        lastObservedAt: at(90),
        lastTurnCompleted: { ts: at(90), event_id: "stop-old" },
        lifecycleState: { value: "done", ts: at(90), event_id: "lc-old" },
      }),
      NOW,
    );
    expect(sleeping.expression.value).toBe("dormant");

    const onlineIdle = deriveExpressiveChannels(
      inputs({
        presence: "online",
        activity: "idle",
        lastObservedAt: at(600),
        lastTurnStarted: undefined,
      }),
      NOW,
    );
    expect(onlineIdle.expression.value).toBe("neutral");
  });

  test("compacting fires on a fresh compaction boundary and decays", () => {
    const started = deriveExpressiveChannels(
      inputs({ lastCompaction: { phase: "started", ts: at(60), event_id: "cp-1" } }),
      NOW,
    );
    expect(started.expression.value).toBe("compacting");
    const stale = deriveExpressiveChannels(
      inputs({ lastCompaction: { phase: "completed", ts: at(60), event_id: "cp-2" } }),
      NOW,
    );
    expect(stale.expression.value).not.toBe("compacting");
  });

  test("conducting at three open subagents, coordinating below", () => {
    expect(deriveExpressiveChannels(inputs({ openSubagents: 3 }), NOW).expression.value).toBe(
      "conducting",
    );
    expect(deriveExpressiveChannels(inputs({ openSubagents: 2 }), NOW).expression.value).toBe(
      "coordinating",
    );
  });

  test("observing on a fresh image artifact, investigating without one", () => {
    const research = [action({ ts: at(20) }), action({ ts: at(15) }), action({ ts: at(10) })];
    const observing = deriveExpressiveChannels(
      inputs({ actions: research, lastImageObserved: { ts: at(8), event_id: "img-1" } }),
      NOW,
    );
    expect(observing.expression.value).toBe("observing");
    const noImage = deriveExpressiveChannels(inputs({ actions: research }), NOW);
    expect(noImage.expression.value).toBe("investigating");
  });

  test("strained on a low context band inside an open turn", () => {
    const strained = deriveExpressiveChannels(
      inputs({ contextBand: "low", actions: [action({ ts: at(200) })] }),
      NOW,
    );
    expect(strained.expression.value).toBe("strained");
    const ample = deriveExpressiveChannels(
      inputs({ contextBand: "ample", actions: [action({ ts: at(200) })] }),
      NOW,
    );
    expect(ample.expression.value).not.toBe("strained");
  });

  test("a stamped completion briefly bows, then rests, without masking new work", () => {
    const done = deriveExpressiveChannels(
      inputs({
        activity: "idle",
        lastTurnStarted: undefined,
        lifecycleState: { value: "done", ts: at(10) },
      }),
      NOW,
    );
    expect(done.expression).toMatchObject({ value: "wrapping-up", provenance: "projection" });
    expect(done.expression.evidence_event_ids).toBeUndefined();
    const rested = deriveExpressiveChannels(
      inputs({
        activity: "idle",
        lifecycleState: { value: "done", ts: at(120), event_id: "lc-2" },
      }),
      NOW,
    );
    expect(rested.expression.value).toBe("neutral");
    const stillWorking = deriveExpressiveChannels(
      inputs({
        lifecycleState: { value: "done", ts: at(120), event_id: "lc-2" },
        actions: [action({ category: "edit", ts: at(5) })],
      }),
      NOW,
    );
    expect(stillWorking.expression.value).toBe("building");
  });
});
