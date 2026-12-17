import {
  createSemanticAdapters,
  type SemanticAdapter,
  type SemanticAdapterResult,
  semanticFallbackReaders,
} from "./adapters.ts";
import {
  SEMANTIC_EVIDENCE_CONTRACT_VERSION,
  SEMANTIC_LIVE_WINDOW_MS,
  SEMANTIC_PROMPT_CONTRACT_VERSION,
  type SemanticAgentReadModelV2,
  type SemanticConfiguredModel,
  type SemanticEvidenceV1,
  type SemanticHarness,
  type SemanticInvalidReasonCode,
  type SemanticUsageReceiptV1,
} from "./contract.ts";
import { buildSemanticEvidenceV1 } from "./evidence.ts";
import { semanticReaderTight } from "./headroom.ts";
import { buildSemanticPrompt, extractSemanticJson } from "./prompt.ts";
import { evidenceExpiry, measureSemanticQuality } from "./quality.ts";
import { captureSemanticReviewCandidate } from "./review.ts";
import {
  activeSemanticCallHistory,
  enqueueSemanticPending,
  SEMANTIC_READER_CALLS_PER_HOUR,
  selectSemanticPending,
  semanticAllowance,
  semanticBudget,
  semanticDocumentEligible,
  semanticPendingEligible,
  semanticRateCap,
  semanticReaderCooldown,
  semanticRosterSize,
} from "./scheduler.ts";
import type { SemanticSoakQuality } from "./soak.ts";
import {
  invalidateSemanticDerivedState,
  pruneSemanticStorage,
  readSemanticAgentDocument,
  readSemanticCache,
  readSemanticManifest,
  type SemanticCallReceipt,
  type SemanticManifestV2,
  type SemanticReaderResolution,
  semanticCacheKey,
  semanticConfigurationDigest,
  writeSemanticAgentDocument,
  writeSemanticCache,
  writeSemanticManifest,
} from "./storage.ts";
import { unreportedSemanticUsage } from "./usage.ts";
import {
  classifySemanticValidationIssues,
  hasSpecificIncidentReason,
  validateSemanticReaderReply,
} from "./validate.ts";

export interface SemanticOnceOutcome {
  generation_id: string;
  source_harness: SemanticHarness;
  reader_harness?: SemanticHarness;
  configured_model?: SemanticConfiguredModel;
  resolved_model_id?: string;
  model_attestation?: "verified" | "requested-only";
  action: "unchanged" | "cached" | "accepted" | "unavailable" | "invalid" | "deferred";
  model_call: boolean;
  duration_ms?: number;
  input_bytes?: number;
  output_bytes?: number;
  usage?: SemanticUsageReceiptV1;
  invalid_reason_codes?: SemanticInvalidReasonCode[];
}

export interface SemanticOnceReport {
  schema_version: 1;
  ledger_genesis_id?: string;
  evidence_count: number;
  evidence_by_harness: Record<SemanticHarness, number>;
  model_calls: number;
  cache_hits: number;
  outcomes: SemanticOnceOutcome[];
  quality?: SemanticSoakQuality;
  completed_at: string;
}

export interface RunSemanticOnceInput {
  coordRoot: string;
  evidence?: SemanticEvidenceV1[];
  adapters?: Record<SemanticHarness, SemanticAdapter>;
  readerTight?: typeof semanticReaderTight;
  /** Re-read the ledger between sessions in a long-running service. */
  yieldAfterReading?: boolean;
  now?: () => Date;
  callsPerHour?: number;
  debounceMs?: number;
  minimumGenerationCallIntervalMs?: number;
  shouldStop?: () => boolean;
}

export async function runSemanticOnce(input: RunSemanticOnceInput): Promise<SemanticOnceReport> {
  const now = input.now ?? (() => new Date());
  const nowDate = now();
  const nowIso = nowDate.toISOString();
  const projected = input.evidence ?? buildSemanticEvidenceV1(input.coordRoot, nowDate.getTime());
  const ledgerGenesisId = projected[0]?.source.ledger_genesis_id;
  // A newly generated summary cannot make an expired source event current.
  const evidence = projected.filter((item) => evidenceExpiry(item) > nowDate.getTime());
  const backups = semanticFallbackReaders(input.coordRoot);
  const adapters = input.adapters ?? createSemanticAdapters(input.coordRoot);
  const resolutions = resolveReaders(adapters, now);
  const configurationDigest = semanticConfigurationDigest(resolutions);
  let manifest = safeManifest(input.coordRoot);
  const previousIncidents =
    manifest?.ledger_genesis_id === ledgerGenesisId && Array.isArray(manifest?.incidents)
      ? manifest.incidents
      : [];
  let preservedCallHistory: SemanticCallReceipt[] = [];
  if (
    manifest &&
    (manifest.ledger_genesis_id !== ledgerGenesisId ||
      manifest.configuration_digest !== configurationDigest ||
      manifest.evidence_contract_version !== SEMANTIC_EVIDENCE_CONTRACT_VERSION ||
      manifest.prompt_contract_version !== SEMANTIC_PROMPT_CONTRACT_VERSION)
  ) {
    preservedCallHistory = activeSemanticCallHistory(manifest.call_history, nowDate.getTime());
    invalidateSemanticDerivedState(input.coordRoot);
    manifest = undefined;
  }
  const current: SemanticManifestV2 =
    manifest ??
    ({
      schema_version: 2,
      ledger_genesis_id: ledgerGenesisId ?? "gex_unavailable",
      configuration_digest: configurationDigest,
      evidence_contract_version: SEMANTIC_EVIDENCE_CONTRACT_VERSION,
      prompt_contract_version: SEMANTIC_PROMPT_CONTRACT_VERSION,
      adapter_resolutions: resolutions,
      pending: [],
      call_history: preservedCallHistory,
      updated_at: nowIso,
    } satisfies SemanticManifestV2);
  current.adapter_resolutions = resolutions;
  current.call_history = activeSemanticCallHistory(current.call_history, nowDate.getTime());

  function updateHealth(reader: SemanticReaderResolution) {
    const reason = semanticReaderCooldown(current.call_history, reader, nowDate.getTime());
    if (reader.available && reason) {
      resolutions[reader.harness] = { ...reader, available: false, reason_code: reason };
    }
  }
  const checkRoom = input.readerTight ?? (input.adapters ? undefined : semanticReaderTight);
  for (const reader of Object.values(resolutions)) {
    updateHealth(reader);
    if (
      resolutions[reader.harness].available &&
      checkRoom?.(input.coordRoot, reader, nowDate.getTime())
    ) {
      resolutions[reader.harness] = {
        ...reader,
        available: false,
        reason_code: "subscription_low",
      };
    }
  }
  const approved = new Set([...backups, ...evidence.map((item) => item.source_harness)]);
  const sessions = semanticRosterSize(projected, current.call_history, nowDate.getTime());
  function budget() {
    const ready = [...approved].filter((harness) => resolutions[harness].available).length;
    return semanticBudget(sessions, ready, input.callsPerHour);
  }
  const previousBudget = current.budget;
  current.budget = budget();

  const documents = new Map<string, SemanticAgentReadModelV2>();
  function save(document: SemanticAgentReadModelV2) {
    writeSemanticAgentDocument(input.coordRoot, document);
    documents.set(document.generation_id, document);
  }
  const cited = new Set(previousIncidents.filter((row) => row.cited).map((row) => row.event_id));
  const outcomes: SemanticOnceOutcome[] = [];
  const evidenceByGeneration = new Map(evidence.map((item) => [item.generation_id, item]));
  for (const item of projected) {
    const existing = safeAgentDocument(input.coordRoot, item.generation_id);
    if (existing) documents.set(item.generation_id, existing);
    if (!evidenceByGeneration.has(item.generation_id)) {
      removePending(current, item.generation_id);
      continue;
    }
    const expanded =
      existing?.reader_outcome === "deferred" &&
      previousBudget &&
      (current.budget.limit > previousBudget.limit ||
        current.budget.eligible_readers > previousBudget.eligible_readers);
    const scheduled =
      (existing?.reader_outcome === "deferred" || existing?.reader_outcome === "invalid") &&
      current.pending.some(
        (p) => p.generation_id === item.generation_id && p.evidence_digest === item.evidence_digest,
      );
    if (!expanded && !scheduled && !semanticDocumentEligible(existing, item, nowDate.getTime())) {
      removePending(current, item.generation_id);
      outcomes.push({
        generation_id: item.generation_id,
        source_harness: item.source_harness,
        action: "unchanged",
        model_call: false,
      });
      continue;
    }
    current.pending = enqueueSemanticPending(
      current.pending,
      item,
      nowIso,
      !!item.attention && cited.has(item.attention.event_id),
    );
  }

  let calls = 0;
  let cacheHits = 0;
  const heldGenerations = new Set<string>();
  queue: while (current.pending.length > 0) {
    if (input.shouldStop?.()) break;
    const eligiblePending = current.pending.filter(
      (pending) =>
        !heldGenerations.has(pending.generation_id) &&
        Date.parse(pending.pending_since) <= nowDate.getTime() - (input.debounceMs ?? 0),
    );
    const pending = selectSemanticPending(
      eligiblePending,
      current.last_first_band_generation_id,
      activeSemanticCallHistory(current.call_history, nowDate.getTime()),
    );
    if (!pending) break;
    const item = evidenceByGeneration.get(pending.generation_id);
    if (!item || item.evidence_digest !== pending.evidence_digest) {
      current.pending = current.pending.filter(
        (candidate) => candidate.generation_id !== pending.generation_id,
      );
      continue;
    }
    // A recovered primary should not force a new call when an approved
    // backup already produced a valid result for this exact evidence.
    const readers = [];
    for (const harness of new Set([item.source_harness, ...backups])) {
      const resolution = resolutions[harness];
      if (!resolution.resolved_model_id || !resolution.model_attestation) continue;
      const cacheKey = semanticCacheKey({
        evidence_digest: item.evidence_digest,
        source_harness: item.source_harness,
        configured_model: resolution.configured_model,
        resolved_model_id: resolution.resolved_model_id,
        evidence_contract_version: SEMANTIC_EVIDENCE_CONTRACT_VERSION,
        prompt_contract_version: SEMANTIC_PROMPT_CONTRACT_VERSION,
      });
      const cached = readSemanticCache(input.coordRoot, cacheKey);
      if (
        cached?.reader_outcome === "accepted" &&
        cached.instance_id === item.instance_id &&
        cached.generation_id === item.generation_id &&
        cached.reader.harness === resolution.harness &&
        cached.reader.configured_model === resolution.configured_model &&
        cached.source.evidence_digest === item.evidence_digest
      ) {
        save(cached);
        captureReviewCandidateSafely(input.coordRoot, item, cached);
        cacheHits += 1;
        outcomes.push({
          generation_id: item.generation_id,
          source_harness: item.source_harness,
          reader_harness: resolution.harness,
          action: "cached",
          model_call: false,
        });
        current.newest_successful_pass = nowIso;
        removePending(current, pending.generation_id);
        continue queue;
      }
      if (resolution.available) readers.push({ resolution, cacheKey });
    }
    if (!readers.length) {
      const resolution = resolutions[item.source_harness];
      save(unavailableDocument(item, resolution, nowIso));
      outcomes.push({
        generation_id: item.generation_id,
        source_harness: item.source_harness,
        configured_model: resolution.configured_model,
        ...(resolution.resolved_model_id
          ? { resolved_model_id: resolution.resolved_model_id }
          : {}),
        ...(resolution.model_attestation
          ? { model_attestation: resolution.model_attestation }
          : {}),
        action: "unavailable",
        model_call: false,
      });
      removePending(current, pending.generation_id);
      continue;
    }
    let retryDiagnosis = false;
    let prompt: ReturnType<typeof buildSemanticPrompt> | undefined;
    let nextReaderSlot: string | undefined;
    for (const [index, { resolution, cacheKey }] of readers.entries()) {
      const attempt = now();
      const at = attempt.getTime();
      const allowance = semanticAllowance(current.call_history, at, current.budget);
      const lane = pending.band === 1 ? allowance.shared : allowance.routine;
      const provider = semanticRateCap(
        current.call_history.filter(
          (call) => (call.reader_harness ?? call.source_harness) === resolution.harness,
        ),
        at,
        SEMANTIC_READER_CALLS_PER_HOUR,
      );
      if (provider.eligible_after) {
        if (!nextReaderSlot || provider.eligible_after < nextReaderSlot)
          nextReaderSlot = provider.eligible_after;
        if (index + 1 < readers.length) continue;
      }
      const eligibleAfter = [lane.eligible_after, provider.available ? undefined : nextReaderSlot]
        .sort()
        .filter(Boolean)
        .at(-1);
      if (eligibleAfter) {
        const deferred = deferredDocument(
          item,
          resolution,
          eligibleAfter,
          nowIso,
          allowance.shared.available > 0 && !lane.available ? "priority_reserve" : "rate_cap",
          documents.get(item.generation_id),
        );
        save(deferred);
        outcomes.push({
          generation_id: item.generation_id,
          source_harness: item.source_harness,
          reader_harness: resolution.harness,
          configured_model: resolution.configured_model,
          ...(resolution.resolved_model_id
            ? { resolved_model_id: resolution.resolved_model_id }
            : {}),
          ...(resolution.model_attestation
            ? { model_attestation: resolution.model_attestation }
            : {}),
          action: "deferred",
          model_call: false,
        });
        break;
      }
      if (
        !prompt &&
        !semanticPendingEligible(
          current.call_history,
          pending,
          at,
          input.minimumGenerationCallIntervalMs,
        )
      ) {
        heldGenerations.add(pending.generation_id);
        continue queue;
      }
      prompt ??= buildSemanticPrompt(item);
      const callReceipt: SemanticCallReceipt = {
        generation_id: item.generation_id,
        started_at: attempt.toISOString(),
        ...(pending.band === 1 ? { priority: true as const } : {}),
        ...(pending.incident_id ? { incident_id: pending.incident_id } : {}),
        ...(pending.attention_kind ? { attention_kind: pending.attention_kind } : {}),
        source_harness: item.source_harness,
        reader_harness: resolution.harness,
        configured_model: resolution.configured_model,
        resolved_model_id: resolution.resolved_model_id,
        model_attestation: resolution.model_attestation,
        input_bytes: prompt.bytes,
        usage: unreportedSemanticUsage(),
      };
      current.call_history.push(callReceipt);
      // Persist the charged call before invocation. A crash leaves an honest
      // unreported receipt and cannot silently return capacity to the hour.
      writeSemanticManifest(input.coordRoot, current);
      calls += 1;
      const result = await adapters[resolution.harness].invoke(
        prompt.prompt,
        undefined,
        prompt.response_schema,
      );
      const outcome = materializeAdapterResult(item, resolution, result, now().toISOString());
      callReceipt.outcome = outcome.document.reader_outcome as
        | "accepted"
        | "invalid"
        | "unavailable";
      if (!result.ok) {
        callReceipt.reason_code = result.reason_code;
        if (result.rate_limited) callReceipt.rate_limited = true;
        updateHealth(resolution);
        current.budget = budget();
      }
      callReceipt.duration_ms = result.duration_ms;
      callReceipt.usage = result.usage;
      if (outcome.invalid_reason_codes) {
        callReceipt.invalid_reason_codes = outcome.invalid_reason_codes;
      }
      if (result.resolved_model_id) callReceipt.resolved_model_id = result.resolved_model_id;
      if (result.model_attestation) callReceipt.model_attestation = result.model_attestation;
      if (result.ok) callReceipt.output_bytes = result.output_bytes;

      if (outcome.document.reader_outcome === "accepted") {
        writeSemanticCache(input.coordRoot, cacheKey, outcome.document);
        captureReviewCandidateSafely(input.coordRoot, item, outcome.document);
        current.newest_successful_pass = nowIso;
      }
      outcomes.push({
        generation_id: item.generation_id,
        source_harness: item.source_harness,
        reader_harness: resolution.harness,
        configured_model: resolution.configured_model,
        ...(result.resolved_model_id ? { resolved_model_id: result.resolved_model_id } : {}),
        ...(result.model_attestation ? { model_attestation: result.model_attestation } : {}),
        action: outcome.document.reader_outcome,
        model_call: true,
        duration_ms: result.duration_ms,
        input_bytes: prompt.bytes,
        ...(result.ok ? { output_bytes: result.output_bytes } : {}),
        usage: result.usage,
        ...(outcome.invalid_reason_codes
          ? { invalid_reason_codes: outcome.invalid_reason_codes }
          : {}),
      });
      // A rejected claim stays rejected. Only an unavailable CLI or provider
      // can send the same bounded evidence to the next locally approved reader.
      if (pending.band === 1) current.last_first_band_generation_id = pending.generation_id;
      if (
        !result.ok &&
        result.reason_code !== "model_mismatch" &&
        index + 1 < readers.length &&
        !input.shouldStop?.()
      )
        continue;
      save(outcome.document);
      // A five-minute cooldown would outlive a quiet session's evidence.
      // Give a rejected diagnosis one more normal priority turn. No fast
      // fallback or repeated retries of identical rejected evidence.
      retryDiagnosis =
        outcome.document.reader_outcome === "invalid" &&
        pending.attention_kind === "error" &&
        !!pending.incident_id &&
        hasSpecificIncidentReason(item, "unresolved") &&
        !current.call_history.some(
          (call) =>
            call !== callReceipt &&
            call.incident_id === pending.incident_id &&
            call.outcome === "invalid",
        );
      break;
    }
    if (retryDiagnosis) heldGenerations.add(pending.generation_id);
    else removePending(current, pending.generation_id);
    if (input.yieldAfterReading && calls > 0) break;
  }

  const completed = now();
  const { history, quality } = measureSemanticQuality(
    previousIncidents,
    projected,
    documents,
    completed.getTime(),
  );
  current.incidents = history;
  current.updated_at = completed.toISOString();
  writeSemanticManifest(input.coordRoot, current);
  pruneSemanticStorage(input.coordRoot, {
    keepGenerations: new Set(evidence.map((item) => item.generation_id)),
    now: nowDate.getTime(),
  });
  return {
    schema_version: 1,
    ...(ledgerGenesisId ? { ledger_genesis_id: ledgerGenesisId } : {}),
    evidence_count: evidence.length,
    evidence_by_harness: countEvidenceByHarness(evidence),
    model_calls: calls,
    cache_hits: cacheHits,
    outcomes,
    completed_at: current.updated_at,
    quality,
  };
}

function captureReviewCandidateSafely(
  coordRoot: string,
  evidence: SemanticEvidenceV1,
  document: SemanticAgentReadModelV2,
): void {
  if (document.reader_outcome !== "accepted") return;
  try {
    captureSemanticReviewCandidate(coordRoot, evidence, document);
  } catch {
    // Evaluation capture is observational. A local storage problem must not
    // turn an otherwise valid semantic reading into a failed reader pass.
  }
}

function countEvidenceByHarness(
  evidence: readonly SemanticEvidenceV1[],
): Record<SemanticHarness, number> {
  const counts: Record<SemanticHarness, number> = {
    "claude-code": 0,
    codex: 0,
    cursor: 0,
    antigravity: 0,
  };
  for (const item of evidence) counts[item.source_harness] += 1;
  return counts;
}

function resolveReaders(
  adapters: Record<SemanticHarness, SemanticAdapter>,
  now: () => Date,
): Record<SemanticHarness, SemanticReaderResolution> {
  return {
    "claude-code": adapters["claude-code"].discover(now),
    codex: adapters.codex.discover(now),
    cursor: adapters.cursor.discover(now),
    antigravity: adapters.antigravity.discover(now),
  };
}

function materializeAdapterResult(
  evidence: SemanticEvidenceV1,
  resolution: SemanticReaderResolution,
  result: SemanticAdapterResult,
  generatedAt: string,
): { document: SemanticAgentReadModelV2; invalid_reason_codes?: SemanticInvalidReasonCode[] } {
  if (!result.ok) {
    return {
      document: unavailableDocument(
        evidence,
        {
          ...resolution,
          available: false,
          reason_code: result.reason_code,
          resolved_model_id: result.resolved_model_id,
          model_attestation: result.model_attestation,
        },
        generatedAt,
        result.usage,
      ),
    };
  }
  const verdict = validateSemanticReaderReply(extractSemanticJson(result.text), evidence);
  if (!verdict.ok) {
    const invalidReasonCodes = classifySemanticValidationIssues(verdict.issues);
    return {
      document: {
        ...documentBase(evidence, generatedAt),
        reader_outcome: "invalid",
        reader: {
          harness: resolution.harness,
          configured_model: resolution.configured_model,
          resolved_model_id: result.resolved_model_id,
          model_attestation: result.model_attestation,
          prompt_contract_version: SEMANTIC_PROMPT_CONTRACT_VERSION,
        },
        receipt: {
          reason_code: "invalid_output",
          validation_issue_codes: invalidReasonCodes,
          usage: result.usage,
        },
      },
      invalid_reason_codes: invalidReasonCodes,
    };
  }
  return {
    document: {
      ...documentBase(evidence, generatedAt),
      reader_outcome: "accepted",
      reader: {
        harness: resolution.harness,
        configured_model: resolution.configured_model,
        resolved_model_id: result.resolved_model_id,
        model_attestation: result.model_attestation,
        prompt_contract_version: SEMANTIC_PROMPT_CONTRACT_VERSION,
      },
      receipt: { usage: result.usage },
      meaning: verdict.value.meaning,
    },
  };
}

function unavailableDocument(
  evidence: SemanticEvidenceV1,
  resolution: SemanticReaderResolution,
  generatedAt: string,
  usage?: SemanticUsageReceiptV1,
): SemanticAgentReadModelV2 {
  return {
    ...documentBase(evidence, generatedAt),
    reader_outcome: "unavailable",
    reader: {
      harness: resolution.harness,
      configured_model: resolution.configured_model,
      ...(resolution.resolved_model_id && resolution.model_attestation
        ? {
            resolved_model_id: resolution.resolved_model_id,
            model_attestation: resolution.model_attestation,
          }
        : {}),
      prompt_contract_version: SEMANTIC_PROMPT_CONTRACT_VERSION,
    },
    receipt: {
      reason_code: resolution.reason_code ?? "model_unavailable",
      ...(usage ? { usage } : {}),
    },
  } as SemanticAgentReadModelV2;
}

function deferredDocument(
  evidence: SemanticEvidenceV1,
  resolution: SemanticReaderResolution,
  eligibleAfter: string,
  generatedAt: string,
  reason: "rate_cap" | "priority_reserve",
  previous: SemanticAgentReadModelV2 | undefined,
): SemanticAgentReadModelV2 {
  // Keep the fictional line separate from the deferred read. It does not
  // revive any factual claims or inherit the later observation time.
  const line =
    previous?.reader_outcome === "accepted" && previous.meaning.monologue
      ? {
          generated_at: previous.generated_at,
          observed_through_ts: previous.source.observed_through_ts,
          field: previous.meaning.monologue,
        }
      : previous?.reader_outcome === "deferred"
        ? previous.previous_monologue
        : undefined;
  return {
    ...documentBase(evidence, generatedAt),
    ...(line &&
    previous?.instance_id === evidence.instance_id &&
    previous.generation_id === evidence.generation_id &&
    previous.source.ledger_genesis_id === evidence.source.ledger_genesis_id &&
    Date.parse(generatedAt) < Date.parse(line.observed_through_ts) + SEMANTIC_LIVE_WINDOW_MS
      ? { previous_monologue: line }
      : {}),
    reader_outcome: "deferred",
    reader: {
      harness: resolution.harness,
      configured_model: resolution.configured_model,
      ...(resolution.resolved_model_id && resolution.model_attestation
        ? {
            resolved_model_id: resolution.resolved_model_id,
            model_attestation: resolution.model_attestation,
          }
        : {}),
      prompt_contract_version: SEMANTIC_PROMPT_CONTRACT_VERSION,
    },
    receipt: { reason_code: reason, eligible_after: eligibleAfter },
  } as SemanticAgentReadModelV2;
}

function documentBase(evidence: SemanticEvidenceV1, generatedAt: string) {
  return {
    schema_version: 2 as const,
    instance_id: evidence.instance_id,
    generation_id: evidence.generation_id,
    source: {
      harness: evidence.source_harness,
      ledger_genesis_id: evidence.source.ledger_genesis_id,
      evidence_digest: evidence.evidence_digest,
      observed_through_event_id: evidence.source.observed_through_event_id,
      observed_through_ts: evidence.source.observed_through_ts,
    },
    generated_at: generatedAt,
  };
}

function safeManifest(coordRoot: string): SemanticManifestV2 | undefined {
  try {
    return readSemanticManifest(coordRoot);
  } catch {
    invalidateSemanticDerivedState(coordRoot);
    return undefined;
  }
}

function safeAgentDocument(
  coordRoot: string,
  generationId: string,
): SemanticAgentReadModelV2 | undefined {
  try {
    return readSemanticAgentDocument(coordRoot, generationId);
  } catch {
    return undefined;
  }
}

function removePending(manifest: SemanticManifestV2, generationId: string): void {
  manifest.pending = manifest.pending.filter((item) => item.generation_id !== generationId);
}
