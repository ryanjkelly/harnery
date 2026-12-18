import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeDir } from "../../../tests/helpers/remove-dir.ts";
import { type SemanticAdapter, semanticFallbackReaders } from "./adapters.ts";
import type { SemanticConfiguredModel, SemanticEvidenceV1, SemanticHarness } from "./contract.ts";
import { SEMANTIC_PROMPT_CONTRACT_VERSION } from "./contract.ts";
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
import { semanticReaderRequestId } from "./validate.ts";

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

function reply(source: SemanticEvidenceV1) {
  return {
    request_id: semanticReaderRequestId(source),
    meaning: {
      headline: {
        value: "Verifying semantic reading",
        basis: "model-synthesis",
        confidence: "high",
        evidence_event_ids: [2],
      },
      summary: {
        value: "The agent is testing the semantic read-model contract.",
        basis: "model-synthesis",
        confidence: "high",
        evidence_event_ids: [1, 2],
      },
      phase: {
        value: "verifying",
        basis: "model-synthesis",
        confidence: "high",
        evidence_event_ids: [2],
      },
      expression_cue: {
        value: "verifying",
        basis: "model-synthesis",
        confidence: "medium",
        evidence_event_ids: [2],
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
      changed.source.observed_through_ts = new Date(Date.parse(NOW) + 300_000).toISOString();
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
      changed.source = {
        ...other.source,
        observed_through_ts: new Date(Date.parse(NOW) + 300_000).toISOString(),
      };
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
      const original = reply(firstEvidence);
      const adapters = fakeAdapters(firstEvidence, calls, {
        ...original,
        meaning: {
          ...original.meaning,
          monologue: { ...original.meaning.headline, value: "One test for that edge case." },
        },
      });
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
      const earlier = {
        generated_at: NOW,
        observed_through_ts: NOW,
        field: { value: "One test for that edge case.", evidence_event_ids: [EVENT_TWO] },
      };
      expect(inspectSemanticDocument(root, GENERATION)).toMatchObject({
        previous_monologue: earlier,
      });
      for (const [digest, minutes] of [
        ["c", 2],
        ["d", 5],
      ] as const) {
        await runSemanticOnce({
          coordRoot: root,
          evidence: [evidence(digest)],
          adapters,
          now: () => new Date(Date.parse(NOW) + minutes * 60_000),
        });
        const latest = inspectSemanticDocument(root, GENERATION);
        if (minutes === 2) expect(latest).toMatchObject({ previous_monologue: earlier });
        else expect(latest).not.toHaveProperty("previous_monologue");
      }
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
        prompt_contract_version: SEMANTIC_PROMPT_CONTRACT_VERSION,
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

describe("adaptive reader admission", () => {
  test("skips a tight subscription, then reuses the backup cache after primary recovery", async () => {
    const root = fixtureRoot();
    try {
      const source = evidence();
      setBackups(root, ["claude-code"]);
      const calls = { count: 0 };
      const input = {
        coordRoot: root,
        evidence: [source],
        adapters: fakeAdapters(source, calls),
        now: () => new Date(NOW),
      };
      const result = await runSemanticOnce({
        ...input,
        readerTight: (_, reader) => reader.harness === "codex",
      });
      expect(result.outcomes[0]).toMatchObject({
        reader_harness: "claude-code",
        action: "accepted",
      });
      expect(readSemanticManifest(root)?.budget).toMatchObject({ limit: 60, eligible_readers: 1 });
      expect(readSemanticManifest(root)?.adapter_resolutions.codex?.reason_code).toBe(
        "subscription_low",
      );
      rmSync(join(semanticPaths(root).agents, `${GENERATION}.json`));
      const replay = await runSemanticOnce(input);
      expect(replay).toMatchObject({ cache_hits: 1, model_calls: 0 });
      expect(calls.count).toBe(1);
      expect(inspectSemanticDocument(root, GENERATION)?.reader.harness).toBe("claude-code");
    } finally {
      removeDir(root);
    }
  });

  test("saves the last slots for priority events and starts the first error immediately", async () => {
    const root = fixtureRoot();
    try {
      const run = (source: SemanticEvidenceV1) =>
        runSemanticOnce({
          coordRoot: root,
          evidence: [source],
          adapters: fakeAdapters(source, { count: 0 }),
          now: () => new Date(NOW),
        });
      await run(evidence());
      const state = readSemanticManifest(root)!;
      state.call_history = Array.from({ length: 48 }, () => ({ ...state.call_history[0]! }));
      writeSemanticManifest(root, state);
      expect((await run(evidence("b"))).model_calls).toBe(0);
      expect(inspectSemanticDocument(root, GENERATION)?.receipt).toMatchObject({
        reason_code: "priority_reserve",
      });
      const failed = {
        ...evidence("c"),
        attention: { kind: "error" as const, event_id: EVENT_ONE, observed_at: NOW },
      };
      expect((await run(failed)).model_calls).toBe(1);
      expect(readSemanticManifest(root)?.call_history.at(-1)).toMatchObject({
        priority: true,
        attention_kind: "error",
      });
      expect(
        (await run({ ...failed, evidence_digest: evidence("d").evidence_digest })).model_calls,
      ).toBe(0);
    } finally {
      removeDir(root);
    }
  });

  test("switches at the per-reader limit and keeps the shared cap", async () => {
    const root = fixtureRoot();
    try {
      const source = evidence();
      setBackups(root, ["cursor", "claude-code"]);
      const run = (item: SemanticEvidenceV1) =>
        runSemanticOnce({
          coordRoot: root,
          evidence: [item],
          adapters: fakeAdapters(item, { count: 0 }),
          now: () => new Date(NOW),
        });
      await run(source);
      const state = readSemanticManifest(root)!;
      state.call_history = Array.from({ length: 120 }, (_, i) => ({
        generation_id: `gen_prior${i}`,
        started_at: NOW,
        reader_harness: "codex" as const,
      }));
      writeSemanticManifest(root, state);
      const result = await run(evidence("b"));
      expect(result.model_calls).toBe(1);
      expect(result.outcomes[0]).toMatchObject({ reader_harness: "cursor", action: "accepted" });
      expect(readSemanticManifest(root)?.budget?.limit).toBe(240);
    } finally {
      removeDir(root);
    }
  });

  test("withholds requests when every approved reader has low quota", async () => {
    const root = fixtureRoot();
    try {
      const source = evidence();
      const result = await runSemanticOnce({
        coordRoot: root,
        evidence: [source],
        adapters: fakeAdapters(source, { count: 0 }),
        readerTight: () => true,
        now: () => new Date(NOW),
      });
      expect(result.model_calls).toBe(0);
      expect(readSemanticManifest(root)?.budget?.limit).toBe(0);
      expect(inspectSemanticDocument(root, GENERATION)?.receipt).toMatchObject({
        reason_code: "subscription_low",
      });
    } finally {
      removeDir(root);
    }
  });
});

test("never spends a call on expired live evidence but retains recent terminal results", async () => {
  const root = fixtureRoot();
  try {
    const source = evidence();
    const calls = { count: 0 };
    const run = (item: SemanticEvidenceV1, age: number) =>
      runSemanticOnce({
        coordRoot: root,
        evidence: [item],
        adapters: fakeAdapters(item, calls),
        now: () => new Date(Date.parse(NOW) + age),
      });
    expect((await run(source, 300_000)).model_calls).toBe(0);
    const terminal = { ...source, recent: [{ ...source.recent[0]!, kind: "terminal" as const }] };
    expect((await run(terminal, 300_000)).model_calls).toBe(1);
    expect((await run(terminal, 1_800_000)).evidence_count).toBe(0);
    expect(calls.count).toBe(1);
  } finally {
    removeDir(root);
  }
});

test("the live reader pauses between sessions so later events can change the queue", async () => {
  const root = fixtureRoot();
  try {
    const first = evidence();
    const next = { ...evidence("b"), generation_id: `${GENERATION.slice(0, -1)}c` };
    const report = await runSemanticOnce({
      coordRoot: root,
      evidence: [first, next],
      adapters: fakeAdapters(first, { count: 0 }),
      now: () => new Date(NOW),
      yieldAfterReading: true,
    });
    expect(report.model_calls).toBe(1);
    expect(readSemanticManifest(root)?.pending.map((p) => p.generation_id)).toEqual([
      next.generation_id,
    ]);
  } finally {
    removeDir(root);
  }
});

function failingEvidence(label = "Unknown option (exit 1)"): SemanticEvidenceV1 {
  const source = evidence();
  const failure = {
    kind: "error" as const,
    event_id: EVENT_TWO,
    observed_at: NOW,
    label,
    outcome: "unresolved",
  };
  return { ...source, attention: failure, recent: [failure] };
}

test("counts the first cited reason at completion once, even through cache replay, and releases the priority slot", async () => {
  const root = fixtureRoot();
  try {
    const source = failingEvidence();
    const output = reply(source);
    output.meaning.summary.value = "Unknown option (exit 1)";
    let ms = Date.parse(NOW) + 3_000;
    const adapters = fakeAdapters(source, { count: 0 }, output);
    const invoke = adapters.codex.invoke;
    adapters.codex.invoke = async (...args) => {
      ms += 8_000;
      return invoke(...args);
    };
    const input = { coordRoot: root, evidence: [source], adapters, now: () => new Date(ms) };
    const first = await runSemanticOnce(input);
    expect(first.outcomes[0]?.action).toBe("accepted");
    expect(first.quality).toMatchObject({
      failures_observed: 1,
      failures_explained: 1,
      missing_reason: 0,
      explanation_ms: [11000],
      current_summaries: 1,
    });
    expect((await runSemanticOnce(input)).quality).toMatchObject({
      failures_observed: 0,
      failures_explained: 0,
      explanation_ms: [],
    });
    rmSync(join(semanticPaths(root).agents, `${GENERATION}.json`));
    expect(await runSemanticOnce(input)).toMatchObject({
      cache_hits: 1,
      model_calls: 0,
      quality: { failures_observed: 0, failures_explained: 0 },
    });
    const busy = { ...source, evidence_digest: evidence("b").evidence_digest };
    await runSemanticOnce({ ...input, evidence: [busy] });
    expect(readSemanticManifest(root)?.pending[0]?.band).toBe(2);
    const retry = {
      kind: "recovery" as const,
      event_id: EVENT_ONE,
      observed_at: new Date(ms).toISOString(),
      outcome: "retry_succeeded",
      label: "Retry succeeded",
    };
    const recovered = {
      ...busy,
      attention: undefined,
      source: { ...busy.source, observed_through_ts: retry.observed_at },
      recent: [{ ...source.attention!, outcome: "recovered" }, retry],
      evidence_digest: evidence("c").evidence_digest,
    };
    const result = await runSemanticOnce({ ...input, evidence: [recovered] });
    expect(result.quality).toMatchObject({
      failures_observed: 0,
      failures_explained: 0,
      failures_recovered: 1,
      stale_summaries: 1,
    });
    expect(
      (await runSemanticOnce({ ...input, evidence: [recovered] })).quality?.failures_recovered,
    ).toBe(0);
    expect(JSON.stringify(readSemanticManifest(root)?.incidents)).not.toContain("Unknown option");
  } finally {
    removeDir(root);
  }
});

test("honest gaps release the priority slot without improving the diagnosis count", async () => {
  for (const label of [
    "Only an exit code was reported (exit 144)",
    "No error details were reported",
    "Error details were not recognized (exit 1)",
  ]) {
    const root = fixtureRoot();
    try {
      const source = failingEvidence(label);
      const output = reply(source);
      output.meaning.summary.value = label;
      const input = {
        coordRoot: root,
        evidence: [source],
        adapters: fakeAdapters(source, { count: 0 }, output),
        now: () => new Date(NOW),
      };
      expect((await runSemanticOnce(input)).quality).toMatchObject({
        failures_observed: 1,
        missing_reason: 1,
        failures_explained: 0,
      });
      expect(readSemanticManifest(root)?.incidents?.[0]).toMatchObject({
        cited: true,
        specific: false,
      });
      expect((await runSemanticOnce(input)).model_calls).toBe(0);
    } finally {
      removeDir(root);
    }
  }
});

test("a generic exit code, an unrelated accepted summary and a rejected claim are not diagnoses", async () => {
  for (const mode of ["generic", "unrelated", "rejected"]) {
    const root = fixtureRoot();
    try {
      const source =
        mode === "generic" ? failingEvidence("Command failed (exit 1)") : failingEvidence();
      const output = reply(source);
      if (mode === "generic") output.meaning.summary.value = "Command failed (exit 1)";
      if (mode === "rejected")
        output.meaning.summary.value = "Unknown option (exit 1). Deployment completed.";
      const result = await runSemanticOnce({
        coordRoot: root,
        evidence: [source],
        adapters: fakeAdapters(source, { count: 0 }, output),
        now: () => new Date(NOW),
      });
      expect(result.outcomes[0]?.action).toBe(mode === "rejected" ? "invalid" : "accepted");
      expect(result.quality).toMatchObject({
        failures_observed: 1,
        failures_explained: 0,
        missing_reason: mode === "generic" ? 1 : 0,
        explanation_ms: [],
      });
      if (mode === "rejected")
        expect(result.outcomes[0]?.invalid_reason_codes).toContain("unsupported_claim");
    } finally {
      removeDir(root);
    }
  }
});

test("a rejected diagnosis gets one paced retry before quiet evidence expires", async () => {
  const root = fixtureRoot();
  try {
    const source = failingEvidence();
    const adapters = fakeAdapters(source, { count: 0 }, {});
    const run = (age: number) =>
      runSemanticOnce({
        coordRoot: root,
        evidence: [source],
        adapters,
        now: () => new Date(Date.parse(NOW) + age),
      });
    expect((await run(0)).model_calls).toBe(1);
    expect(readSemanticManifest(root)?.pending).toHaveLength(1);
    expect((await run(119999)).model_calls).toBe(0);
    expect((await run(120000)).model_calls).toBe(1);
    expect(readSemanticManifest(root)?.pending).toHaveLength(0);
    expect((await run(240000)).model_calls).toBe(0);
    expect((await run(300000)).model_calls).toBe(0);
  } finally {
    removeDir(root);
  }
});
