import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeDir } from "../../../tests/helpers/remove-dir.ts";
import { type SemanticAdapter, semanticFallbackReaders } from "./adapters.ts";
import type {
  SemanticConfiguredModel,
  SemanticEvidenceV1,
  SemanticHarness,
  SemanticModelReplyV2,
} from "./contract.ts";
import { runSemanticOnce } from "./once.ts";
import { listSemanticReviewCandidates } from "./review.ts";
import {
  inspectSemanticDocument,
  readSemanticManifest,
  semanticPaths,
  writeSemanticManifest,
} from "./storage.ts";
import {
  aggregateSemanticUsage,
  estimateVisibleSemanticUsage,
  unreportedSemanticUsage,
} from "./usage.ts";

const EVENT_ONE = "evt_01922e33-7abc-7def-8abc-0123456789ab";
const EVENT_TWO = "evt_01922e33-7abd-7def-8abc-0123456789ab";
const GENERATION = "gen_01922e33-7abc-7def-8abc-0123456789ab";
const NOW = "2026-08-22T20:00:00.000Z";

function evidence(digestChar = "a"): SemanticEvidenceV1 {
  return {
    schema_version: 1,
    evidence_contract_version: 1,
    instance_id: "inst_fixture",
    generation_id: GENERATION,
    source_harness: "codex",
    source: {
      ledger_genesis_id: "gex_fixture",
      observed_through_event_id: EVENT_TWO,
      observed_through_ts: NOW,
    },
    task: { value: "Implement semantic reading", event_id: EVENT_ONE },
    operation: { category: "test", label: "Testing", event_id: EVENT_TWO },
    waits: [],
    recent: [
      {
        kind: "progress",
        event_id: EVENT_TWO,
        observed_at: NOW,
        label: "Tests observed",
        outcome: "succeeded",
      },
    ],
    evidence_event_ids: [EVENT_ONE, EVENT_TWO],
    evidence_digest: `sha256:${digestChar.repeat(64)}`,
  };
}

function reply(source: SemanticEvidenceV1): SemanticModelReplyV2 {
  return {
    schema_version: 2,
    generation_id: source.generation_id,
    evidence_digest: source.evidence_digest,
    meaning: {
      headline: {
        value: "Verifying semantic reading",
        basis: "model-synthesis",
        confidence: "high",
        evidence_event_ids: [EVENT_TWO],
      },
      summary: {
        value: "The agent is testing the semantic read-model contract.",
        basis: "model-synthesis",
        confidence: "high",
        evidence_event_ids: [EVENT_ONE, EVENT_TWO],
      },
      phase: {
        value: "verifying",
        basis: "model-synthesis",
        confidence: "high",
        evidence_event_ids: [EVENT_TWO],
      },
      expression_cue: {
        value: "verifying",
        basis: "model-synthesis",
        confidence: "medium",
        evidence_event_ids: [EVENT_TWO],
      },
    },
  };
}

function fakeAdapters(
  source: SemanticEvidenceV1,
  calls: { count: number },
  output: unknown = reply(source),
): Record<SemanticHarness, SemanticAdapter> {
  const configured: Record<SemanticHarness, SemanticConfiguredModel> = {
    "claude-code": "haiku-4.5",
    codex: "gpt-5.6-luna",
    cursor: "composer-2.5",
    antigravity: "gemini-4-hydrogen",
  };
  const model: Record<SemanticHarness, string> = {
    "claude-code": "claude-haiku-4-5-20251001",
    codex: "gpt-5.6-luna",
    cursor: "composer-2.5",
    antigravity: "gemini-4-hydrogen",
  };
  return Object.fromEntries(
    (["claude-code", "codex", "cursor", "antigravity"] as const).map((harness) => {
      const adapter: SemanticAdapter = {
        route: {
          harness,
          binary: "fixture",
          configured_model: configured[harness],
          invocation_model_id: model[harness],
        },
        discover(now = () => new Date(NOW)) {
          return {
            harness,
            configured_model: configured[harness],
            resolved_model_id: model[harness],
            model_attestation: "requested-only",
            available: true,
            discovered_at: now().toISOString(),
          };
        },
        async invoke() {
          calls.count += 1;
          const text = JSON.stringify(output);
          return {
            ok: true,
            text,
            resolved_model_id: model[harness],
            model_attestation: "requested-only",
            duration_ms: 5,
            output_bytes: Buffer.byteLength(text),
            usage: estimateVisibleSemanticUsage("fixture prompt", text),
          };
        },
      };
      return [harness, adapter];
    }),
  ) as Record<SemanticHarness, SemanticAdapter>;
}

function fixtureRoot(): string {
  return mkdtempSync(join(tmpdir(), "harnery-semantic-once-"));
}

function setBackups(root: string, fallbackReaders: string[], file = "config.local.jsonc") {
  mkdirSync(join(root, ".harnery"), { recursive: true });
  writeFileSync(join(root, ".harnery", file), JSON.stringify({ semantic: { fallbackReaders } }));
}

describe("semantic reader fallback", () => {
  test("only local approval enables backups, in order, with no arbitrary models", () => {
    const root = fixtureRoot();
    try {
      setBackups(root, ["cursor"], "config.jsonc");
      expect(semanticFallbackReaders(root)).toEqual([]);
      setBackups(root, ["cursor", "unknown"]);
      expect(semanticFallbackReaders(root)).toEqual([]);
      setBackups(root, ["cursor", "codex", "cursor"]);
      expect(semanticFallbackReaders(root)).toEqual(["cursor", "codex"]);
    } finally {
      removeDir(root);
    }
  });

  test("a provider limit uses the same evidence once per reader and accounts for both attempts", async () => {
    const root = fixtureRoot();
    try {
      const source = evidence();
      setBackups(root, ["claude-code", "codex", "antigravity"]);
      const adapters = fakeAdapters(source, { count: 0 });
      const requests: string[] = [];
      adapters.codex.invoke = async (prompt) => {
        requests.push(prompt);
        return {
          ok: false,
          reason_code: "model_unavailable",
          rate_limited: true,
          duration_ms: 2,
          usage: unreportedSemanticUsage(),
        };
      };
      const backup = adapters["claude-code"].invoke;
      adapters["claude-code"].invoke = async (prompt) => {
        requests.push(prompt);
        return backup(prompt);
      };
      const input = { coordRoot: root, evidence: [source], adapters, now: () => new Date(NOW) };
      const report = await runSemanticOnce(input);
      expect(requests).toHaveLength(2);
      expect(requests[0]).toEqual(requests[1]);
      expect(report.model_calls).toBe(2);
      expect(report.outcomes.map((o) => [o.source_harness, o.reader_harness, o.action])).toEqual([
        ["codex", "codex", "unavailable"],
        ["codex", "claude-code", "accepted"],
      ]);
      expect(
        aggregateSemanticUsage(report.outcomes).breakdowns.map((row) => [
          row.harness,
          row.call_count,
        ]),
      ).toEqual([
        ["claude-code", 1],
        ["codex", 1],
      ]);
      expect(inspectSemanticDocument(root, GENERATION)).toMatchObject({
        source: { harness: "codex" },
        reader: { harness: "claude-code", configured_model: "haiku-4.5" },
      });
      const manifest = readSemanticManifest(root)!;
      expect(manifest.call_history.map((c) => c.reader_harness)).toEqual(["codex", "claude-code"]);
      expect(manifest.adapter_resolutions.codex?.available).toBe(false);
      expect(manifest.adapter_resolutions["claude-code"]?.available).toBe(true);
      rmSync(join(semanticPaths(root).agents, `${GENERATION}.json`));
      expect(await runSemanticOnce(input)).toMatchObject({ model_calls: 0, cache_hits: 1 });
      const changed = evidence("b");
      const recovered = await runSemanticOnce({
        ...input,
        evidence: [changed],
        adapters: fakeAdapters(changed, { count: 0 }),
        now: () => new Date(Date.parse(NOW) + 300_001),
      });
      expect(recovered.outcomes[0]).toMatchObject({ reader_harness: "codex", action: "accepted" });
    } finally {
      removeDir(root);
    }
  });

  test("a signed-out route costs no calls, and a failing backup cools down independently", async () => {
    const root = fixtureRoot();
    try {
      const source = evidence();
      const adapters = fakeAdapters(source, { count: 0 });
      const original = adapters.codex.discover();
      adapters.codex.discover = () => ({
        ...original,
        available: false,
        reason_code: "authentication_unavailable",
      });
      adapters.cursor.invoke = async () => ({
        ok: false,
        reason_code: "authentication_unavailable",
        duration_ms: 1,
        usage: unreportedSemanticUsage(),
      });
      setBackups(root, ["cursor", "cursor", "antigravity"]);
      const report = await runSemanticOnce({
        coordRoot: root,
        evidence: [source],
        adapters,
        now: () => new Date(NOW),
      });
      expect(report.model_calls).toBe(2);
      expect(report.outcomes.map((o) => o.reader_harness)).toEqual(["cursor", "antigravity"]);
      expect(readSemanticManifest(root)?.adapter_resolutions.cursor?.available).toBe(false);
      expect(inspectSemanticDocument(root, GENERATION)?.reader.harness).toBe("antigravity");
    } finally {
      removeDir(root);
    }
  });

  for (const scenario of [
    "cap",
    "stop",
    "mismatch",
    "invalid",
    "all unavailable",
    "healthy",
  ] as const) {
    test(`fallback respects ${scenario}`, async () => {
      const root = fixtureRoot();
      try {
        const source = evidence();
        const adapters = fakeAdapters(
          source,
          { count: 0 },
          scenario === "invalid" ? {} : reply(source),
        );
        setBackups(root, ["cursor", "codex"]);
        const failure: SemanticAdapter["invoke"] = async () => ({
          ok: false,
          reason_code: scenario === "mismatch" ? "model_mismatch" : "model_unavailable",
          duration_ms: 1,
          usage: unreportedSemanticUsage(),
        });
        if (scenario !== "invalid" && scenario !== "healthy") adapters.codex.invoke = failure;
        if (scenario === "all unavailable") adapters.cursor.invoke = failure;
        let checks = 0;
        const report = await runSemanticOnce({
          coordRoot: root,
          evidence: [source],
          adapters,
          now: () => new Date(NOW),
          callsPerHour: scenario === "cap" ? 1 : 120,
          shouldStop: () => scenario === "stop" && ++checks > 1,
        });
        expect(report.model_calls).toBe(scenario === "all unavailable" ? 2 : 1);
        expect(readSemanticManifest(root)?.call_history).toHaveLength(report.model_calls);
        expect(inspectSemanticDocument(root, GENERATION)?.reader_outcome).toBe(
          scenario === "cap"
            ? "deferred"
            : scenario === "invalid"
              ? "invalid"
              : scenario === "healthy"
                ? "accepted"
                : "unavailable",
        );
      } finally {
        removeDir(root);
      }
    });
  }
});

describe("semantic once", () => {
  test("a failed login pauses one route across sessions and passes, then recovers", async () => {
    const root = fixtureRoot();
    const source = evidence();
    const other = {
      ...source,
      generation_id: `${GENERATION.slice(0, -1)}c`,
      source_harness: "claude-code" as const,
    };
    const sibling = { ...other, generation_id: `${GENERATION.slice(0, -1)}d` };
    const calls = { count: 0 };
    const adapters = fakeAdapters(source, calls);
    adapters["claude-code"].invoke = async () => ({
      ok: false,
      reason_code: "authentication_unavailable",
      duration_ms: 1,
      usage: unreportedSemanticUsage(),
    });
    const input = {
      coordRoot: root,
      evidence: [other, sibling, source],
      adapters,
      now: () => new Date(NOW),
    };
    try {
      const result = await runSemanticOnce(input);
      expect(result.model_calls).toBe(2);
      expect(inspectSemanticDocument(root, GENERATION)?.reader_outcome).toBe("accepted");
      expect(readSemanticManifest(root)?.adapter_resolutions["claude-code"]).toMatchObject({
        available: false,
        reason_code: "authentication_unavailable",
      });
      expect(inspectSemanticDocument(root, sibling.generation_id)).toMatchObject({
        reader_outcome: "unavailable",
        receipt: { reason_code: "authentication_unavailable" },
      });
      const changed = { ...other, evidence_digest: evidence("b").evidence_digest };
      expect((await runSemanticOnce({ ...input, evidence: [source, changed] })).model_calls).toBe(
        0,
      );
      const recovered = await runSemanticOnce({
        ...input,
        evidence: [source, changed],
        adapters: fakeAdapters(changed, calls),
        now: () => new Date(Date.parse(NOW) + 300_001),
      });
      expect(recovered.model_calls).toBe(1);
      expect(inspectSemanticDocument(root, other.generation_id)?.reader_outcome).toBe("accepted");
      expect(readSemanticManifest(root)?.call_history).toHaveLength(3);
    } finally {
      removeDir(root);
    }
  });

  test("materializes one accepted document and skips an unchanged replay", async () => {
    const root = fixtureRoot();
    const source = evidence();
    const calls = { count: 0 };
    try {
      expect(semanticPaths(root).root).toBe(join(root, ".harnery", "semantic", "v2"));
      const first = await runSemanticOnce({
        coordRoot: root,
        evidence: [source],
        adapters: fakeAdapters(source, calls),
        now: () => new Date(NOW),
      });
      expect(first).toMatchObject({ model_calls: 1, cache_hits: 0 });
      expect(first.outcomes[0]?.action).toBe("accepted");
      expect(inspectSemanticDocument(root, GENERATION)).toMatchObject({
        reader_outcome: "accepted",
        receipt: { usage: { source: "estimated", scope: "visible-payload" } },
        meaning: { headline: { value: "Verifying semantic reading" } },
      });
      expect(listSemanticReviewCandidates(root)).toMatchObject([
        {
          source: { configured_model: "gpt-5.6-luna" },
          evidence: { task: "Implement semantic reading" },
          proposal: { phase: { value: "verifying" } },
        },
      ]);

      const second = await runSemanticOnce({
        coordRoot: root,
        evidence: [source],
        adapters: fakeAdapters(source, calls),
        now: () => new Date(NOW),
      });
      expect(second.outcomes[0]?.action).toBe("unchanged");
      expect(calls.count).toBe(1);
    } finally {
      removeDir(root);
    }
  });

  test("reuses the full-tuple cache after the materialized agent file disappears", async () => {
    const root = fixtureRoot();
    const source = evidence();
    const calls = { count: 0 };
    try {
      const adapters = fakeAdapters(source, calls);
      await runSemanticOnce({
        coordRoot: root,
        evidence: [source],
        adapters,
        now: () => new Date(NOW),
      });
      rmSync(join(semanticPaths(root).agents, `${GENERATION}.json`));
      const replay = await runSemanticOnce({
        coordRoot: root,
        evidence: [source],
        adapters,
        now: () => new Date(NOW),
      });
      expect(replay).toMatchObject({ model_calls: 0, cache_hits: 1 });
      expect(replay.outcomes[0]?.action).toBe("cached");
      expect(calls.count).toBe(1);
    } finally {
      removeDir(root);
    }
  });

  test("replaces old meaning with a visible deferred receipt at the hard rate cap", async () => {
    const root = fixtureRoot();
    const firstEvidence = evidence("a");
    const nextEvidence = evidence("b");
    const calls = { count: 0 };
    try {
      const adapters = fakeAdapters(firstEvidence, calls);
      await runSemanticOnce({
        coordRoot: root,
        evidence: [firstEvidence],
        adapters,
        now: () => new Date(NOW),
      });
      const manifest = readSemanticManifest(root)!;
      manifest.call_history = Array.from({ length: 120 }, () => ({
        generation_id: GENERATION,
        started_at: NOW,
      }));
      writeSemanticManifest(root, manifest);

      const report = await runSemanticOnce({
        coordRoot: root,
        evidence: [nextEvidence],
        adapters: fakeAdapters(nextEvidence, calls),
        now: () => new Date(NOW),
      });
      expect(report.outcomes[0]?.action).toBe("deferred");
      expect(inspectSemanticDocument(root, GENERATION)).toEqual(
        expect.objectContaining({
          reader_outcome: "deferred",
          receipt: { reason_code: "rate_cap", eligible_after: "2026-08-22T21:00:00.000Z" },
        }),
      );
      expect("meaning" in (inspectSemanticDocument(root, GENERATION) ?? {})).toBe(false);
      expect(calls.count).toBe(1);
    } finally {
      removeDir(root);
    }
  });

  test("preserves the rolling rate cap across a ledger epoch reset", async () => {
    const root = fixtureRoot();
    const firstEvidence = evidence("a");
    const nextEvidence: SemanticEvidenceV1 = {
      ...evidence("b"),
      source: { ...evidence("b").source, ledger_genesis_id: "gex_next" },
    };
    const calls = { count: 0 };
    try {
      await runSemanticOnce({
        coordRoot: root,
        evidence: [firstEvidence],
        adapters: fakeAdapters(firstEvidence, calls),
        now: () => new Date(NOW),
        callsPerHour: 1,
      });
      const report = await runSemanticOnce({
        coordRoot: root,
        evidence: [nextEvidence],
        adapters: fakeAdapters(nextEvidence, calls),
        now: () => new Date(Date.parse(NOW) + 60_000),
        callsPerHour: 1,
      });

      expect(report.outcomes[0]?.action).toBe("deferred");
      expect(calls.count).toBe(1);
      expect(readSemanticManifest(root)).toMatchObject({
        ledger_genesis_id: "gex_next",
        call_history: [
          {
            generation_id: GENERATION,
            started_at: NOW,
            usage: { source: "estimated", scope: "visible-payload" },
          },
        ],
      });
    } finally {
      removeDir(root);
    }
  });

  test("preserves the rolling rate cap across a prompt contract reset", async () => {
    const root = fixtureRoot();
    const firstEvidence = evidence("a");
    const nextEvidence = evidence("b");
    const calls = { count: 0 };
    try {
      await runSemanticOnce({
        coordRoot: root,
        evidence: [firstEvidence],
        adapters: fakeAdapters(firstEvidence, calls),
        now: () => new Date(NOW),
        callsPerHour: 1,
      });
      const manifest = readSemanticManifest(root)!;
      writeSemanticManifest(root, {
        ...manifest,
        prompt_contract_version: 3,
      } as unknown as typeof manifest);

      const report = await runSemanticOnce({
        coordRoot: root,
        evidence: [nextEvidence],
        adapters: fakeAdapters(nextEvidence, calls),
        now: () => new Date(Date.parse(NOW) + 60_000),
        callsPerHour: 1,
      });

      expect(report.outcomes[0]?.action).toBe("deferred");
      expect(calls.count).toBe(1);
      expect(readSemanticManifest(root)).toMatchObject({
        prompt_contract_version: 4,
        call_history: [
          {
            generation_id: GENERATION,
            started_at: NOW,
            usage: { source: "estimated", scope: "visible-payload" },
          },
        ],
      });
    } finally {
      removeDir(root);
    }
  });

  test("stores invalid output without retaining the raw reply", async () => {
    const root = fixtureRoot();
    const source = evidence();
    const calls = { count: 0 };
    try {
      const report = await runSemanticOnce({
        coordRoot: root,
        evidence: [source],
        adapters: fakeAdapters(source, calls, { unsupported: "private raw output" }),
        now: () => new Date(NOW),
      });
      expect(report.outcomes[0]?.action).toBe("invalid");
      expect(report.outcomes[0]?.invalid_reason_codes).toEqual(["schema"]);
      const stored = inspectSemanticDocument(root, GENERATION);
      expect(stored).toMatchObject({
        reader_outcome: "invalid",
        receipt: { reason_code: "invalid_output", validation_issue_codes: ["schema"] },
      });
      expect(readSemanticManifest(root)?.call_history[0]?.invalid_reason_codes).toEqual(["schema"]);
      expect(JSON.stringify(stored)).not.toContain("private raw output");
      expect(readFileSync(semanticPaths(root).manifest, "utf8")).not.toContain(
        "private raw output",
      );
    } finally {
      removeDir(root);
    }
  });

  test("stops between model calls and leaves later evidence pending", async () => {
    const root = fixtureRoot();
    const first = evidence("a");
    const second: SemanticEvidenceV1 = {
      ...evidence("b"),
      instance_id: "inst_fixture_two",
      generation_id: "gen_01922e33-7abd-7def-8abc-0123456789ab",
    };
    const calls = { count: 0 };
    let stopRequested = false;
    try {
      const adapters = fakeAdapters(first, calls);
      const invoke = adapters.codex.invoke.bind(adapters.codex);
      adapters.codex.invoke = async (...args) => {
        const result = await invoke(...args);
        stopRequested = true;
        return result;
      };
      const report = await runSemanticOnce({
        coordRoot: root,
        evidence: [first, second],
        adapters,
        now: () => new Date(NOW),
        shouldStop: () => stopRequested,
      });

      expect(report).toMatchObject({ model_calls: 1, cache_hits: 0 });
      expect(report.outcomes).toHaveLength(1);
      expect(readSemanticManifest(root)?.pending).toEqual([
        expect.objectContaining({ generation_id: second.generation_id }),
      ]);
    } finally {
      removeDir(root);
    }
  });
});
