import { expect, test } from "bun:test";
import { AppRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime";
import { renderToStaticMarkup } from "react-dom/server";
import type { CodecPanelScene } from "@/lib/codec/contracts";
import { createCodecReplayPhases } from "@/lib/codec/replay-scene";
import { SessionInspector, selectRoster } from "./CodecRoster";
import { CodecView } from "./CodecView";

function sample() {
  const scene = createCodecReplayPhases()[0]!.scene;
  const local = scene.panels[0]!;
  local.identity = {
    display_name: "Alex",
    task: { ...local.activity, value: "Review stream events" },
  };
  local.presence.value = "online";
  local.lifecycle.value = "active";
  local.activity.value = "working";
  local.runtime = {
    ...local.activity,
    value: { harness: "sample", model: "wave-17", speed: null, effort: null },
  };
  const remote: CodecPanelScene = {
    ...structuredClone(local),
    instance_id: "remote-123",
    machine: "desk",
    activity: { ...local.activity, value: "needs-input" },
  };
  scene.panels = [local, remote];
  scene.relationships = [];
  return { scene, local, remote };
}
test("search combines task, name, model, harness and machine while preserving order", () => {
  const { scene, local, remote } = sample();
  expect(selectRoster(scene.panels, "All", "   ALEX   review WAVE-17 sample  ").visible).toEqual([
    local,
    remote,
  ]);
  const result = selectRoster(scene.panels, "Working", "desk");
  expect(result.visible).toEqual([]);
  expect(result.counts.get("Needs input")).toBe(1);
  expect(result.counts.get("All")).toBe(1);
  expect(selectRoster(scene.panels, "Needs input", "").visible).toEqual([remote]);
  expect(selectRoster(scene.panels, "Idle", "").visible).toEqual([]);
});
test("stale and ended sessions cannot inflate working, input or blocked counts", () => {
  const { scene, local, remote } = sample();
  local.presence.value = "unknown";
  remote.presence.value = "offline";
  remote.lifecycle.value = "blocked";
  const { counts, visible } = selectRoster(scene.panels, "Stale", "");
  expect(visible).toEqual([local]);
  expect(counts.get("Working")).toBe(0);
  expect(counts.get("Needs input")).toBe(0);
  expect(counts.get("Blocked")).toBe(0);
  expect(counts.get("Offline")).toBe(1);
});
test("only a local live card offers a link to its exact session", () => {
  const { scene, local, remote } = sample();
  const render = (panel: CodecPanelScene, live: boolean) =>
    renderToStaticMarkup(
      <AppRouterContext.Provider
        value={{} as NonNullable<React.ContextType<typeof AppRouterContext>>}
      >
        <SessionInspector scene={scene} panel={panel} live={live} stale={false} onClose={() => {}}>
          {null}
        </SessionInspector>
      </AppRouterContext.Provider>,
    );
  local.context_usage = {
    ...local.activity,
    value: { used_percent: 18.64891052, remaining_percent: 81.35108948 },
  };
  expect(render(local, true)).toContain("81.4% context left");
  expect(render(local, true)).toContain(`href="/agents/${encodeURIComponent(local.instance_id)}"`);
  expect(render(remote, true)).not.toContain("/agents/");
  expect(render(local, false)).not.toContain("/agents/");
});
test("fleet health remains available when there are no agents", () => {
  const { scene } = sample();
  scene.panels = [];
  scene.remote_machines = [
    {
      machine: "desk",
      age_ms: 9000,
      observed_at: scene.generated_at,
      visible_agent_count: 0,
      state: "fresh",
    },
  ];
  const html = renderToStaticMarkup(
    <AppRouterContext.Provider
      value={{} as NonNullable<React.ContextType<typeof AppRouterContext>>}
    >
      <CodecView initialScene={scene} />
    </AppRouterContext.Provider>,
  );
  expect(html).toContain("No active agents");
  expect(html).toContain("data-codec-remote-fleet");
  expect(html).toContain("desk");
});

test("tablet users reach the first cards before opening the optional side panels", () => {
  const { scene } = sample();
  scene.remote_machines = [
    {
      machine: "desk",
      age_ms: 9000,
      observed_at: scene.generated_at,
      visible_agent_count: 1,
      state: "fresh",
    },
  ];
  const html = renderToStaticMarkup(
    <AppRouterContext.Provider
      value={{} as NonNullable<React.ContextType<typeof AppRouterContext>>}
    >
      <CodecView
        initialScene={scene}
        initialTheater={false}
        viewportOverride={{ width: 900, height: 1000 }}
      />
    </AppRouterContext.Provider>,
  );
  expect(html).toContain('data-codec-layout="tablet"');
  expect(html).toContain('data-team-panel="closed"');
  expect(html).toContain('data-remote-panel="closed"');
  expect(html).toContain('aria-label="Show Team panel"');
  expect(html).toContain("data-codec-card");
});

test("the inspector keeps the failed step separate from the current one and explains missing summaries", () => {
  const scene = createCodecReplayPhases()[0]!.scene;
  const panel = scene.panels.find((candidate) => candidate.semantic?.summary)!;
  const render = () =>
    renderToStaticMarkup(
      <AppRouterContext.Provider
        value={{} as NonNullable<React.ContextType<typeof AppRouterContext>>}
      >
        <SessionInspector scene={scene} panel={panel} live stale={false} onClose={() => {}}>
          {null}
        </SessionInspector>
      </AppRouterContext.Provider>,
    );
  panel.last_failure = {
    ...panel.activity,
    value: { reason: "Unknown option", exit_code: 1, action: "Read package info" },
  };
  panel.operation!.value.intent = "Build the client";
  const summary = panel.semantic!.summary!.value;
  const html = render();
  expect(html).toContain("Read package info");
  expect(html).toContain("Unknown option");
  expect(html).toContain("exit 1");
  expect(html).toContain(panel.last_failure.observed_at);
  expect(html).toContain("Build the client");
  expect(html).toContain(summary);
  panel.last_failure.value.reason = "Command failed";
  panel.last_failure.value.first_event_id = "failed";
  panel.semantic!.summary!.value = "Command failed (exit 1) during the check.";
  panel.semantic!.summary!.evidence_event_ids = ["failed"];
  expect(render()).toContain("No specific cause was recorded.");
  expect(render()).not.toContain(panel.semantic!.summary!.value);
  panel.last_failure.value.reason = "Error details were not recognized";
  panel.semantic!.summary!.value = "Error details were not recognized (exit 1) during the check.";
  const unknown = render();
  expect(unknown).toContain("The raw error text stays private.");
  expect(unknown).not.toContain(panel.semantic!.summary!.value);
  panel.last_failure.value.reason = "Unknown option";
  panel.semantic!.summary!.value = summary;
  panel.semantic!.state = "deferred";
  panel.semantic!.receipt = { reason_code: "rate_cap" };
  expect(render()).toContain("Hourly call limit reached");
  expect(render()).not.toContain(summary);
  panel.last_recovery = {
    ...panel.last_failure,
    observed_at: new Date(Date.parse(panel.last_failure.observed_at) + 1000).toISOString(),
    value: { reason: "Timed out", action: "Verify original request", failed_at: panel.updated_at },
    evidence_event_ids: ["older-timeout", "retry"],
  };
  expect(render()).toContain("Retry succeeded");
  expect(render().indexOf("Last error")).toBeLessThan(render().indexOf("Retry succeeded"));
  expect(render()).toContain("Verify original request");
  expect(render()).toContain("Read package info");
  expect(selectRoster([panel], "All", "unknown option").visible).toEqual([panel]);
  panel.semantic!.state = "unavailable";
  panel.semantic!.receipt = { reason_code: "authentication_unavailable" };
  expect(render()).toContain("Sign-in required");
});
