import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { renderToStaticMarkup } from "react-dom/server";
import type { CodecPanelScene, CodecRuntimeValue } from "@/lib/codec/contracts";
import { badgeModel, EFFORT_LEVELS, reportedRuntime } from "@/lib/codec/runtime-labels";
import { CodecRuntimeBadge } from "./CodecRuntimeBadge";

function badge(runtime?: Partial<CodecRuntimeValue>, machine?: string) {
  const panel = {
    identity: { display_name: "Aster" },
    machine,
    runtime: runtime && { value: runtime },
  } as CodecPanelScene;
  const component = CodecRuntimeBadge({ panel });
  return {
    icon: renderToStaticMarkup(component),
    tip: renderToStaticMarkup(component.props.content),
  };
}

test("one square badge and four labeled details even when no telemetry arrives", () => {
  for (const { icon, tip } of [
    badge(),
    badge({ model: "unknown-model", harness: " ", speed: "unknown-speed" }),
  ]) {
    expect(icon).toContain('viewBox="0 0 48 48"');
    expect(icon).toContain('tabindex="0"');
    expect(tip.match(/Not reported/g)).toHaveLength(4);
    expect(tip).not.toContain("unknown-model");
  }
});

test("the badge and tooltip load the same local harness logo, independently of model provider", () => {
  const harnesses = ["codex", "claude-code", "antigravity", "cursor", "opencode"];
  const providers = ["openai", "anthropic", "google", "gemini"];
  for (const id of [...harnesses, ...providers]) {
    const href = `/codec-logos/${id}.svg`;
    const svg = readFileSync(new URL(`../../public${href}`, import.meta.url), "utf8");
    expect(svg).toContain('viewBox="0 0 24 24"');
    expect(svg).toContain("<path");
    if (harnesses.includes(id)) {
      const { icon, tip } = badge({ harness: id });
      expect(icon).toContain(href);
      expect(tip).toContain(href);
    }
    const { icon, tip } = badge({ harness: "cursor", model_provider: id });
    expect(icon).toContain("/codec-logos/cursor.svg");
    expect(tip).toContain(href);
  }
  const unknown = badge({ harness: "future-shell", model_provider: "example/provider" });
  expect(unknown.icon).toContain(">FU</text>");
  expect(unknown.tip).toContain("example/provider");
  expect(unknown.tip).not.toContain("<image");
});

test("the tooltip pairs the actual glyphs with all four settings and preserves extra metadata", () => {
  const { icon, tip } = badge({
    harness: "antigravity",
    harness_version: "1.2",
    model: "gemini-4-neon-high",
    effort: "high",
    model_provider: "Google",
    speed: "fast",
  });
  expect(icon).toContain(">N4</text>");
  expect(icon).toContain("Harness Antigravity, Model gemini-4-neon, Effort high, Speed fast");
  for (const value of ["Antigravity", "1.2", "Google", "gemini-4-neon", "high", "fast"])
    expect(tip).toContain(value);
  expect(tip).not.toContain("gemini-4-neon-high");
  expect(badge({ model: "gemini-4-neon-high" }).tip).toContain("gemini-4-neon-high");
  expect(badge({ model: "custom-model-high-fast", effort: "high", speed: "fast" }).tip).toContain(
    ">custom-model</dd>",
  );
});

test("harness, model, effort and speed change their own SVG marks independently", () => {
  const base = { harness: "codex", model: "gpt-6.3-astra", effort: "high", speed: "fast" };
  const dimensions = {
    harness: ["codex", "claude-code", "opencode", "cursor", "antigravity", "future-shell", null],
    model: [
      "gpt-6.3-astra",
      "gpt-5.6-sol",
      "claude-opus-5-5",
      "claude-sonnet-4-6",
      "gemini-4-neon",
      "new-reasoner",
      null,
    ],
    effort: [...EFFORT_LEVELS, "auto", null],
    speed: ["standard", "fast", "turbo", null],
  };
  for (const [field, values] of Object.entries(dimensions)) {
    const icons = values.map((v) => badge({ ...base, [field]: v }).icon.split("<svg")[1]);
    expect(new Set(icons).size).toBe(values.length);
  }
  expect(badgeModel(reportedRuntime(base))).toEqual({ base: "gpt-6.3-astra", code: "A6.3" });
  expect(badgeModel(reportedRuntime({ ...base, model: "claude-opus-5-5" }))?.code).toBe("O5.5");
});

test("a remote badge explains a missing report without assigning a model to the harness", () => {
  const older = badge({ harness: "claude-code" }, "studio");
  expect(older.icon).toContain(">—</text>");
  expect(older.tip).toContain("Not reported by studio");
  const current = badge({ harness: "claude-code", model: "claude-opus-5-5" }, "studio");
  expect(current.icon).toContain(">O5.5</text>");
  expect(current.tip).toContain("claude-opus-5-5");
});
