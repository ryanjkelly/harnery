import { describe, expect, test } from "bun:test";
import type { BroadcastAgent, BroadcastFrame } from "../../../src/core/presence/broadcast";
import { selectRoster } from "../../components/codec/CodecRoster";
import { broadcastScene } from "./broadcast-scene";
import { Director } from "./director";
import { deriveCodecEffects } from "./effects/derive";
import { imaginedMonologue } from "./semantic-contract";
import { theaterCaptions } from "./theater";
import { deriveTheaterEvents } from "./theater-events";
import { wallGroups } from "./wall-groups";

const now = Date.parse("2026-12-01T01:00:00.000Z");
const lead: BroadcastAgent = {
  id: "a".repeat(24),
  name: "Anna",
  activity: "working",
  lifecycle: "active",
  at: now - 1000,
  actions: [],
  title: "Prepare the report",
  context: 88,
  harness: "cursor",
  model: "model-high-fast",
};
const child: BroadcastAgent = {
  ...lead,
  id: "b".repeat(24),
  name: "Bob",
  parent: lead.id,
  parentAt: now,
  at: now,
  title: "Verify the figures",
  actions: [{ id: "c".repeat(24), category: "test", outcome: "started", at: now }],
};
const packs = [
  { pack_id: "m02-b", pack_version: "5" },
  { pack_id: "f01-a", pack_version: "5" },
  { pack_id: "m28-ab", pack_version: "5" },
];
const frame: BroadcastFrame = { v: 1, at: now, machine: "studio", agents: [lead, child], cues: [] };
const scene = (time: number, overrides: Partial<BroadcastFrame> = {}) =>
  broadcastScene({ now: time, frames: [{ ...frame, ...overrides }] }, packs);

describe("standalone broadcast scene", () => {
  test("shares the available imagined lines across machines without repeating one", () => {
    const frames = ["one", "two", "three", "four"].map((machine) => ({ ...frame, machine }));
    const panels = broadcastScene({ now, frames }, packs).panels;
    const lines = panels.map(imaginedMonologue).filter(Boolean);
    expect(lines).toHaveLength(3);
    expect(new Set(lines).size).toBe(lines.length);
    expect(theaterCaptions(panels.at(-1)!)).toEqual({
      primary: child.title,
      detail: "Running tests",
    });
  });

  test("renders canonical portraits, approved assignments, and bounded action captions", () => {
    const [anna, bob] = scene(now).panels;
    expect(anna!.character).toMatchObject({ pack_id: "f01-a", neutral_motion: true });
    expect(bob!.character.pack_id).toBe("m02-b");
    expect(anna!.runtime?.value).toMatchObject({
      harness: "cursor",
      effort: "high",
      speed: "fast",
    });
    expect(anna!.context_band.value).toBe("low");
    expect(theaterCaptions(bob!)).toEqual({ primary: child.title, detail: "Running tests" });
    const current = scene(now, { agents: [{ ...child, activity: "idle" }] }).panels[0]!;
    expect(imaginedMonologue(bob!)).toBeTruthy();
    expect(imaginedMonologue(current)).toBeUndefined();
    expect(imaginedMonologue(scene(now + 46_000, { at: now + 46_000 }).panels[1]!)).toBeUndefined();
    expect(current.character).toEqual(bob!.character);
    expect(current.parent_instance_id).toBeUndefined();
    expect(current.expression.value).toBe("neutral");
    expect(theaterCaptions(current)).toEqual({ primary: child.title });
  });

  test("says when an agent shared no caption instead of passing off its action as the task", () => {
    const untitled = { ...child, title: undefined };
    const [working, idle] = ["working", "idle"].map(
      (activity) =>
        scene(now, { agents: [{ ...untitled, activity } as BroadcastAgent] }).panels[0]!,
    );
    expect(theaterCaptions(working!)).toEqual({
      primary: "No task description",
      detail: "Running tests",
    });
    expect(theaterCaptions(idle!)).toEqual({ primary: "No task description" });
    expect(working!.identity.task).toBeUndefined();
  });

  test("shows a helper without a caption under its nearest captioned lead", () => {
    const helper: BroadcastAgent = { ...child, title: undefined };
    const middle: BroadcastAgent = { ...helper, id: "f".repeat(24), name: "Carmen", actions: [] };
    const last = (...agents: BroadcastAgent[]) => scene(now, { agents }).panels.at(-1)!;
    const primary = (...agents: BroadcastAgent[]) => theaterCaptions(last(...agents)).primary;
    const borrowed = "Helping Anna: Prepare the report";

    expect(theaterCaptions(last(lead, helper))).toEqual({
      primary: borrowed,
      detail: "Running tests",
    });
    expect(last(lead, helper).identity.task).toBeUndefined();
    expect(primary(lead, child)).toBe(child.title);
    expect(last(lead, child).broadcastInheritedTask).toBeUndefined();

    const grandchild = { ...helper, parent: middle.id };
    expect(primary(lead, middle, grandchild)).toBe(borrowed);
    expect(primary(lead, { ...middle, title: "Draft the charts" }, grandchild)).toBe(
      "Helping Carmen: Draft the charts",
    );

    const none = "No task description";
    expect(primary({ ...middle, parent: helper.id }, grandchild)).toBe(none);
    expect(primary({ ...helper, parent: helper.id })).toBe(none);
    expect(primary(helper)).toBe(none);
    expect(primary({ ...lead, title: undefined }, helper)).toBe(none);
  });

  test("finds a borrowed caption through search without matching across machines", () => {
    const helper: BroadcastAgent = { ...child, title: undefined };
    const laptop = { ...lead, name: "Carmen", title: "Sort the photos" };
    const { panels } = broadcastScene(
      {
        now,
        frames: [
          { ...frame, agents: [lead, helper] },
          { ...frame, machine: "laptop", agents: [laptop, helper] },
          { ...frame, machine: "tablet", agents: [helper] },
        ],
      },
      packs,
    );
    expect(
      panels
        .filter((p) => p.identity.display_name === "Bob")
        .map((p) => theaterCaptions(p).primary),
    ).toEqual([
      "Helping Anna: Prepare the report",
      "Helping Carmen: Sort the photos",
      "No task description",
    ]);
    expect(selectRoster(panels, "All", "helping photos").visible.map((p) => p.machine)).toEqual([
      "laptop",
    ]);
  });

  test("keeps each machine’s parent and child together even when publishers reuse IDs", () => {
    const merged = broadcastScene(
      {
        now,
        frames: [frame, { ...frame, machine: "laptop", agents: [child, lead] }],
      },
      packs,
    );
    expect(new Set(merged.panels.map((p) => p.instance_id)).size).toBe(4);
    const seats = wallGroups(merged.panels, merged.relationships);
    expect(
      seats.map(({ panel, parentSeat }) => [
        panel.machine,
        panel.identity.display_name,
        parentSeat,
      ]),
    ).toEqual([
      ["studio", "Anna", undefined],
      ["studio", "Bob", 1],
      ["laptop", "Anna", undefined],
      ["laptop", "Bob", 3],
    ]);
  });

  test("plays a proven assignment and child return exactly once", () => {
    const prior = scene(now - 1000, { agents: [lead], at: now - 1000 });
    const live = scene(now);
    const director = new Director();
    const cues = deriveCodecEffects(prior, live);
    expect(director.select(cues, live, () => true, now)).toMatchObject({
      kind: "delegated",
      source: { name: "Anna" },
      target: { name: "Bob", task: child.title },
    });
    expect(deriveCodecEffects(live, scene(now + 1000, { at: now + 1000 }))).toEqual([]);
    const finish = now + 14000;
    const done = scene(finish, {
      at: finish,
      agents: [lead, { ...child, activity: "idle", lifecycle: "done", at: finish }],
    });
    expect(director.select(deriveCodecEffects(live, done), done, () => true, finish)).toMatchObject(
      {
        kind: "dependency-completed",
        source: { name: "Bob" },
        target: { name: "Anna" },
      },
    );
    expect(deriveTheaterEvents(live, done)).toMatchObject([{ kind: "completed", name: "Bob" }]);
    for (const parentAt of [undefined, now - 40000]) {
      expect(
        deriveCodecEffects(prior, scene(now, { agents: [lead, { ...child, parentAt }] })),
      ).toEqual([]);
    }
  });

  test("suppresses expired and replayed messages and messages without both endpoints", () => {
    const ping = {
      id: "d".repeat(24),
      kind: "message" as const,
      from: lead.id,
      to: child.id,
      at: now,
    };
    const before = scene(now);
    const live = scene(now + 1000, { cues: [ping] });
    expect(deriveCodecEffects(before, live)).toMatchObject([{ kind: "ping" }]);
    expect(
      deriveCodecEffects(before, live, { seenTransientIds: new Set([live.transients[0]!.cue_id]) }),
    ).toEqual([]);
    expect(scene(now + 15000, { cues: [ping] }).transients).toEqual([]);
    expect(scene(now, { agents: [lead], cues: [ping] }).transients).toEqual([]);
  });

  test("preserves successful check evidence and never infers completion from a stale machine", () => {
    const pass = scene(now + 500, {
      at: now + 500,
      agents: [
        lead,
        {
          ...child,
          actions: [{ ...child.actions[0]!, id: "e".repeat(24), outcome: "ok", at: now + 500 }],
        },
      ],
    });
    expect(deriveCodecEffects(scene(now), pass)).toMatchObject([{ kind: "passed" }]);
    expect(theaterCaptions(pass.panels[1]!)).toMatchObject({ detail: "Recent · Running tests" });
    const quiet = scene(now + 30000);
    expect(quiet.panels[0]!.expression.value).toBe("dormant");
    expect(quiet.panels[0]!.presence.value).toBe("unknown");
    expect(deriveCodecEffects(pass, quiet)).toEqual([]);
    const expired = scene(now + 45000);
    expect(expired.panels).toEqual([]);
    expect(deriveTheaterEvents(pass, expired)).toEqual([]);
  });
});
