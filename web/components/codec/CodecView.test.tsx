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
  return { panel, render, scene };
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

test("Cards and Theater keep unresolved errors ahead of unrelated recoveries and skip generic AI echoes", () => {
  const { panel, render } = sampleCard();
  delete panel.operation;
  const summary = panel.semantic!.summary!;
  panel.last_recovery = {
    ...panel.activity,
    observed_at: new Date(Date.parse(panel.activity.observed_at) + 1000).toISOString(),
    value: { reason: "Unknown option", failed_at: panel.activity.observed_at },
  };
  for (const reason of [
    "Command failed",
    "Tool failed",
    "Only an exit code was reported",
    "Error details were not recognized",
    "No error details were reported",
  ]) {
    const exit_code = reason === "No error details were reported" ? undefined : 1;
    panel.last_failure = {
      ...panel.activity,
      value: { reason, exit_code, first_event_id: "failed", action: "Inspect the files" },
    };
    summary.value = `${reason}${exit_code ? " (exit 1)" : ""} during the check.`;
    summary.evidence_event_ids = ["failed"];
    panel.semantic!.headline = summary;
    panel.semantic!.attention = summary;
    panel.focus_bubble = {
      ...panel.activity,
      value: { text: summary.value, basis: "inferred" },
    };
    for (const theater of [false, true]) {
      const html = render(1600, theater);
      expect(html).toContain("Last error");
      expect(html).toContain(reason);
      expect(html).toContain("Inspect the files");
      expect(html).not.toContain("Retry succeeded");
      expect(html).not.toContain(summary.value);
    }
  }
});

for (const width of [390, 1600]) {
  test(`Cards and Theater at ${width}px keep the specific incident when alert art expires`, () => {
    const { panel, render } = sampleCard();
    panel.operation!.value.intent = "Build the client";
    panel.attention.value = "none";
    panel.last_failure = {
      ...panel.activity,
      value: {
        reason: "Unknown option",
        action: "Verify the sample page",
        exit_code: 1,
        count: 3,
        first_event_id: "failed",
      },
      evidence_event_ids: ["failed"],
    };
    const meaning = panel.semantic!;
    const summary = meaning.summary!;
    summary.value = "Unknown option (exit 1) during page verification.";
    summary.evidence_event_ids = ["unrelated"];
    for (const theater of [false, true]) {
      expect(render(width, theater)).not.toContain(`AI · ${summary.value}`);
    }
    summary.evidence_event_ids = ["failed"];
    for (const theater of [false, true]) {
      expect(render(width, theater)).toContain(`AI · ${summary.value}`);
    }
    delete panel.semantic;
    for (const theater of [false, true]) {
      const html = render(width, theater);
      expect(html).toContain("Unknown option");
      expect(html).toContain("Verify the sample page");
      expect(html).toContain("Build the client");
      expect(html).not.toContain(summary.value);
      if (!theater) expect(html).toContain("3 failures");
    }
    panel.last_recovery = {
      ...panel.last_failure,
      value: { ...panel.last_failure.value, failed_at: panel.last_failure.observed_at },
      evidence_event_ids: ["failed", "passed"],
    };
    delete panel.last_failure;
    panel.semantic = meaning;
    summary.value = "Retry succeeded after Unknown option (exit 1).";
    for (const theater of [false, true]) {
      const html = render(width, theater);
      expect(html).toContain("Retry succeeded");
      expect(html).not.toContain("Last error");
      expect(html).not.toContain(`AI · ${summary.value}`);
    }
    summary.evidence_event_ids = ["failed", "passed"];
    expect(render(width, true)).toContain(`AI · ${summary.value}`);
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

test("Theater posters and Cards name the machine each agent runs on, local or relayed", () => {
  const { panel, render, scene } = sampleCard();
  expect(render(1600, true)).not.toContain("data-codec-machine=");
  scene.local_machine = "ryan-desktop";
  for (const theater of [true, false]) {
    const html = render(1600, theater);
    expect(html).toContain('data-codec-machine="ryan-desktop"');
    expect(html).toContain("data-codec-machine-local");
    if (theater) expect(html).toContain("data-codec-machine-tab");
    if (theater) expect(html).toContain("Running on this machine (ryan-desktop)");
  }
  panel.machine = "cheryl-mac";
  expect(render(1600, true)).not.toContain("ryan-desktop");
  for (const width of [390, 1600]) {
    const theater = render(width, true);
    expect(theater).toContain('data-codec-machine="cheryl-mac"');
    expect(theater).toMatch(/>@ (<!-- -->)?cheryl-mac</);
  }
  expect(render(1600)).toMatch(/@ (<!-- -->)?cheryl-mac/);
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

test("the summary panel distinguishes protected priority slots, exhausted readers and reused results", () => {
  const { scene, render } = sampleCard();
  const usage = {
    call_count: 0,
    outcomes: { accepted: 0, invalid: 0, unavailable: 0, deferred: 0 },
    native_tokens: {},
    estimated_tokens: {},
    invalid_reasons: {},
    unreported_calls: 0,
    breakdowns: [],
  };
  scene.semantic_service = {
    state: "running",
    running: true,
    stale: false,
    pending_count: 1,
    model_calls: 156,
    cache_hits: 3,
    rolling_calls: {
      used: 156,
      limit: 195,
      available: 39,
      eligible_readers: 4,
      active_sessions: 13,
      priority_reserve: 39,
      routine_available: 0,
    },
    routes: [
      {
        harness: "codex",
        configured_model: "gpt-5.6-luna",
        invocation_model_id: "gpt-5.6-luna",
        available: false,
        reason_code: "subscription_low",
      },
    ],
    rolling_quality: {
      failures_observed: 4,
      failures_recovered: 2,
      failures_explained: 1,
      median_ms: 13500,
      missing_reason: 2,
      at_capacity: false,
    },
    summary_counts: { current: 8, stale: 2 },
    rolling_usage: usage,
    process_usage: usage,
  };
  const html = render(1600);
  expect(html).toContain("Summaries priority only · 156/195 calls");
  expect(html).toContain("39 reserved for priority events");
  expect(html).toContain("Summaries now · 8 current · 2 stale");
  expect(html).toContain("Past hour · 4 failures · 2 recovered");
  expect(html).toContain("AI cited the cause for 1 of 4 · median 14s");
  expect(html).toContain("Cause recorded for 2 of 4 · 2 unknown");
  expect(html).toContain("13 active sessions · 4 eligible readers");
  expect(html).toContain("Low subscription allowance");
  expect(html).toContain("Verified summaries reused from cache this run · 3");
  scene.semantic_service.rolling_calls = { used: 0, available: 0, limit: 0 };
  expect(render(1600)).toContain("waiting for readers");
});

test("Director is opt-in, and Theater identifies both seats of a visible assignment without triggering a cut", () => {
  const scene = createCodecReplayPhases()[0]!.scene;
  const [lead, child] = scene.panels.filter((p) => p.presence.value === "online");
  scene.panels = [lead!, child!];
  scene.relationships = [
    {
      relationship_id: "assignment",
      kind: "shared-coordination",
      status: "active",
      provenance: "event",
      from_instance_id: lead!.instance_id,
      to_instance_id: child!.instance_id,
    },
  ];
  const render = (enabled?: boolean, wall = true) =>
    renderToStaticMarkup(
      <AppRouterContext.Provider
        value={{} as NonNullable<React.ContextType<typeof AppRouterContext>>}
      >
        <CodecView initialScene={scene} initialTheater={wall} initialDirector={enabled} />
      </AppRouterContext.Provider>,
    );
  expect(render()).toMatch(/data-codec-director-toggle="true" aria-pressed="false"/);
  const on = render(true);
  expect(on).toMatch(/data-codec-director-toggle="true" aria-pressed="true"/);
  expect(on).toContain('data-codec-parent-seat="1"');
  expect(on).toContain('data-codec-child-count="1"');
  expect(on).not.toContain("data-codec-director-shot");
  expect(render(true, false)).not.toContain("data-codec-director-toggle");
});
