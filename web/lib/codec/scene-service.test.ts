import { afterEach, describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { CodecScene } from "./contracts";
import { codecSourceFingerprint, createCodecSceneService } from "./scene-service";

function scene(label: string): CodecScene {
  return {
    generated_at: label,
    freshness: { value: "live" },
    panels: [{ instance_id: label }],
  } as unknown as CodecScene;
}

const services: CodecSceneService[] = [];
const tempRoots: string[] = [];
type CodecSceneService = ReturnType<typeof createCodecSceneService>;

afterEach(() => {
  for (const service of services.splice(0)) service.close();
  for (const root of tempRoots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("Codec scene service", () => {
  test("the first reconnect checks changes made while watchers were stopped", async () => {
    let token = "before";
    const service = createCodecSceneService({
      eventPaths: () => [],
      fingerprint: () => token,
      build: async () => scene(token),
    });
    services.push(service);
    const connect = () =>
      service.connect(
        () => {},
        () => {},
      );
    const first = await connect();
    expect(first.snapshot).toEqual(scene("before"));
    first.close();
    token = "after";
    const second = await connect();
    expect(second.snapshot).toEqual(scene("after"));
  });

  test("poll-only readers check metadata without rebuilding a quiet scene", async () => {
    let builds = 0;
    let token = "initial";
    const service = createCodecSceneService({
      eventPaths: () => [],
      refreshMs: 0,
      fingerprint: () => token,
      build: async () => scene(String(++builds)),
    });
    services.push(service);
    const first = await service.getScene();
    expect(await service.getScene()).toBe(first);
    expect(builds).toBe(1);
    token = "updated";
    expect(await service.getScene()).toEqual(scene("2"));
    expect(builds).toBe(2);
  });

  test("a read joins a refresh in progress and a reconnect retries after a failed build", async () => {
    let failed = false;
    const service = createCodecSceneService({
      eventPaths: () => [],
      build: async () => {
        if (failed) throw new Error("snapshot unavailable");
        return scene("stable");
      },
    });
    services.push(service);
    const recovered: CodecScene[] = [];
    await service.connect(
      (next) => recovered.push(next),
      () => {},
    );
    failed = true;
    const concurrent = await Promise.allSettled([service.refresh(), service.getScene()]);
    expect(concurrent.map((result) => result.status)).toEqual(["rejected", "rejected"]);
    await expect(
      service.connect(
        () => {},
        () => {},
      ),
    ).rejects.toThrow("snapshot unavailable");
    failed = false;
    expect(await service.getScene()).toEqual(scene("stable"));
    expect(recovered).toEqual([scene("stable")]);
  });

  test("changes the source fingerprint when a direct child is appended", () => {
    const root = mkdtempSync(join(tmpdir(), "harnery-codec-fingerprint-"));
    tempRoots.push(root);
    const source = join(root, "live.ndjson");
    writeFileSync(source, "one\n");

    const before = codecSourceFingerprint([root]);
    appendFileSync(source, "two\n");

    expect(codecSourceFingerprint([root])).not.toBe(before);
  });

  test("coalesces concurrent scene reads into one build", async () => {
    let finishBuild: ((value: CodecScene) => void) | undefined;
    let builds = 0;
    const service = createCodecSceneService({
      eventPaths: () => [],
      build: () => {
        builds += 1;
        return new Promise((resolve) => {
          finishBuild = resolve;
        });
      },
    });
    services.push(service);

    const first = service.getScene();
    const second = service.getScene();
    expect(builds).toBe(1);
    finishBuild?.(scene("one"));

    expect(await first).toEqual(scene("one"));
    expect(await second).toEqual(scene("one"));
    expect(builds).toBe(1);
  });

  test("multicasts one refreshed scene to every connected tab", async () => {
    let builds = 0;
    const service = createCodecSceneService({
      eventPaths: () => [],
      build: async () => scene(`scene-${++builds}`),
    });
    services.push(service);
    const firstScenes: CodecScene[] = [];
    const secondScenes: CodecScene[] = [];

    const first = await service.connect(
      (next) => firstScenes.push(next),
      () => {},
    );
    const second = await service.connect(
      (next) => secondScenes.push(next),
      () => {},
    );
    expect(first.snapshot.generated_at).toBe("scene-1");
    expect(second.snapshot.generated_at).toBe("scene-1");
    expect(builds).toBe(1);

    await service.refresh();
    expect(builds).toBe(2);
    expect(firstScenes.map((value) => value.generated_at)).toEqual(["scene-2"]);
    expect(secondScenes.map((value) => value.generated_at)).toEqual(["scene-2"]);

    first.close();
    second.close();
  });

  test("keeps invalidation received while an asynchronous build is pending", async () => {
    let builds = 0;
    let finishBuild!: (value: CodecScene) => void;
    let changed!: () => void;
    const watcher = Object.assign(new EventEmitter(), { close() {} });
    const service = createCodecSceneService({
      eventPaths: () => [import.meta.path],
      fingerprint: () => "unchanged",
      refreshMs: 60_000,
      watch: ((_path: unknown, listener: (eventType: string, filename: string | null) => void) => {
        changed = () => listener("change", "events.ndjson");
        return watcher;
      }) as unknown as typeof import("node:fs").watch,
      build: () => {
        builds += 1;
        return builds === 2
          ? new Promise((resolve) => {
              finishBuild = resolve;
            })
          : Promise.resolve(scene(`scene-${builds}`));
      },
    });
    services.push(service);
    const updates: CodecScene[] = [];
    const connection = await service.connect(
      (next) => updates.push(next),
      () => {},
    );

    const pending = service.refresh();
    changed();
    finishBuild(scene("scene-2"));
    await pending;

    expect((await service.getScene()).generated_at).toBe("scene-3");
    expect(builds).toBe(3);
    expect(updates.map((value) => value.generated_at)).toEqual(["scene-2", "scene-3"]);
    connection.close();
  });

  test("a throwing scene subscriber does not fail the build or starve other tabs", async () => {
    let builds = 0;
    let stale = 0;
    const service = createCodecSceneService({
      eventPaths: () => [],
      build: async () => scene(`scene-${++builds}`),
    });
    services.push(service);
    await service.connect(
      () => {
        throw new Error("disconnected subscriber");
      },
      () => {
        stale += 1;
      },
    );
    const updates: CodecScene[] = [];
    await service.connect(
      (next) => updates.push(next),
      () => {
        stale += 1;
      },
    );

    expect((await service.refresh()).generated_at).toBe("scene-2");
    expect(updates.map((value) => value.generated_at)).toEqual(["scene-2"]);
    expect(stale).toBe(0);
  });

  test("a throwing stale subscriber does not hide the build error from other tabs", async () => {
    const failure = new Error("scene source unavailable");
    let fail = false;
    const service = createCodecSceneService({
      eventPaths: () => [],
      build: async () => {
        if (fail) throw failure;
        return scene("initial");
      },
    });
    services.push(service);
    await service.connect(
      () => {},
      () => {
        throw new Error("disconnected subscriber");
      },
    );
    let stale = 0;
    await service.connect(
      () => {},
      () => {
        stale += 1;
      },
    );

    fail = true;
    await expect(service.refresh()).rejects.toBe(failure);
    expect(stale).toBe(1);
    fail = false;
    expect((await service.refresh()).generated_at).toBe("initial");
  });

  test("does not repeat a request refresh when a queued watcher timer fires", async () => {
    let builds = 0;
    let changed: (() => void) | undefined;
    const watcher = Object.assign(new EventEmitter(), { close() {} });
    const service = createCodecSceneService({
      eventPaths: () => [import.meta.path],
      refreshMs: 50,
      watch: ((_path: unknown, listener: (eventType: string, filename: string | null) => void) => {
        changed = () => listener("change", "events.ndjson");
        return watcher;
      }) as unknown as typeof import("node:fs").watch,
      build: async () => scene(`scene-${++builds}`),
    });
    services.push(service);

    const connection = await service.connect(
      () => {},
      () => {},
    );
    changed?.();
    await Bun.sleep(10);
    await service.refresh();
    await Bun.sleep(45);

    expect(builds).toBe(2);
    connection.close();
  });

  test("keeps one scene while a subscriber is connected and sources are unchanged", async () => {
    let builds = 0;
    const watcher = Object.assign(new EventEmitter(), { close() {} });
    const service = createCodecSceneService({
      eventPaths: () => [import.meta.path],
      fingerprint: () => "unchanged",
      refreshMs: 20,
      watch: (() => watcher) as unknown as typeof import("node:fs").watch,
      build: async () => scene(`scene-${++builds}`),
    });
    services.push(service);

    const connection = await service.connect(
      () => {},
      () => {},
    );
    await Bun.sleep(55);
    expect((await service.getScene()).generated_at).toBe("scene-1");
    expect(builds).toBe(1);
    connection.close();
  });

  test("reprojects time-based card state with connected subscribers and unchanged files", async () => {
    let builds = 0;
    const service = createCodecSceneService({
      eventPaths: () => [],
      fingerprint: () => "unchanged",
      refreshMs: 10,
      maxAgeMs: 25,
      build: async () => scene(`scene-${++builds}`),
    });
    services.push(service);
    const updates: CodecScene[] = [];
    const connection = await service.connect(
      (next) => updates.push(next),
      () => {},
    );

    await Bun.sleep(70);

    expect(builds).toBeGreaterThan(1);
    expect(updates.length).toBeGreaterThan(0);
    connection.close();
  });

  test("polls source metadata and rebuilds after a missed watcher event", async () => {
    let builds = 0;
    let sourceSignature = "one";
    const watcher = Object.assign(new EventEmitter(), { close() {} });
    const service = createCodecSceneService({
      eventPaths: () => [import.meta.path],
      fingerprint: () => sourceSignature,
      refreshMs: 20,
      watch: (() => watcher) as unknown as typeof import("node:fs").watch,
      build: async () => scene(`scene-${++builds}`),
    });
    services.push(service);

    const updates: CodecScene[] = [];
    const connection = await service.connect(
      (next) => updates.push(next),
      () => {},
    );
    sourceSignature = "two";
    await Bun.sleep(55);

    expect(builds).toBe(2);
    expect(updates.map((value) => value.generated_at)).toEqual(["scene-2"]);
    connection.close();
  });
});
