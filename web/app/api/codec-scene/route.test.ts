import { expect, test } from "bun:test";

import type { CodecScene } from "@/lib/codec/contracts";
import { createCodecReplayPhases } from "@/lib/codec/replay-scene";
import { type CodecSceneService, createCodecSceneService } from "@/lib/codec/scene-service";

import { GET } from "./route";

test("a conditional scene read confirms unchanged content, visible changes and failed builds", async () => {
  const shared = globalThis as typeof globalThis & {
    __harneryCodecSceneServiceV1?: CodecSceneService;
  };
  const previous = shared.__harneryCodecSceneServiceV1;
  let scene: CodecScene | undefined = createCodecReplayPhases()[0]!.scene;
  const service = createCodecSceneService({
    eventPaths: () => [],
    maxAgeMs: 0,
    build: async () => {
      if (!scene) throw new Error("unavailable");
      return scene;
    },
  });
  shared.__harneryCodecSceneServiceV1 = service;
  const get = (tag?: string) =>
    GET(
      new Request("http://localhost/api/codec-scene", {
        headers: tag ? { "If-None-Match": tag } : {},
      }),
    );
  try {
    const initial = await get();
    expect(initial.status).toBe(200);
    expect(initial.headers.get("cache-control")).toBe("private, no-store");
    const etag = initial.headers.get("etag")!;
    expect(etag).toMatch(/^W\/"[\w-]+"$/);
    expect(await initial.json()).toEqual(JSON.parse(JSON.stringify(scene)));

    const later = "2026-12-12T10:04:00.000Z";
    scene = {
      ...scene,
      generated_at: later,
      freshness: { ...scene.freshness, observed_at: later },
      team_ambience: { ...scene.team_ambience, observed_at: later },
    };
    const quiet = await get(etag);
    expect(quiet.status).toBe(304);
    expect(await quiet.text()).toBe("");
    expect(quiet.headers.get("etag")).toBe(etag);

    scene = { ...scene, freshness: { ...scene.freshness, value: "stale" } };
    const changed = await get(etag);
    expect(changed.status).toBe(200);
    expect(changed.headers.get("etag")).not.toBe(etag);

    scene = undefined;
    expect((await get(etag)).status).toBe(503);
  } finally {
    service.close();
    if (previous === undefined) delete shared.__harneryCodecSceneServiceV1;
    else shared.__harneryCodecSceneServiceV1 = previous;
  }
});
