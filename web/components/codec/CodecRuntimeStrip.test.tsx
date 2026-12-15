import { expect, test } from "bun:test";
import { Children, isValidElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import type { CodecPanelScene, CodecRuntimeValue } from "@/lib/codec/contracts";

import { CodecRuntimeStrip } from "./CodecRuntimeStrip";

function panel(runtime?: Partial<CodecRuntimeValue>): CodecPanelScene {
  return {
    ...(runtime
      ? {
          runtime: {
            value: runtime,
            provenance: "event",
            confidence: "high",
            observed_at: "2026-10-26T18:00:00.000Z",
          },
        }
      : {}),
  } as CodecPanelScene;
}

test("reported adapter effort and speed tooltips agree with the visible values", () => {
  const current = panel({ harness: "codex", effort: "xhigh", speed: "fast" });
  const html = renderToStaticMarkup(<CodecRuntimeStrip panel={current} />);
  expect(html).toContain('aria-label="effort: xhigh"');
  expect(html).toContain('aria-label="speed: fast"');
  for (const field of ["effort", "speed"]) {
    const tooltip = runtimeTooltipMarkup(current, field);
    expect(tooltip).toContain(`The adapter reported this ${field} setting.`);
    expect(tooltip).toContain("event · high confidence");
    expect(tooltip).not.toContain("was not reported");
  }
});

test("Codec shows a matching effort suffix once and keeps the exact model ID on hover", () => {
  const model = "gemini-4-neon-high";
  const current = panel({ harness: "antigravity", model, effort: "high" });
  const html = renderToStaticMarkup(<CodecRuntimeStrip panel={current} />);
  expect(html).toContain('aria-label="model: gemini-4-neon"');
  expect(html).toContain(">gemini-4-neon</strong>");
  expect(html).toContain('aria-label="effort: high"');
  expect(runtimeTooltipMarkup(current, "model")).toContain(model);
  expect(current.runtime?.value.model).toBe(model);
});

test("Codec preserves model names when the suffix is unconfirmed or part of the name", () => {
  for (const [model, effort] of [
    ["gemini-4-neon-high", null],
    ["gemini-4-neon-high", "medium"],
    ["model-high-preview", "high"],
    ["model-xhigh", "high"],
  ] as const) {
    const current = panel({ harness: "antigravity", model, effort });
    expect(renderToStaticMarkup(<CodecRuntimeStrip panel={current} />)).toContain(
      `>${model}</strong>`,
    );
  }
});

test("Cursor tuning retains its explicit canonical-model source", () => {
  const current = panel({
    harness: "cursor",
    model: "model-high-fast",
    effort: "high",
    speed: "fast",
  });
  for (const field of ["effort", "speed"]) {
    expect(runtimeTooltipMarkup(current, field)).toContain(
      "Explicitly encoded in the canonical Cursor model id model-high-fast.",
    );
  }
});

test("blank settings leave no empty boxes and the harness explains missing facts", () => {
  const current = panel({ harness: "antigravity", model: " ", effort: "high" });
  const html = renderToStaticMarkup(<CodecRuntimeStrip panel={current} />);
  expect(html).toContain("antigravity");
  expect(html).toContain('aria-label="effort: high"');
  expect(html).not.toContain('data-runtime-field="speed"');
  expect(html).not.toContain('data-runtime-field="model"');
  expect(html).not.toContain("—");
  expect(runtimeTooltipMarkup(current, "harness")).toContain("Not reported: model, speed.");
});

test("the strip shows one fallback for an unavailable runtime", () => {
  for (const current of [panel(), panel({ model: "unknown-model", effort: " " })]) {
    const html = renderToStaticMarkup(<CodecRuntimeStrip panel={current} />);
    expect(html).toContain("No runtime settings reported");
    expect(html).not.toContain("data-runtime-field");
  }
});

test("a reported model and effort remain complete without an empty speed box", () => {
  const model = "long-model-name-that-must-wrap-without-clipping";
  const current = panel({ harness: "antigravity", model, effort: "high" });
  const html = renderToStaticMarkup(<CodecRuntimeStrip panel={current} />);
  expect(html).toContain(`aria-label="model: ${model}"`);
  expect(html).toContain('aria-label="harness: antigravity"');
  expect(html).not.toContain('data-runtime-field="speed"');
  expect(runtimeTooltipMarkup(current, "harness")).toContain("Not reported: speed.");
});

function runtimeTooltipMarkup(current: CodecPanelScene, field: string): string {
  const strip = CodecRuntimeStrip({ panel: current });
  for (const item of Children.toArray(strip.props.children)) {
    if (!isValidElement<{ children: ReactNode }>(item)) continue;
    const tooltip = item.props.children;
    if (!isValidElement<{ children: ReactNode; content: ReactNode }>(tooltip)) continue;
    const trigger = tooltip.props.children;
    if (!isValidElement<{ "data-runtime-field"?: string }>(trigger)) continue;
    if (trigger.props["data-runtime-field"] === field) {
      return renderToStaticMarkup(tooltip.props.content);
    }
  }
  throw new Error(`runtime tooltip not found for ${field}`);
}
