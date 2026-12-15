import { describe, expect, test } from "bun:test";
import type { CodecScene } from "../contracts";
import type { CodecEffectEndpoint } from "./contracts";
import { effectForPreview } from "./derive";
import {
  createCodecEffectRuntime,
  measurePingFlightFrame,
  measurePingGeometry,
  pingProgress,
} from "./runtime";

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

  test("glides along the guide with no launch delay, ending at the intended card", () => {
    expect(measurePingFlightFrame(route, -1)).toEqual(route.start);
    expect(measurePingFlightFrame(route, 0.2).x).toBeGreaterThan(route.start.x);
    const middle = measurePingFlightFrame(route, 0.5);
    expect(middle.x).toBeCloseTo((route.start.x + route.end.x) / 2);
    expect(middle.y).toBeLessThan(route.start.y);
    expect(measurePingFlightFrame(route, 1.5)).toEqual(route.end);
  });

  test("vertical, diagonal, overlapping and distant cards have finite, bounded routes", () => {
    const below = measurePingGeometry(source, { ...source, top: 298 });
    expect(below.control.x).toBeLessThan(below.start.x);
    expect(below.start.y).toBeLessThan(below.end.y);
    const diagonal = measurePingGeometry(source, { ...source, left: 670, top: 440 });
    expect(diagonal.start.x).toBeLessThan(diagonal.end.x);
    expect(diagonal.start.y).toBeLessThan(diagonal.end.y);
    const overlap = measurePingGeometry(source, source);
    expect(measurePingFlightFrame(overlap, 0.5)).toEqual({ x: 260, y: 160 });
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
    classes: { route: "", guide: "", sender: "", receiver: "", envelope: "" },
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
