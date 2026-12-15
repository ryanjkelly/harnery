import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { CodecPanelScene } from "@/lib/codec/contracts";
import type { CodecEffectEndpoint } from "@/lib/codec/effects/contracts";
import { createCodecReplayPhases } from "@/lib/codec/replay-scene";
import { PortraitAtmosphere } from "./PortraitAtmosphere";

function panel() {
  const p = createCodecReplayPhases()[0]!.scene.panels[0]!;
  p.activity.value = "working";
  p.presence.value = "online";
  p.lifecycle.value = "active";
  p.expression.value = "focused";
  return p;
}

function markup(p: CodecPanelScene, effect?: CodecEffectEndpoint, visible = true) {
  return renderToStaticMarkup(<PortraitAtmosphere panel={p} effect={effect} visible={visible} />);
}

test("edge instruments match active work with no additional labels", () => {
  const p = panel();
  for (const [category, mode] of [
    ["research", "scan"],
    ["build", "forge"],
    ["edit", "forge"],
    ["test", "trace"],
    ["other", "orbit"],
  ] as const) {
    p.operation!.value.category = category;
    const html = markup(p);
    expect(html).toContain(`data-codec-atmosphere="${mode}"`);
    expect(html).toContain('aria-hidden="true"');
    expect(html.replace(/<[^>]*>/g, "")).toBe("");
  }
  p.operation = undefined;
  p.expression.value = "verifying";
  expect(markup(p)).toContain('data-codec-atmosphere="trace"');
});

test("idle glints vary by pack, never carry old work, and survive reordered seats", () => {
  const p = panel();
  p.activity.value = "idle";
  p.expression.value = "building";
  p.operation!.value.category = "build";
  const idle = markup(p);
  expect(idle).toContain('data-codec-atmosphere="idle"');
  p.instance_id = "different-session";
  expect(markup(p)).toBe(idle);
  p.character.pack_id = "different-pack";
  expect(markup(p)).not.toBe(idle);
});

test("a blocked, degraded, offscreen, waiting or stale instrument stays quiet", () => {
  const p = panel();
  expect(markup(p, undefined, false)).toBe("");
  p.lifecycle.value = "blocked";
  expect(markup(p)).toBe("");
  p.lifecycle.value = "active";
  p.activity.value = "needs-input";
  expect(markup(p)).toBe("");
  p.activity.value = "working";
  p.presence.value = "unknown";
  expect(markup(p)).toBe("");
  p.presence.value = "online";
  p.telemetry = { ...p.presence, value: "degraded" };
  expect(markup(p)).toBe("");
});

test("effects follow the actual endpoint phases and a completion requires a fresh cue", () => {
  const p = panel();
  p.lifecycle.value = "done";
  expect(markup(p)).toBe("");
  const terminal = { role: "target", phase: "impact", label: "" } as const;
  expect(markup(p, { ...terminal, kind: "passed" })).toBe("");
  expect(markup(p, { ...terminal, kind: "completed" })).toContain('data-codec-reaction="reward"');
  for (const kind of ["delegated", "dependency-completed", "ping"] as const) {
    for (const phase of ["sent", "incoming", "impact"] as const) {
      const endpoint = {
        kind,
        phase,
        role: phase === "sent" ? "source" : "target",
        label: "",
      } as const;
      expect(markup(p, endpoint)).toContain(`data-codec-reaction="${phase}"`);
      expect(markup(p, endpoint, false)).toBe("");
    }
  }
});
