import { expect, test } from "bun:test";
import { AppRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime";
import { renderToStaticMarkup } from "react-dom/server";
import { CODEC_SCHEMA_VERSION, type CodecScene } from "@/lib/codec/contracts";
import { createCodecReplayPhases } from "@/lib/codec/replay-scene";
import { CodecView, createCodecSnapshotLoader } from "./CodecView";

function scene(generatedAt: string): CodecScene {
  return {
    ...createCodecReplayPhases()[0]!.scene,
    generated_at: generatedAt,
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

function requestQueue() {
  const requests: Array<{
    url: string;
    options: { cache: "no-store"; signal: AbortSignal };
    response: ReturnType<typeof deferred<Pick<Response, "ok" | "json">>>;
  }> = [];
  return {
    requests,
    fetchSnapshot: (url: string, options: { cache: "no-store"; signal: AbortSignal }) => {
      const response = deferred<Pick<Response, "ok" | "json">>();
      requests.push({ url, options, response });
      return response.promise;
    },
  };
}

test("snapshot polls keep a quiet feed live and retry from the last applied tag", async () => {
  const tags: Array<string | undefined> = [];
  const initial = scene("2026-10-26T18:00:02.000Z");
  const responses = [
    Response.json(initial, { headers: { ETag: 'W/"one"' } }),
    Response.json({ schema_version: CODEC_SCHEMA_VERSION }, { headers: { ETag: 'W/"bad"' } }),
    new Response(null, { status: 304 }),
    Response.json(initial),
  ];
  const events: string[] = [];
  const loader = createCodecSnapshotLoader(
    () => events.push("scene"),
    () => events.push("failed"),
    async (_, options) => {
      tags.push(options.headers?.["If-None-Match"]);
      return responses.shift()!;
    },
    () => events.push("unchanged"),
  );
  await loader.load();
  await loader.load();
  await loader.load();
  loader.cancel(); // A live stream has replaced the polled snapshot.
  await loader.load();
  expect(tags).toEqual([undefined, 'W/"one"', 'W/"one"', undefined]);
  expect(events).toEqual(["scene", "failed", "unchanged", "scene"]);
});

test("a hidden tab ignores late snapshot replies even when the request resolves", async () => {
  const { requests, fetchSnapshot } = requestQueue();
  const updates: string[] = [];
  const loader = createCodecSnapshotLoader(
    () => updates.push("scene"),
    () => updates.push("failed"),
    fetchSnapshot,
  );
  const controller = new AbortController();
  const pending = loader.load(controller.signal);
  controller.abort();
  expect(requests[0]!.options.signal.aborted).toBe(true);
  requests[0]!.response.resolve(Response.json(scene("2026-10-26T18:00:01.000Z")));
  await pending;
  expect(updates).toEqual([]);
});

test("a newer poll wins even when the aborted request still returns", async () => {
  const { requests, fetchSnapshot } = requestQueue();
  const accepted: CodecScene[] = [];
  const failures: string[] = [];
  const loader = createCodecSnapshotLoader(
    (next) => accepted.push(next),
    () => failures.push("failed"),
    fetchSnapshot,
  );
  const older = loader.load();
  const newer = loader.load();
  expect(requests[0]!.options.signal.aborted).toBe(true);
  expect(requests[1]!.url).toBe("/api/codec-scene");
  expect(requests[1]!.options.cache).toBe("no-store");
  const latest = scene("2026-10-26T18:00:02.000Z");
  requests[1]!.response.resolve({ ok: true, json: async () => latest });
  await newer;
  requests[0]!.response.resolve({
    ok: true,
    json: async () => scene("2026-10-26T18:00:01.000Z"),
  });
  await older;
  expect(accepted).toEqual([latest]);
  expect(failures).toEqual([]);
});

test("stream replacement or unmount cancels a snapshot already decoding", async () => {
  const body = deferred<unknown>();
  const decoding = deferred<void>();
  const accepted: CodecScene[] = [];
  const failures: string[] = [];
  let signal: AbortSignal | undefined;
  const loader = createCodecSnapshotLoader(
    (next) => accepted.push(next),
    () => failures.push("failed"),
    async (_url, options) => {
      signal = options.signal;
      return {
        ok: true,
        json: () => {
          decoding.resolve();
          return body.promise;
        },
      };
    },
  );
  const pending = loader.load();
  await decoding.promise;
  loader.cancel();
  expect(signal?.aborted).toBe(true);
  body.resolve(scene("2026-10-26T18:00:01.000Z"));
  await pending;
  expect(accepted).toEqual([]);
  expect(failures).toEqual([]);
});

test("a canceled request failure cannot mark the current feed stale", async () => {
  const { requests, fetchSnapshot } = requestQueue();
  const failures: string[] = [];
  const loader = createCodecSnapshotLoader(
    () => {},
    () => failures.push("failed"),
    fetchSnapshot,
  );
  const pending = loader.load();
  loader.cancel();
  requests[0]!.response.reject(new Error("late network failure"));
  await pending;
  expect(failures).toEqual([]);
});

test("failed or unsupported snapshots report a feed fault and permit recovery", async () => {
  const failures: string[] = [];
  const accepted: CodecScene[] = [];
  const responses = [
    { ok: false, json: async () => null },
    { ok: true, json: async () => ({ schema_version: CODEC_SCHEMA_VERSION + 1 }) },
    { ok: true, json: async () => scene("2026-10-26T18:00:03.000Z") },
  ];
  const loader = createCodecSnapshotLoader(
    (next) => accepted.push(next),
    () => failures.push("failed"),
    async () => responses.shift()!,
  );
  await loader.load();
  await loader.load();
  await loader.load();
  expect(failures).toHaveLength(2);
  expect(accepted).toEqual([scene("2026-10-26T18:00:03.000Z")]);
});

function sampleCard() {
  const scene = createCodecReplayPhases()[0]!.scene;
  const panel = scene.panels.find((candidate) => candidate.semantic?.summary)!;
  scene.panels = [panel];
  scene.relationships = [];
  const render = (width: number, theater = false) =>
    renderToStaticMarkup(
      <AppRouterContext.Provider
        value={{} as NonNullable<React.ContextType<typeof AppRouterContext>>}
      >
        <CodecView
          initialScene={scene}
          initialTheater={theater}
          viewportOverride={{ width, height: 900 }}
        />
      </AppRouterContext.Provider>,
    );
  return { panel, render };
}

for (const width of [390, 1600]) {
  test(`idle cards at ${width}px never label prior work as current`, () => {
    const { panel, render } = sampleCard();
    panel.activity.value = "idle";
    panel.expression.value = "building";
    delete panel.operation;
    const html = render(width);
    expect(html).toContain(">Idle</strong>");
    expect(html).not.toContain(">building<");
    expect(html).not.toContain("Between operations");
    expect(html).not.toContain("data-codec-semantic-read");
    expect(html).not.toContain("data-codec-focus");
    expect(html).not.toContain("No recent local");
    expect(html).toContain(panel.identity.task!.value);
    panel.operation = {
      ...panel.activity,
      value: { category: "other", state: "active", label: "Scheduled wait" },
    };
    expect(render(width)).toContain("Scheduled wait");
  });

  test(`cards at ${width}px show the operation once and omit empty summary lines`, () => {
    const { panel, render } = sampleCard();
    panel.operation!.value.intent = "Inspect the event stream";
    panel.focus_bubble = {
      ...panel.activity,
      value: { text: "Inspect the event stream", basis: "event-backed" },
    };
    const html = render(width);
    expect(html).toContain("data-codec-operation-cue");
    expect(html).not.toContain("data-codec-focus");
    expect(html).toContain('data-codec-semantic-brief-line="current"');
    expect(html).not.toContain('data-codec-semantic-brief-line="result"');
    panel.semantic!.state = "stale";
    expect(render(width)).not.toContain("data-codec-semantic-read");
  });
}

test("Theater is the default and renders all live anchors, inspectors and a way back without replaying snapshots", () => {
  const scene = createCodecReplayPhases()[0]!.scene;
  const html = renderToStaticMarkup(
    <AppRouterContext.Provider
      value={{} as NonNullable<React.ContextType<typeof AppRouterContext>>}
    >
      <CodecView initialScene={scene} />
    </AppRouterContext.Provider>,
  );
  expect(html).toContain("data-codec-theater=");
  expect(html).toContain(">Cards</button>");
  expect(html).not.toContain("data-codec-status-art");
  for (const panel of scene.panels) {
    expect(html).toContain(`data-codec-effect-anchor="${panel.instance_id}"`);
    expect(html).toContain(`aria-label="Inspect ${panel.identity.display_name} on`);
  }
});

test("Theater shows fresh AI context instead of a generic operation, retaining specific intent and errors", () => {
  const { panel, render } = sampleCard();
  const summary = panel.semantic!.summary!.value;
  panel.operation!.value.label = "Running a command";
  panel.attention.value = "error";
  panel.last_failure = {
    ...panel.activity,
    value: { reason: "Unknown option", exit_code: 1, action: "Read package info" },
  };
  expect(render(1600, true)).toContain(`AI · ${summary}`);
  panel.operation!.value.intent = "Run the build";
  const theater = render(1600, true);
  expect(theater).toContain("Run the build");
  expect(theater).toContain("Last error · Unknown option");
  expect(theater).not.toContain(summary);
  delete panel.operation!.value.intent;
  panel.semantic!.state = "stale";
  expect(render(1600, true)).not.toContain(summary);
  const cards = render(1600);
  expect(cards).toContain("Unknown option");
  expect(cards).toContain("Read package info");
  expect(cards).toContain("Out of date");
  expect(cards).not.toContain(summary);
});
