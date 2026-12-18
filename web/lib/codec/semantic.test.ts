import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  SemanticAcceptedReadModelV2,
  SemanticAgentReadModelV2,
} from "../../../src/core/semantic/contract";
import { SEMANTIC_PROMPT_CONTRACT_VERSION } from "../../../src/core/semantic/contract";
import { semanticPaths, writeSemanticAgentDocument } from "../../../src/core/semantic/storage";
import {
  CODEC_SCHEMA_VERSION,
  type CodecPanelScene,
  type CodecScene,
  type CodecSourceEvidence,
} from "./contracts";
import { codecEvidenceReceiptRows } from "./evidence-receipt";
import { applySemanticReadModel, codecSemantic, readCodecSemanticDocuments } from "./semantic";

const NOW = "2026-08-22T20:00:00.000Z";
const EVENT = "evt_01922e33-7abc-7def-8abc-0123456789ab";
const GENERATION = "gen_01922e33-7abc-7def-8abc-0123456789ab";
const OTHER_GENERATION = "gen_01922e33-7abd-7def-8abc-0123456789ab";
const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function fixtureRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "codec-semantic-"));
  roots.push(root);
  return root;
}

function panel(overrides: Partial<CodecPanelScene> = {}): CodecPanelScene {
  return {
    instance_id: "inst_fixture",
    identity: { display_name: "Carmen" },
    presence: { value: "online", provenance: "projection", confidence: "high", observed_at: NOW },
    activity: { value: "working", provenance: "projection", confidence: "high", observed_at: NOW },
    lifecycle: { value: "active", provenance: "projection", confidence: "high", observed_at: NOW },
    expression: {
      value: "neutral",
      provenance: "projection",
      confidence: "high",
      observed_at: NOW,
    },
    attention: { value: "none", provenance: "projection", confidence: "high", observed_at: NOW },
    context_band: { value: "unknown", provenance: "unknown", confidence: "low", observed_at: NOW },
    progress_rhythm: {
      value: "steady",
      provenance: "projection",
      confidence: "high",
      observed_at: NOW,
    },
    recent_actions: [],
    ledger_state: { value: "live", provenance: "event", confidence: "high", observed_at: NOW },
    character: { pack_id: "fallback-neutral", pack_version: "0" },
    updated_at: NOW,
    ...overrides,
  };
}

function scene(one: CodecPanelScene): CodecScene {
  return {
    schema_version: CODEC_SCHEMA_VERSION,
    freshness: { value: "live", provenance: "projection", confidence: "high", observed_at: NOW },
    panels: [one],
    remote_machines: [],
    relationships: [],
    transients: [],
    team_ambience: {
      value: "calm",
      provenance: "projection",
      confidence: "high",
      observed_at: NOW,
    },
    generated_at: NOW,
  };
}

function source(generationId = GENERATION): CodecSourceEvidence[] {
  return [
    {
      schema_version: 2,
      event_id: EVENT,
      event_type: "session.started",
      ts: "2026-08-22T19:59:00.000Z",
      instance_id: "inst_fixture",
      generation_id: generationId,
    },
  ];
}

function accepted(observedThrough = "2026-08-22T19:59:00.000Z"): SemanticAcceptedReadModelV2 {
  const cited = [EVENT];
  return {
    schema_version: 2,
    instance_id: "inst_fixture",
    generation_id: GENERATION,
    reader_outcome: "accepted",
    source: {
      ledger_genesis_id: "gex_fixture",
      evidence_digest: `sha256:${"a".repeat(64)}`,
      observed_through_event_id: EVENT,
      observed_through_ts: observedThrough,
    },
    reader: {
      harness: "codex",
      configured_model: "gpt-5.6-luna",
      resolved_model_id: "gpt-5.6-luna",
      model_attestation: "requested-only",
      prompt_contract_version: SEMANTIC_PROMPT_CONTRACT_VERSION,
    },
    receipt: {
      usage: {
        schema_version: 1,
        source: "native",
        scope: "harness-call",
        tokens: {
          input_tokens: { value: 1200, provenance: "native" },
          output_tokens: { value: 48, provenance: "native" },
        },
      },
    },
    meaning: {
      headline: {
        value: "Building the semantic reader",
        basis: "model-synthesis",
        confidence: "high",
        evidence_event_ids: cited,
      },
      summary: {
        value: "The agent is wiring validated semantic meaning into Codec.",
        basis: "model-synthesis",
        confidence: "high",
        evidence_event_ids: cited,
      },
      phase: {
        value: "implementing",
        basis: "model-synthesis",
        confidence: "high",
        evidence_event_ids: cited,
      },
      monologue: {
        value: "Can I fit this whole scene on one card?",
        basis: "model-synthesis",
        confidence: "medium",
        evidence_event_ids: cited,
      },
      expression_cue: {
        value: "weighing",
        basis: "model-synthesis",
        confidence: "medium",
        evidence_event_ids: cited,
      },
      next_step: {
        value: "Verify the merged scene.",
        basis: "prediction",
        confidence: "low",
        evidence_event_ids: cited,
      },
    },
    generated_at: "2026-08-22T19:59:05.000Z",
  };
}

function unavailable(): SemanticAgentReadModelV2 {
  return {
    schema_version: 2,
    instance_id: "inst_fixture",
    generation_id: GENERATION,
    reader_outcome: "unavailable",
    source: {
      ledger_genesis_id: "gex_fixture",
      evidence_digest: `sha256:${"b".repeat(64)}`,
      observed_through_event_id: EVENT,
      observed_through_ts: "2026-08-22T19:59:00.000Z",
    },
    reader: {
      harness: "codex",
      configured_model: "gpt-5.6-luna",
      prompt_contract_version: SEMANTIC_PROMPT_CONTRACT_VERSION,
    },
    receipt: { reason_code: "authentication_unavailable" },
    generated_at: "2026-08-22T19:59:05.000Z",
  };
}

describe("Codec semantic read model", () => {
  test("a deferred refresh keeps only dialogue from the same live work until its original expiry", () => {
    const root = fixtureRoot();
    const { meaning, ...original } = accepted();
    writeSemanticAgentDocument(root, {
      ...original,
      source: { ...original.source, observed_through_ts: NOW },
      generated_at: NOW,
      reader_outcome: "deferred",
      receipt: { reason_code: "rate_cap", eligible_after: "2026-08-22T20:05:00.000Z" },
      previous_monologue: {
        field: meaning.monologue!,
        observed_through_ts: original.source.observed_through_ts,
        generated_at: original.generated_at,
      },
    });
    const live = panel();
    applySemanticReadModel(scene(live), source(), root, new Date(NOW));
    expect(live.semantic).toMatchObject({
      state: "deferred",
      monologue: {
        value: meaning.monologue!.value,
        observed_at: original.generated_at,
        expires_at: "2026-08-22T20:04:00.000Z",
      },
    });
    expect(live.semantic?.headline).toBeUndefined();
    expect(live.focus_bubble).toBeUndefined();
    expect(codecEvidenceReceiptRows(live)).toContainEqual(
      expect.objectContaining({ channel: "imagined monologue", evidence_event_ids: [EVENT] }),
    );
    const expired = panel();
    applySemanticReadModel(scene(expired), source(), root, new Date("2026-08-22T20:04:00.000Z"));
    expect(expired.semantic?.monologue).toBeUndefined();
    const changed = panel();
    applySemanticReadModel(
      scene(changed),
      [...source(), { ...source()[0]!, event_type: "coord.task_changed", ts: NOW }],
      root,
      new Date(NOW),
    );
    expect(changed.semantic?.monologue).toBeUndefined();
    const failed = panel();
    failed.last_failure = { ...failed.activity, value: { reason: "Tool failed", action: "Check" } };
    applySemanticReadModel(scene(failed), source(), root, new Date(NOW));
    expect(failed.semantic?.monologue).toBeUndefined();
  });

  test("a newer failure invalidates earlier prose until a summary covers the failure", () => {
    const root = fixtureRoot();
    const p = panel({
      last_failure: {
        value: { reason: "Unknown option" },
        observed_at: NOW,
        provenance: "event",
        confidence: "high",
      },
    });
    writeSemanticAgentDocument(root, accepted());
    applySemanticReadModel(scene(p), source(), root);
    expect(p.semantic?.state).toBe("stale");
    expect(p.semantic?.summary).toBeUndefined();
    expect(p.semantic?.monologue).toBeUndefined();
    expect(p.focus_bubble).toBeUndefined();
    writeSemanticAgentDocument(root, accepted(NOW));
    applySemanticReadModel(scene(p), source(), root);
    expect(p.semantic?.state).toBe("current");
    expect(p.semantic?.summary).toBeDefined();
  });

  test("a matching retry invalidates an otherwise fresh failure summary", () => {
    const root = fixtureRoot();
    const p = panel({
      last_recovery: {
        value: { reason: "Unknown option", failed_at: "2026-08-22T19:58:50.000Z" },
        observed_at: NOW,
        provenance: "event",
        confidence: "high",
      },
    });
    writeSemanticAgentDocument(root, accepted());
    applySemanticReadModel(scene(p), source(), root);
    expect(p.semantic?.state).toBe("stale");
    expect(p.semantic?.summary).toBeUndefined();
    expect(p.semantic?.monologue).toBeUndefined();
    expect(p.focus_bubble).toBeUndefined();
    expect(codecEvidenceReceiptRows(p)).toContainEqual(
      expect.objectContaining({ channel: "retry succeeded", value: "Unknown option" }),
    );
  });

  test("reads only requested generations without scanning historical documents", () => {
    const root = fixtureRoot();
    const current = accepted();
    const historical = {
      ...accepted(),
      generation_id: "gen_01922e33-7abd-7def-8abc-0123456789ab",
    };
    writeSemanticAgentDocument(root, current);
    writeSemanticAgentDocument(root, historical);

    expect(readCodecSemanticDocuments(root, new Set([GENERATION]))).toEqual([current]);
    expect(readCodecSemanticDocuments(root, new Set())).toEqual([]);
    expect(readCodecSemanticDocuments(root)).toHaveLength(2);
  });

  test("isolates malformed selected documents and reads replacements on the next scene", () => {
    const root = fixtureRoot();
    writeSemanticAgentDocument(root, accepted());
    const brokenGeneration = "gen_01922e33-7abd-7def-8abc-0123456789ab";
    writeFileSync(join(semanticPaths(root).agents, `${brokenGeneration}.json`), "{");
    const requested = new Set([brokenGeneration, GENERATION, "../invalid"]);

    expect(readCodecSemanticDocuments(root, requested)).toEqual([accepted()]);
    writeSemanticAgentDocument(root, unavailable());
    expect(readCodecSemanticDocuments(root, requested)).toEqual([unavailable()]);
  });

  test("rejects a selected document whose generation differs from its filename", () => {
    const root = fixtureRoot();
    const current = accepted();
    writeSemanticAgentDocument(root, current);
    writeFileSync(
      join(semanticPaths(root).agents, `${OTHER_GENERATION}.json`),
      JSON.stringify(current),
    );

    expect(readCodecSemanticDocuments(root, new Set([GENERATION, OTHER_GENERATION]))).toEqual([
      current,
    ]);
    expect(readCodecSemanticDocuments(root, new Set([OTHER_GENERATION]))).toEqual([]);
  });

  test.each([
    ["source", "2026-99-22T19:59:00.000Z"],
    ["source", "2026-02-30T19:59:00.000Z"],
    ["generated", "2026-99-22T19:59:05.000Z"],
    ["generated", "2026-02-30T19:59:05.000Z"],
    ["source", "2026-08-22T20:00:00.001Z"],
    ["generated", "2026-08-22T20:00:00.001Z"],
  ])("isolates an unusable %s timestamp (%s) from healthy panels", (field, timestamp) => {
    const root = fixtureRoot();
    writeSemanticAgentDocument(root, accepted());
    const broken = {
      ...accepted(),
      instance_id: "inst_broken",
      generation_id: OTHER_GENERATION,
    };
    if (field === "source") broken.source.observed_through_ts = timestamp;
    else broken.generated_at = timestamp;
    writeFileSync(
      join(semanticPaths(root).agents, `${OTHER_GENERATION}.json`),
      JSON.stringify(broken),
    );
    const projected = scene(panel({ instance_id: "inst_broken" }));
    projected.panels.push(panel());
    const events = [
      {
        ...source(OTHER_GENERATION)[0]!,
        event_id: "evt_01922e33-7abd-7def-8abc-0123456789ab",
        instance_id: "inst_broken",
      },
      ...source(),
    ];

    expect(applySemanticReadModel(projected, events, root, new Date(NOW))).toBe(1);
    expect(codecSemantic(projected.panels[0]!)).toBeUndefined();
    expect(projected.panels[0]?.focus_bubble).toBeUndefined();
    expect(projected.panels[0]?.expression.value).toBe("neutral");
    expect(codecSemantic(projected.panels[1]!)?.state).toBe("current");
    expect(projected.panels[1]?.focus_bubble?.value.text).toBe("Building the semantic reader");
  });

  test("ignores semantic meaning when the scene clock is invalid", () => {
    const root = fixtureRoot();
    writeSemanticAgentDocument(root, accepted());
    const projected = scene(panel());

    expect(applySemanticReadModel(projected, source(), root, new Date(Number.NaN))).toBe(0);
    expect(codecSemantic(projected.panels[0]!)).toBeUndefined();
    expect(projected.panels[0]?.focus_bubble).toBeUndefined();
  });

  test("fills only low-information presentation channels and exposes provenance", () => {
    const root = fixtureRoot();
    writeSemanticAgentDocument(root, accepted());
    const projected = scene(panel());
    expect(applySemanticReadModel(projected, source(), root, new Date(NOW))).toBe(1);
    expect(projected.panels[0]?.focus_bubble).toMatchObject({
      value: { text: "Building the semantic reader", basis: "inferred" },
      provenance: "inferred",
      confidence: "high",
    });
    expect(projected.panels[0]?.expression).toMatchObject({
      value: "weighing",
      provenance: "inferred",
      confidence: "medium",
      evidence_event_ids: [EVENT],
    });
    expect(codecSemantic(projected.panels[0]!)).toMatchObject({
      state: "current",
      reader: { configured_model: "gpt-5.6-luna", model_attestation: "requested-only" },
      summary: { basis: "model-synthesis" },
      expression_cue: { value: "weighing", basis: "model-synthesis" },
      monologue: { value: "Can I fit this whole scene on one card?", evidence_event_ids: [EVENT] },
      next_step: { basis: "prediction", confidence: "low" },
      usage: {
        source: "native",
        tokens: { input_tokens: { value: 1200 }, output_tokens: { value: 48 } },
      },
    });
    expect(codecEvidenceReceiptRows(projected.panels[0]!)).toContainEqual(
      expect.objectContaining({
        channel: "expression cue",
        value: "weighing",
        provenance: "inferred",
        confidence: "medium",
        evidence_event_ids: [EVENT],
      }),
    );
  });

  test("joins a native panel id to its canonical semantic instance", () => {
    const root = fixtureRoot();
    writeSemanticAgentDocument(root, accepted());
    const projected = scene(panel({ instance_id: "native_fixture" }));

    expect(
      applySemanticReadModel(
        projected,
        source(),
        root,
        new Date(NOW),
        new Map([["native_fixture", "inst_fixture"]]),
      ),
    ).toBe(1);
    expect(codecSemantic(projected.panels[0]!)).toMatchObject({
      state: "current",
      headline: { value: "Building the semantic reader" },
    });
  });

  test("falls back to semantic phase when the reader abstains from an expression cue", () => {
    const root = fixtureRoot();
    const document = accepted();
    delete (document.meaning as { expression_cue?: unknown }).expression_cue;
    writeSemanticAgentDocument(root, document);
    const projected = scene(panel());
    expect(applySemanticReadModel(projected, source(), root, new Date(NOW))).toBe(1);
    expect(projected.panels[0]?.expression.value).toBe("building");
  });

  test("preserves results without promoting inactive panels to inferred live work", () => {
    const root = fixtureRoot();
    const document = accepted();
    writeSemanticAgentDocument(root, {
      ...document,
      meaning: {
        ...document.meaning,
        recent_result: { ...document.meaning.headline, value: "Three tests passed." },
      },
    });
    const idle = panel();
    idle.activity.value = "idle";
    const waiting = panel();
    waiting.activity.value = "needs-input";
    const stale = panel();
    stale.presence.value = "unknown";
    const blocked = panel();
    blocked.lifecycle.value = "blocked";
    const done = panel();
    done.lifecycle.value = "done";
    for (const agent of [idle, waiting, stale, blocked, done]) {
      expect(applySemanticReadModel(scene(agent), source(), root, new Date(NOW))).toBe(1);
      expect(agent.expression.value).toBe("neutral");
      expect(agent.focus_bubble).toBeUndefined();
      expect(agent.semantic?.recent_result?.value).toBe("Three tests passed.");
      expect(agent.semantic?.usage).toBeDefined();
      expect(agent.semantic?.headline).toBeUndefined();
      expect(agent.semantic?.summary).toBeUndefined();
      expect(agent.semantic?.phase).toBeUndefined();
      expect(agent.semantic?.expression_cue).toBeUndefined();
      expect(agent.semantic?.monologue).toBeUndefined();
      expect(agent.semantic?.next_step).toBeUndefined();
    }
  });

  test("a reader finishing after a change of turn or task cannot revive the previous plan", () => {
    const root = fixtureRoot();
    writeSemanticAgentDocument(root, accepted());
    for (const event_type of ["turn.started", "coord.task_changed"] as const) {
      const agent = panel();
      const events = [
        ...source(),
        { ...source()[0]!, event_type, event_id: "new", ts: "2026-08-22T19:59:03.000Z" },
      ];
      expect(applySemanticReadModel(scene(agent), events, root, new Date(NOW))).toBe(1);
      expect(agent.expression.value).toBe("neutral");
      expect(agent.focus_bubble).toBeUndefined();
      expect(agent.semantic?.monologue).toBeUndefined();
      expect(agent.semantic?.next_step).toBeUndefined();
    }
  });

  test("never overwrites an event-backed focus bubble or expression", () => {
    const root = fixtureRoot();
    writeSemanticAgentDocument(root, accepted());
    const projected = scene(
      panel({
        expression: {
          value: "investigating",
          provenance: "event",
          confidence: "high",
          observed_at: NOW,
        },
        focus_bubble: {
          value: { text: "Inspect the live event", basis: "event-backed" },
          provenance: "event",
          confidence: "high",
          observed_at: NOW,
        },
      }),
    );
    expect(applySemanticReadModel(projected, source(), root, new Date(NOW))).toBe(1);
    expect(projected.panels[0]?.focus_bubble?.value.text).toBe("Inspect the live event");
    expect(projected.panels[0]?.expression.value).toBe("investigating");
  });

  test("removes expired meaning while keeping a visible stale reader receipt", () => {
    const root = fixtureRoot();
    writeSemanticAgentDocument(root, accepted("2026-08-22T19:00:00.000Z"));
    const projected = scene(panel());
    expect(applySemanticReadModel(projected, source(), root, new Date(NOW))).toBe(1);
    expect(projected.panels[0]?.focus_bubble).toBeUndefined();
    expect(projected.panels[0]?.expression.value).toBe("neutral");
    expect(codecSemantic(projected.panels[0]!)).toMatchObject({ state: "stale" });
    expect(codecSemantic(projected.panels[0]!)?.headline).toBeUndefined();
  });

  test("expires live meaning at its exact boundary", () => {
    const root = fixtureRoot();
    writeSemanticAgentDocument(root, accepted("2026-08-22T19:55:00.000Z"));
    const projected = scene(panel());

    expect(applySemanticReadModel(projected, source(), root, new Date(NOW))).toBe(1);
    expect(codecSemantic(projected.panels[0]!)?.state).toBe("stale");
    expect(projected.panels[0]?.focus_bubble).toBeUndefined();
  });

  test("retains terminal meaning for its longer window and expires at the boundary", () => {
    const root = fixtureRoot();
    writeSemanticAgentDocument(root, accepted("2026-08-22T19:30:00.000Z"));
    const terminal = () =>
      scene(
        panel({
          ledger_state: {
            value: "terminal",
            provenance: "event",
            confidence: "high",
            observed_at: NOW,
          },
        }),
      );
    const before = terminal();
    applySemanticReadModel(before, source(), root, new Date(Date.parse(NOW) - 1));
    expect(codecSemantic(before.panels[0]!)?.state).toBe("current");

    const expired = terminal();
    applySemanticReadModel(expired, source(), root, new Date(NOW));
    expect(codecSemantic(expired.panels[0]!)?.state).toBe("stale");
    expect(expired.panels[0]?.focus_bubble).toBeUndefined();
  });

  test("shows an unavailable reader receipt without fabricating meaning", () => {
    const root = fixtureRoot();
    writeSemanticAgentDocument(root, unavailable());
    const projected = scene(panel());
    expect(applySemanticReadModel(projected, source(), root, new Date(NOW))).toBe(1);
    expect(projected.panels[0]?.focus_bubble).toBeUndefined();
    expect(codecSemantic(projected.panels[0]!)).toMatchObject({
      state: "unavailable",
      reader_outcome: "unavailable",
      reader: { configured_model: "gpt-5.6-luna" },
      receipt: { reason_code: "authentication_unavailable" },
    });
    expect(codecSemantic(projected.panels[0]!)?.summary).toBeUndefined();
  });

  test("ignores a semantic document from a different generation", () => {
    const root = fixtureRoot();
    writeSemanticAgentDocument(root, accepted());
    const projected = scene(panel());
    expect(
      applySemanticReadModel(
        projected,
        source("gen_01922e33-7abd-7def-8abc-0123456789ab"),
        root,
        new Date(NOW),
      ),
    ).toBe(0);
    expect(codecSemantic(projected.panels[0]!)).toBeUndefined();
  });
});
