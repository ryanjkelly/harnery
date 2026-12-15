import { describe, expect, test } from "bun:test";
import {
  CODEC_SCHEMA_VERSION,
  type CodecPanelScene,
  type CodecScene,
  type Presented,
} from "../contracts";
import { CodecEffectBudget } from "./budget";
import type { CodecEffectCue } from "./contracts";
import { deriveCodecEffects, effectForPreview } from "./derive";

const AT = "2026-08-30T20:00:00.000Z";

function shown<T>(value: T): Presented<T> {
  return { value, provenance: "projection", confidence: "high", observed_at: AT };
}

function panel(overrides: Partial<CodecPanelScene> = {}): CodecPanelScene {
  return {
    instance_id: "agent-a",
    identity: { display_name: "Aster" },
    presence: shown("online"),
    activity: shown("working"),
    lifecycle: shown("active"),
    expression: shown("focused"),
    attention: shown("none"),
    context_band: shown("ample"),
    progress_rhythm: shown("steady"),
    recent_actions: [],
    telemetry: shown("healthy"),
    character: { pack_id: "test", pack_version: "1" },
    updated_at: AT,
    ...overrides,
  };
}

function scene(panels: CodecPanelScene[], transients: CodecScene["transients"] = []): CodecScene {
  return {
    schema_version: CODEC_SCHEMA_VERSION,
    freshness: shown("live"),
    panels,
    remote_machines: [],
    relationships: [],
    transients,
    team_ambience: shown("busy"),
    generated_at: AT,
  };
}

describe("Codec effect derivation", () => {
  test("maps a new message transient to one point-to-point ping", () => {
    const next = scene(
      [panel(), panel({ instance_id: "agent-b" })],
      [
        {
          cue_id: "message-1",
          kind: "message",
          from_instance_id: "agent-a",
          to_instance_id: "agent-b",
          occurred_at: AT,
          expires_at: "2099-01-01T00:00:00.000Z",
          provenance: "event",
        },
      ],
    );
    expect(deriveCodecEffects(scene(next.panels), next)).toEqual([
      {
        id: "transient:message-1",
        kind: "ping",
        sourceInstanceId: "agent-a",
        targetInstanceId: "agent-b",
        priority: 3,
      },
    ]);
    expect(
      deriveCodecEffects(scene(next.panels), next, { seenTransientIds: new Set(["message-1"]) }),
    ).toEqual([]);
  });

  test("labels only proven transitions and ignores routine tool successes", () => {
    const change = (before: Partial<CodecPanelScene>, after: Partial<CodecPanelScene> = {}) =>
      deriveCodecEffects(scene([panel(before)]), scene([panel(after)])).map((cue) => cue.kind);
    expect(change({ telemetry: shown("degraded") })).toEqual(["restored"]);
    expect(change({ presence: shown("offline") })).toEqual(["online"]);
    expect(change({ lifecycle: shown("blocked") })).toEqual(["unblocked"]);
    expect(change({ activity: shown("idle") })).toEqual(["resumed"]);
    expect(change({ activity: shown("needs-input") })).toEqual(["resumed"]);
    expect(change({ presence: shown("unknown") })).toEqual([]);
    expect(change({ activity: shown("unknown") })).toEqual([]);
    expect(change({ activity: shown("idle") }, { lifecycle: shown("done") })).toEqual([
      "completed",
    ]);
    expect(change({ lifecycle: shown("done") }, { lifecycle: shown("done") })).toEqual([]);
    expect(change({}, { activity: shown("needs-input") })).toEqual(["input"]);
    expect(change({}, { lifecycle: shown("blocked") })).toEqual(["blocked"]);
    expect(change({}, { attention: shown("error") })).toEqual(["error"]);
    expect(change({ attention: shown("error") }, { attention: shown("error") })).toEqual([]);
    const attention: CodecPanelScene["attention"] = {
      ...shown("completion" as const),
      evidence_event_ids: ["check"],
    };
    const action = { category: "test", outcome: "ok", event_id: "check", observed_at: AT } as const;
    expect(change({}, { attention, recent_actions: [action] })).toEqual(["passed"]);
    expect(change({}, { attention, recent_actions: [{ ...action, category: "build" }] })).toEqual([
      "passed",
    ]);
    expect(change({}, { attention, recent_actions: [{ ...action, event_id: "old" }] })).toEqual([]);
    expect(change({}, { attention, recent_actions: [{ ...action, outcome: "error" }] })).toEqual(
      [],
    );
    expect(change({}, { attention, recent_actions: [action], lifecycle: shown("done") })).toEqual([
      "completed",
    ]);
    expect(change({ activity: shown("idle") }, { presence: shown("offline") })).toEqual([]);
    expect(
      change(
        {},
        {
          recent_actions: [
            { category: "test", outcome: "ok", event_id: "action-2", observed_at: AT },
          ],
        },
      ),
    ).toEqual([]);
  });

  test("a completed dependency never suggests a presence change", () => {
    const next = scene(
      [panel()],
      [
        {
          cue_id: "dependency-1",
          kind: "dependency-completed",
          from_instance_id: "agent-b",
          to_instance_id: "agent-a",
          occurred_at: AT,
          expires_at: "2099-01-01T00:00:00.000Z",
          provenance: "event",
        },
      ],
    );
    expect(deriveCodecEffects(scene(next.panels), next)).toEqual([
      {
        id: "transient:dependency-1",
        kind: "dependency-completed",
        targetInstanceId: "agent-a",
        priority: 2,
      },
    ]);
  });

  test("recovery wins over lower-priority activity changes on one panel", () => {
    const previous = panel({ activity: shown("idle"), telemetry: shown("degraded") });
    expect(deriveCodecEffects(scene([previous]), scene([panel()]))).toHaveLength(1);
    expect(deriveCodecEffects(scene([previous]), scene([panel()]))[0]?.kind).toBe("restored");
  });

  test("preview cues use deterministic ids and priorities", () => {
    expect(effectForPreview({ sequence: 4, kind: "online", targetInstanceId: "agent-a" })).toEqual({
      id: "preview:online:4",
      kind: "online",
      targetInstanceId: "agent-a",
      priority: 2,
    });
  });
});

describe("Codec effect budget", () => {
  test("applies changed viewport limits without interrupting effects already playing", () => {
    let maxConcurrent = 6;
    const budget = new CodecEffectBudget({ maxConcurrent: () => maxConcurrent });
    const cue = (sequence: number) =>
      effectForPreview({ sequence, kind: "resumed", targetInstanceId: `agent-${sequence}` });

    expect(budget.start(cue(1))).toBe(true);
    expect(budget.start(cue(2))).toBe(true);
    expect(budget.start(cue(3))).toBe(true);
    maxConcurrent = 2;
    expect(budget.start(cue(4))).toBe(false);
    expect(budget.activeCount).toBe(3);
    budget.finish(cue(1).id);
    budget.finish(cue(2).id);
    expect(budget.start(cue(5))).toBe(true);
    expect(budget.start(cue(6))).toBe(false);
    maxConcurrent = 6;
    expect(budget.start(cue(7))).toBe(true);
  });

  test("messages replace lower-priority work but reserve both endpoints until finished", () => {
    const budget = new CodecEffectBudget({ maxConcurrent: 2 });
    const status = effectForPreview({ sequence: 1, kind: "resumed", targetInstanceId: "agent-a" });
    const message = effectForPreview({
      sequence: 2,
      kind: "ping",
      sourceInstanceId: "agent-a",
      targetInstanceId: "agent-b",
    });
    const replaced: string[] = [];
    expect(budget.start(status)).toBe(true);
    expect(budget.start(message, (id) => replaced.push(id))).toBe(true);
    expect(replaced).toEqual([status.id]);
    expect(budget.activeCount).toBe(1);
    expect(budget.start({ ...status, id: "resume" })).toBe(false);
    expect(budget.start({ ...message, id: "other", targetInstanceId: "agent-c" })).toBe(false);
    expect(
      budget.start({
        ...message,
        id: "reply",
        sourceInstanceId: "agent-b",
        targetInstanceId: "agent-c",
      }),
    ).toBe(false);
    budget.finish(message.id);
    expect(budget.start({ ...status, id: "ready" })).toBe(true);
  });

  test("deduplicates ids, caps concurrency, and releases target slots", () => {
    const budget = new CodecEffectBudget({ maxConcurrent: 2, seenLimit: 4 });
    const one = effectForPreview({ sequence: 1, kind: "resumed", targetInstanceId: "agent-a" });
    const sameTarget = effectForPreview({
      sequence: 2,
      kind: "resumed",
      targetInstanceId: "agent-a",
    });
    const other = effectForPreview({ sequence: 3, kind: "resumed", targetInstanceId: "agent-b" });
    const overflow = effectForPreview({
      sequence: 4,
      kind: "online",
      targetInstanceId: "agent-c",
    });

    expect(budget.start(one)).toBe(true);
    expect(budget.start(one)).toBe(false);
    expect(budget.start(sameTarget)).toBe(false);
    expect(budget.start(other)).toBe(true);
    expect(budget.start(overflow)).toBe(false);
    expect(budget.activeCount).toBe(2);
    budget.finish(one.id);
    expect(
      budget.start(effectForPreview({ sequence: 5, kind: "resumed", targetInstanceId: "agent-a" })),
    ).toBe(true);
  });
});

test("a child's completion lights the verified parent, without marking both tasks done", () => {
  const parent = panel({ instance_id: "lead" });
  const child = panel({ parent_instance_id: { ...shown("lead"), provenance: "event" } });
  const done = { ...child, lifecycle: shown("done" as const) };
  expect(
    deriveCodecEffects(scene([parent, child]), scene([parent, done])).map((e) => [
      e.targetInstanceId,
      e.kind,
      e.label,
    ]),
  ).toEqual([
    ["agent-a", "completed", undefined],
    ["lead", "dependency-completed", "Delegated task done"],
  ]);
  expect(deriveCodecEffects(scene([child]), scene([done]))).toHaveLength(1);
  expect(deriveCodecEffects(scene([parent, done]), scene([parent, done]))).toEqual([]);
});

test("a missing reading needs a fresh observation to play the recovery effect", () => {
  const before = panel({
    telemetry: shown("degraded"),
    telemetry_reason: shown("context-observation-missing"),
  });
  const after = panel({ telemetry: shown("unknown") });
  expect(deriveCodecEffects(scene([before]), scene([after]))).toEqual([]);
  after.context_usage = {
    ...shown({ used_percent: 60, remaining_percent: 40 }),
    provenance: "event",
  };
  expect(deriveCodecEffects(scene([before]), scene([after]))).toEqual([]);
  after.context_usage.observed_at = "2026-08-30T20:00:02.000Z";
  expect(deriveCodecEffects(scene([before]), scene([after]))[0]).toMatchObject({
    kind: "restored",
    label: "Context restored",
  });
});

test("artifact creation and publication use unique event IDs even during a single heartbeat", () => {
  const file = (operation: "created" | "viewed" | "published", id: string) =>
    panel({
      artifact_cue: {
        ...shown({ kind: "image", operation }),
        provenance: "event",
        evidence_event_ids: [id],
      },
    });
  const created = file("created", "a");
  const first = deriveCodecEffects(scene([panel()]), scene([created]))[0];
  expect(first?.kind).toBe("artifact");
  expect(deriveCodecEffects(scene([created]), scene([created]))).toEqual([]);
  expect(deriveCodecEffects(scene([created]), scene([file("viewed", "b")]))).toEqual([]);
  const published = deriveCodecEffects(scene([created]), scene([file("published", "c")]))[0];
  expect(published?.id).not.toBe(first?.id);
  expect(published?.label).toBe("Artifact published");
});

test("back-to-back checks light up once each, never again for the same evidence", () => {
  const check = (id: string) =>
    panel({
      attention: { ...shown("completion" as const), evidence_event_ids: [id] },
      recent_actions: [{ category: "build", outcome: "ok", event_id: id, observed_at: AT }],
    });
  expect(deriveCodecEffects(scene([check("a")]), scene([check("a")]))).toEqual([]);
  expect(deriveCodecEffects(scene([check("a")]), scene([check("b")]))[0]?.kind).toBe("passed");
});

test("a live assignment follows the first fresh parent link, including a newly mounted child", () => {
  const lead = panel({ instance_id: "lead" });
  const link = { ...shown("lead"), provenance: "event" as const, evidence_event_ids: ["dispatch"] };
  const child = panel({ parent_instance_id: link });
  const before = { ...scene([lead]), generated_at: "2026-08-30T19:59:57.000Z" };
  const after = scene([lead, child]);
  const assignment: CodecEffectCue[] = [
    {
      id: "delegated:dispatch",
      kind: "delegated",
      sourceInstanceId: "lead",
      targetInstanceId: child.instance_id,
      priority: 2,
    },
  ];
  expect(deriveCodecEffects(before, after)).toEqual(assignment);
  expect(deriveCodecEffects({ ...before, panels: [lead, panel()] }, after)).toEqual(assignment);
  const known = { ...child, parent_instance_id: { ...link, evidence_event_ids: ["earlier"] } };
  expect(deriveCodecEffects({ ...before, panels: [lead, known] }, after)).toEqual([]);
  expect(deriveCodecEffects(after, after)).toEqual([]);
  expect(deriveCodecEffects({ ...before, freshness: shown("stale" as const) }, after)).toEqual([]);
  expect(deriveCodecEffects(before, scene([child]))).toEqual([]);
  for (const candidate of [
    panel({ parent_instance_id: shown("lead") }),
    panel({ parent_instance_id: { ...link, evidence_event_ids: [] } }),
    panel({ parent_instance_id: { ...link, observed_at: "2026-08-30T19:59:45.000Z" } }),
    panel({ parent_instance_id: { ...link, observed_at: "2026-08-30T20:00:02.000Z" } }),
    panel({ parent_instance_id: { ...link, value: child.instance_id } }),
    panel({ parent_instance_id: link, presence: shown("unknown") }),
    panel({ parent_instance_id: link, lifecycle: shown("done") }),
  ]) {
    expect(deriveCodecEffects(before, scene([lead, candidate]))).toEqual([]);
  }
});

test("a visible dependency returns from the child to its own parent", () => {
  const lead = panel({ instance_id: "lead" });
  const child = panel({ parent_instance_id: { ...shown("lead"), provenance: "event" } });
  const before = scene([lead, child]);
  const done = scene([lead, { ...child, lifecycle: shown("done" as const) }]);
  expect(
    deriveCodecEffects(before, done).find((c) => c.kind === "dependency-completed"),
  ).toMatchObject({
    sourceInstanceId: child.instance_id,
    targetInstanceId: lead.instance_id,
  });
  const transient = scene(
    [lead, child],
    [
      {
        cue_id: "return",
        kind: "dependency-completed",
        from_instance_id: child.instance_id,
        to_instance_id: lead.instance_id,
        occurred_at: AT,
        expires_at: "2099-01-01T00:00:00.000Z",
        provenance: "event",
      },
    ],
  );
  expect(deriveCodecEffects(before, transient)[0]).toMatchObject({
    kind: "dependency-completed",
    sourceInstanceId: child.instance_id,
    targetInstanceId: lead.instance_id,
  });
});
