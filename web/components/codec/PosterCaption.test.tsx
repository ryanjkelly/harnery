import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { createCodecReplayPhases } from "@/lib/codec/replay-scene";
import { PosterCaption } from "./PosterCaption";

test("Theater puts the task above a changing operation and drops duplicate incident text", () => {
  const panel = createCodecReplayPhases()[0]!.scene.panels[0]!;
  const render = (compact = false) =>
    renderToStaticMarkup(<PosterCaption panel={panel} compact={compact} />);
  const task = panel.identity.task!.value;
  const action = "Review generated chart";
  panel.operation!.value.intent = action;
  const html = render();
  expect(html).toContain(task);
  expect(html.indexOf(action)).toBeGreaterThan(html.indexOf(task));
  panel.last_failure = { ...panel.activity, value: { reason: "Tool failed", action } };
  expect(render(true)).toContain(task);
  expect(render(true)).not.toContain(action);
  panel.operation!.value.intent = "Inspect the source";
  expect(render(true)).toContain("Inspect the source");
  panel.presence.value = "unknown";
  expect(render(true)).not.toContain('data-codec-caption="detail"');
  delete panel.identity.task;
  expect(render(true)).toBe("");
});

test("Theater labels invented self-talk and only shows it for live, accepted work", () => {
  const panel = createCodecReplayPhases()[0]!.scene.panels.find((p) => p.semantic?.summary)!;
  const render = () => renderToStaticMarkup(<PosterCaption panel={panel} compact={false} />);
  const line = "Can I fit the last column on a phone?";
  expect(render()).not.toContain("Imagined");
  panel.semantic!.monologue = { ...panel.semantic!.summary!, value: line };
  panel.operation!.value.intent = "Check the mobile layout";
  const html = render();
  expect(html).toContain(panel.identity.task!.value);
  expect(html).toContain("Check the mobile layout");
  expect(html).toContain("Imagined");
  expect(html).toContain(line);
  panel.semantic!.state = "stale";
  expect(render()).not.toContain(line);
  panel.semantic!.state = "current";
  panel.semantic!.reader_outcome = "invalid";
  expect(render()).not.toContain(line);
  panel.semantic!.state = "deferred";
  panel.semantic!.reader_outcome = "deferred";
  expect(render()).toContain(line);
  panel.activity.value = "idle";
  expect(render()).not.toContain(line);
});
