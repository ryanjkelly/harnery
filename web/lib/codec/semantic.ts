/**
 * Server-only read path for the optional semantic read model.
 *
 * The browser receives only the validated, presentation-bounded channel added
 * to a Codec panel. This module cannot launch a reader or mutate V3 authority.
 */

import { coordRoot } from "@/lib/coord-reader";
import {
  SEMANTIC_LIVE_WINDOW_MS,
  SEMANTIC_TERMINAL_WINDOW_MS,
  type SemanticAgentReadModelV2,
  type SemanticField,
  type SemanticPhase,
} from "../../../src/core/semantic/contract";
import {
  listSemanticAgentDocuments,
  readSemanticAgentDocument,
} from "../../../src/core/semantic/storage";

import { canInferLiveWork } from "./activity";
import type {
  CodecExpression,
  CodecPanelScene,
  CodecScene,
  CodecSourceEvidence,
  Confidence,
} from "./contracts";
import { latestIncident } from "./incident-summary";
import {
  type CodecSemanticChannel,
  type CodecSemanticPresented,
  type CodecSemanticState,
  setCodecSemantic,
} from "./semantic-contract";

/** Read validated derived documents. Missing or malformed storage means off. */
export function readCodecSemanticDocuments(
  root = coordRoot(),
  generations?: ReadonlySet<string>,
): SemanticAgentReadModelV2[] {
  if (generations) {
    return [...generations].flatMap((generation) => {
      try {
        const document = readSemanticAgentDocument(root, generation);
        return document?.generation_id === generation ? [document] : [];
      } catch {
        return [];
      }
    });
  }
  try {
    return listSemanticAgentDocuments(root);
  } catch {
    return [];
  }
}

/** Merge meaning only into presentation channels that deterministic evidence did not fill. */
export function applySemanticReadModel(
  scene: CodecScene,
  sourceEvents: readonly CodecSourceEvidence[],
  root = coordRoot(),
  now = new Date(scene.generated_at),
  canonicalInstanceByPanel: ReadonlyMap<string, string> = new Map(),
): number {
  const { generationByInstance, workBoundaryByInstance } = indexSemanticSources(sourceEvents);
  const visibleGenerations = new Set<string>();
  for (const panel of scene.panels) {
    if (panel.machine) continue;
    const instanceId = canonicalInstanceByPanel.get(panel.instance_id) ?? panel.instance_id;
    const generation = generationByInstance.get(instanceId);
    if (generation) visibleGenerations.add(generation);
  }
  // Historical semantic documents can outnumber the visible roster by orders
  // of magnitude. Read and validate only generations that can join this scene.
  const documents = readCodecSemanticDocuments(root, visibleGenerations);
  if (documents.length === 0) return 0;
  const byGeneration = new Map(documents.map((document) => [document.generation_id, document]));
  let merged = 0;

  for (const panel of scene.panels) {
    if (panel.machine) continue;
    const semanticInstanceId = canonicalInstanceByPanel.get(panel.instance_id) ?? panel.instance_id;
    const generationId = generationByInstance.get(semanticInstanceId);
    if (!generationId) continue;
    const document = byGeneration.get(generationId);
    if (!document || document.instance_id !== semanticInstanceId) continue;
    const semantic = presentSemantic(
      document,
      panel,
      now,
      workBoundaryByInstance.get(semanticInstanceId),
    );
    if (!semantic) continue;
    setCodecSemantic(panel, semantic);
    merged += 1;
    if (semantic.state !== "current" || !semantic.headline) continue;

    if (!panel.focus_bubble || panel.focus_bubble.value.basis === "inferred") {
      panel.focus_bubble = {
        value: { text: semantic.headline.value, basis: "inferred" },
        provenance: "inferred",
        confidence: semantic.headline.confidence,
        observed_at: semantic.headline.observed_at,
        evidence_event_ids: semantic.headline.evidence_event_ids,
        expires_at: semantic.expires_at,
      };
    }
    const expression = semantic.expression_cue?.value ?? expressionForPhase(semantic.phase?.value);
    const expressionSource = semantic.expression_cue ?? semantic.phase;
    if (expression && expression !== "neutral" && panel.expression.value === "neutral") {
      panel.expression = {
        value: expression,
        provenance: "inferred",
        confidence: expressionSource?.confidence ?? "low",
        observed_at: expressionSource?.observed_at ?? document.generated_at,
        evidence_event_ids: expressionSource?.evidence_event_ids,
        expires_at: semantic.expires_at,
      };
    }
  }
  return merged;
}

export { codecSemantic } from "./semantic-contract";

function presentSemantic(
  document: SemanticAgentReadModelV2,
  panel: CodecPanelScene,
  now: Date,
  workBoundaryMs: number | undefined,
): CodecSemanticChannel | undefined {
  const nowMs = now.getTime();
  const observedThroughMs = semanticTimestamp(document.source.observed_through_ts);
  const generatedAtMs = semanticTimestamp(document.generated_at);
  if (
    !Number.isFinite(nowMs) ||
    observedThroughMs === undefined ||
    generatedAtMs === undefined ||
    observedThroughMs > nowMs ||
    generatedAtMs > nowMs
  ) {
    return undefined;
  }
  const ttl =
    panel.ledger_state?.value === "terminal"
      ? SEMANTIC_TERMINAL_WINDOW_MS
      : SEMANTIC_LIVE_WINDOW_MS;
  const expiresAtMs = observedThroughMs + ttl;
  const expiresAt = new Date(expiresAtMs).toISOString();
  // An old success cannot describe a new failure, nor can a pre-retry
  // warning explain recovery. Identical repeats share the first citation.
  const incident = latestIncident(panel);
  const boundary =
    incident && !("failed_at" in incident.value)
      ? (incident.value.first_observed_at ?? incident.observed_at)
      : incident?.observed_at;
  const stale =
    nowMs >= expiresAtMs ||
    (document.reader_outcome === "accepted" &&
      boundary !== undefined &&
      observedThroughMs < Date.parse(boundary));
  const usage = semanticDocumentUsage(document);
  const common = {
    state: stale ? ("stale" as const) : semanticState(document.reader_outcome),
    reader_outcome: document.reader_outcome,
    reader: {
      harness: document.reader.harness,
      configured_model: document.reader.configured_model,
      ...("resolved_model_id" in document.reader && document.reader.resolved_model_id
        ? { resolved_model_id: document.reader.resolved_model_id }
        : {}),
      ...("model_attestation" in document.reader && document.reader.model_attestation
        ? { model_attestation: document.reader.model_attestation }
        : {}),
    },
    evidence_digest: document.source.evidence_digest,
    observed_through_event_id: document.source.observed_through_event_id,
    observed_through_ts: document.source.observed_through_ts,
    generated_at: document.generated_at,
    expires_at: expiresAt,
    ...(usage ? { usage } : {}),
  };
  if (document.reader_outcome !== "accepted") {
    const line = document.reader_outcome === "deferred" && document.previous_monologue;
    let monologue: CodecSemanticPresented<string> | undefined;
    if (line && !stale && canInferLiveWork(panel)) {
      const observed = semanticTimestamp(line.observed_through_ts);
      const generated = semanticTimestamp(line.generated_at);
      if (
        observed !== undefined &&
        generated !== undefined &&
        observed <= observedThroughMs &&
        generated <= generatedAtMs &&
        nowMs < observed + SEMANTIC_LIVE_WINDOW_MS &&
        (workBoundaryMs === undefined || observed >= workBoundaryMs) &&
        (boundary === undefined || observed >= Date.parse(boundary))
      ) {
        monologue = {
          ...presentField(line.field, line),
          expires_at: new Date(observed + SEMANTIC_LIVE_WINDOW_MS).toISOString(),
        };
      }
    }
    return {
      ...common,
      ...(monologue ? { monologue } : {}),
      receipt: {
        reason_code: document.receipt.reason_code,
        ...(document.reader_outcome === "deferred"
          ? { eligible_after: document.receipt.eligible_after }
          : {}),
      },
    };
  }
  if (stale) return common;
  const meaning = document.meaning;
  // The reader may finish after the agent stops or begins a different
  // turn. Preserve the last result and reader receipt, but never project
  // the old plan, expression or present-tense prose into that new state.
  const history = {
    ...common,
    ...(meaning.recent_result
      ? { recent_result: presentField(meaning.recent_result, document) }
      : {}),
  };
  if (
    !canInferLiveWork(panel) ||
    (workBoundaryMs !== undefined && observedThroughMs < workBoundaryMs)
  ) {
    return history;
  }
  return {
    ...history,
    headline: presentField(meaning.headline, document),
    summary: presentField(meaning.summary, document),
    phase: presentField(meaning.phase, document),
    ...(meaning.expression_cue
      ? { expression_cue: presentField(meaning.expression_cue, document) }
      : {}),
    ...(meaning.purpose ? { purpose: presentField(meaning.purpose, document) } : {}),
    ...(meaning.attention ? { attention: presentField(meaning.attention, document) } : {}),
    ...(meaning.monologue ? { monologue: presentField(meaning.monologue, document) } : {}),
    ...(meaning.next_step ? { next_step: presentField(meaning.next_step, document) } : {}),
    ...(meaning.tags ? { tags: presentField(meaning.tags, document) } : {}),
  };
}

function semanticDocumentUsage(document: SemanticAgentReadModelV2) {
  if (!("receipt" in document) || !document.receipt || !("usage" in document.receipt)) {
    return undefined;
  }
  return document.receipt.usage;
}

function presentField<T>(
  field: SemanticField<T>,
  document: Pick<SemanticAgentReadModelV2, "generated_at">,
): CodecSemanticPresented<T> {
  return {
    value: field.value,
    basis: field.basis === "prediction" ? "prediction" : "model-synthesis",
    provenance: "inferred",
    confidence: field.confidence as Confidence,
    observed_at: document.generated_at,
    evidence_event_ids: field.evidence_event_ids,
  };
}

function semanticState(outcome: SemanticAgentReadModelV2["reader_outcome"]): CodecSemanticState {
  return outcome === "accepted" ? "current" : outcome;
}

function semanticTimestamp(value: string): number | undefined {
  const timestamp = Date.parse(value);
  return Number.isFinite(timestamp) && new Date(timestamp).toISOString() === value
    ? timestamp
    : undefined;
}

function indexSemanticSources(events: readonly CodecSourceEvidence[]) {
  const generationByInstance = new Map<string, string>();
  const workBoundaryByInstance = new Map<string, number>();
  for (const event of events) {
    if (event.generation_id) generationByInstance.set(event.instance_id, event.generation_id);
    switch (event.event_type) {
      case "session.started":
      case "session.resumed":
      case "turn.started":
      case "turn.completed":
      case "coord.task_changed":
      case "coord.lifecycle_changed":
        workBoundaryByInstance.set(event.instance_id, Date.parse(event.ts));
        break;
    }
  }
  return { generationByInstance, workBoundaryByInstance };
}

function expressionForPhase(phase: SemanticPhase | undefined): CodecExpression | undefined {
  if (!phase) return undefined;
  return {
    orienting: "curious",
    researching: "investigating",
    planning: "planning",
    implementing: "building",
    verifying: "verifying",
    coordinating: "coordinating",
    waiting: "waiting",
    recovering: "investigating",
    "wrapping-up": "wrapping-up",
    unknown: "neutral",
  }[phase] as CodecExpression;
}
