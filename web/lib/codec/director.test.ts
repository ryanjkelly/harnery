import { expect, test } from "bun:test";
import { buildCodecDebugScene } from "./debug-scene";
import { DIRECTOR_INTERVAL_MS, Director } from "./director";
import type { CodecEffectCue } from "./effects/contracts";

const everyone = () => true;
const scene = () =>
  buildCodecDebugScene({
    agents: ["Amber", "Blue"].map((name) => ({ name, id: name, packId: name, packVersion: "1" })),
    states: {},
    ambience: "busy",
    showRelationships: true,
    showRemoteAgents: false,
  });

function cue(kind: CodecEffectCue["kind"], sourceInstanceId?: string): CodecEffectCue {
  return { id: kind, kind, priority: 2, sourceInstanceId, targetInstanceId: "Blue" };
}

test("a real dependency return gives credit to the child and outranks its solo shot", () => {
  const next = scene();
  const child = next.panels[0]!;
  child.lifecycle.value = "done";
  const completed = { ...cue("completed"), targetInstanceId: child.instance_id };
  const result = new Director().select(
    [completed, cue("dependency-completed", "Amber")],
    next,
    everyone,
    0,
  );
  expect(result).toMatchObject({
    kind: "dependency-completed",
    source: { name: "Amber" },
    target: { name: "Blue" },
  });
  expect(new Director().select([completed], next, everyone, 0)?.title).toBe("Task complete");
  child.lifecycle.value = "active";
  expect(
    new Director().select(
      [completed, cue("dependency-completed", "Amber"), cue("passed")],
      next,
      everyone,
      0,
    ),
  ).toBeUndefined();
});

test("cutaways need two distinct, visible, live participants for a handoff or message", () => {
  const next = scene();
  for (const kind of ["ping", "delegated"] as const) {
    const route = cue(kind, "Amber");
    const select = (event: CodecEffectCue) => new Director().select([event], next, everyone, 0);
    expect(select(route)).toMatchObject({ source: { name: "Amber" }, target: { name: "Blue" } });
    expect(select(cue(kind))).toBeUndefined();
    expect(select(cue(kind, "Blue"))).toBeUndefined();
    expect(
      new Director().select([route], next, (p) => p.instance_id === "Amber", 0),
    ).toBeUndefined();
    expect(
      new Director().select([route], next, (p) => p.instance_id === "Blue", 0),
    ).toBeUndefined();
    next.panels[0]!.presence.value = "unknown";
    expect(select(route)).toBeUndefined();
    next.panels[0]!.presence.value = "online";
  }
  next.freshness.value = "reconnecting";
  expect(new Director().select([cue("input")], next, everyone, 0)).toBeUndefined();
});

test("prioritize interventions, allow a quiet interval and never unspool dropped events", () => {
  const director = new Director();
  const next = scene();
  const burst = [cue("ping", "Amber"), cue("blocked"), cue("input")];
  expect(director.select(burst, next, everyone, 0)?.kind).toBe("input");
  const dropped = cue("error");
  expect(director.select([dropped], next, everyone, DIRECTOR_INTERVAL_MS - 1)).toBeUndefined();
  expect(
    director.select([...burst, dropped], next, everyone, DIRECTOR_INTERVAL_MS),
  ).toBeUndefined();
  expect(
    director.select([{ ...dropped, id: "new" }], next, everyone, DIRECTOR_INTERVAL_MS)?.kind,
  ).toBe("error");
});

test("explicit lab previews work back-to-back and never change lifecycle", () => {
  const director = new Director();
  const next = scene();
  for (const kind of ["ping", "completed", "delegated", "dependency-completed"] as const) {
    const preview = { ...cue(kind, "Amber"), id: `preview:${kind}:1` };
    expect(director.select([preview], next, everyone, 0)?.kind).toBe(kind);
  }
  expect(next.panels.map((p) => p.lifecycle.value)).toEqual(["active", "active"]);
});
