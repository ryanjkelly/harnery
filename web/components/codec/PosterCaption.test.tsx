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
