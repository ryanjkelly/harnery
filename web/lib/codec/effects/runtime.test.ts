import { describe, expect, test } from "bun:test";
import type { CodecScene } from "../contracts";
import { CODEC_EFFECT_LABELS, type CodecEffectEndpoint, type CodecEffectKind } from "./contracts";
import { effectForPreview } from "./derive";
import { ARRIVAL_MS, GATHER_MS, messagePosition } from "./message-art";
import { createCodecEffectRuntime, measurePingGeometry, pingProgress } from "./runtime";

describe("message route", () => {
  const source = { left: 100, top: 40, width: 320, height: 240 };
  const target = { left: 440, top: 40, width: 440, height: 240 };
  const route = measurePingGeometry(source, target);

  test("connects facing sides, including unequal cards and a reverse trip", () => {
    expect(route.start.x).toBeGreaterThan(source.left + source.width / 2);
    expect(route.start.x).toBeLessThan(source.left + source.width);
    expect(route.end.x).toBeGreaterThan(target.left);
    expect(route.end.x).toBeLessThan(target.left + target.width / 2);
    expect(measurePingGeometry(target, source)).toMatchObject({
      start: route.end,
      end: route.start,
      control: route.control,
    });
  });

  test("arcs above the portraits and lands on the intended card", () => {
    expect(messagePosition(route, -1)).toMatchObject(route.start);
    expect(messagePosition(route, 0.2).x).toBeGreaterThan(route.start.x);
    const middle = messagePosition(route, 0.5);
    expect(middle.x).toBeGreaterThan(route.start.x);
    expect(middle.x).toBeLessThan(route.end.x);
    expect(middle.y).toBeLessThan(route.start.y);
    expect(messagePosition(route, 1.5)).toMatchObject(route.end);
  });

  test("a two-row portrait flight has space for a visible arc and a complete arrival", () => {
    const portrait = { left: 389, top: 147, width: 218, height: 542 };
    const diagonal = measurePingGeometry(portrait, { ...portrait, left: 1029, top: 731 });
    const mid = messagePosition(diagonal, 0.5);
    expect(mid.y).toBeLessThan((diagonal.start.y + diagonal.end.y) / 2 - 120);
    expect(Math.hypot(mid.nx, mid.ny)).toBeCloseTo(1);
    expect(GATHER_MS + diagonal.duration + ARRIVAL_MS).toBeLessThan(3200);
    const vertical = measurePingGeometry(portrait, { ...portrait, top: 731 });
    expect(messagePosition(vertical, 0.5).x).toBeGreaterThan(portrait.left + portrait.width);
  });

  test("vertical, diagonal, overlapping and distant cards have finite, bounded routes", () => {
    const below = measurePingGeometry(source, { ...source, top: 298 });
    expect(below.control.x).toBeGreaterThan(below.start.x);
    expect(below.start.y).toBeLessThan(below.end.y);
    const diagonal = measurePingGeometry(source, { ...source, left: 670, top: 440 });
    expect(diagonal.start.x).toBeLessThan(diagonal.end.x);
    expect(diagonal.start.y).toBeLessThan(diagonal.end.y);
    const overlap = measurePingGeometry(source, source);
    expect(messagePosition(overlap, 0.5).x).toBeCloseTo(overlap.start.x);
    expect(messagePosition(overlap, 0.5).y).toBeCloseTo(overlap.start.y);
    const far = measurePingGeometry(source, { ...source, left: 3900 });
    expect(far.duration).toBeGreaterThan(route.duration);
    expect(far.duration).toBeLessThanOrEqual(1_250);
  });
});

function staticHarness(hidden = false) {
  const announcements: string[] = [];
  const endpoints = new Map<string, CodecEffectEndpoint>();
  const scene = {
    panels: [
      { instance_id: "a", identity: { display_name: "Aster" } },
      { instance_id: "b", identity: { display_name: "Birch" } },
    ],
  } as CodecScene;
  const runtime = createCodecEffectRuntime({
    layer: {
      ownerDocument: { visibilityState: hidden ? "hidden" : "visible", defaultView: {} },
    } as HTMLElement,
    anchorRoot: {} as HTMLElement,
    routeClass: "",
    reducedMotion: () => true,
    maxConcurrent: () => 2,
    onEndpointChange: (id, endpoint) => {
      if (endpoint) endpoints.set(id, endpoint);
      else endpoints.delete(id);
    },
    onAnnouncement: (text) => announcements.push(text),
  });
  const message = effectForPreview({
    kind: "ping",
    sequence: 1,
    sourceInstanceId: "a",
    targetInstanceId: "b",
  });
  return { runtime, scene, endpoints, announcements, message };
}

test("reduced motion needs no layout or graphics and never claims receipt", () => {
  const { runtime, scene, endpoints, announcements, message } = staticHarness();
  try {
    expect(runtime.play(message, scene)).toBe(true);
    expect(endpoints.get("a")).toMatchObject({
      label: "Sent to",
      peerName: "Birch",
      phase: "sent",
    });
    expect(endpoints.get("b")).toMatchObject({
      label: "Message from",
      peerName: "Aster",
      phase: "impact",
    });
    expect(announcements).toEqual(["Aster sent a message to Birch."]);
    expect(runtime.play(message, scene)).toBe(false);
  } finally {
    runtime.cancelAll();
  }
  expect(endpoints.size).toBe(0);
});

test("a message replaces a status cue without leaving an old timer or label", () => {
  const { runtime, scene, endpoints, announcements, message } = staticHarness();
  try {
    runtime.play(
      effectForPreview({ kind: "unblocked", sequence: 1, targetInstanceId: "b" }),
      scene,
    );
    expect(endpoints.get("b")?.label).toBe("Unblocked");
    expect(announcements).toEqual(["Birch. Unblocked."]);
    expect(runtime.play(message, scene)).toBe(true);
    expect(endpoints.get("b")?.label).toBe("Message from");
  } finally {
    runtime.cancelAll();
  }
  expect(endpoints.size).toBe(0);
});

test("hidden documents and self-directed messages create no effects", () => {
  for (const hidden of [true, false]) {
    const { runtime, scene, endpoints, announcements, message } = staticHarness(hidden);
    expect(runtime.play(hidden ? message : { ...message, targetInstanceId: "a" }, scene)).toBe(
      false,
    );
    expect(endpoints.size).toBe(0);
    expect(announcements).toEqual([]);
  }
});

test("slow frames still reach the target before the message labels expire", () => {
  let progress = 0;
  for (const elapsed of [400, 800, 1200, 1600]) {
    const next = pingProgress(progress, elapsed, 1250);
    expect(next).toBeGreaterThanOrEqual(progress);
    expect(next - progress).toBeLessThan(0.34);
    progress = next;
  }
  expect(progress).toBe(1);
  expect(pingProgress(0, -10, 800)).toBe(0);
  expect(pingProgress(0, 3000, 800)).toBeLessThan(0.5);
});

test("each status keeps a single named endpoint and announcement without motion", () => {
  const { runtime, scene, announcements, endpoints } = staticHarness();
  for (const kind of Object.keys(CODEC_EFFECT_LABELS) as CodecEffectKind[]) {
    if (kind === "ping") continue;
    const cue = effectForPreview({ kind, sequence: 1, targetInstanceId: "a" });
    expect(runtime.play(cue, scene)).toBe(true);
    expect(endpoints.get("a")).toEqual({
      kind,
      label: CODEC_EFFECT_LABELS[kind],
      role: "target",
      phase: "impact",
    });
    expect(announcements.at(-1)).toBe(`Aster. ${CODEC_EFFECT_LABELS[kind]}.`);
    runtime.cancelAll();
    expect(endpoints.size).toBe(0);
    expect(runtime.play(cue, scene)).toBe(false);
  }
});
