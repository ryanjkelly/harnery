import type { SemanticAgentReadModelV2, SemanticEvidenceV1 } from "./contract.ts";
import type {
  SemanticCallReceipt,
  SemanticPendingItem,
  SemanticReaderResolution,
} from "./storage.ts";

export const SEMANTIC_HARD_CALLS_PER_HOUR = 120;
export const SEMANTIC_INVALID_RETRY_COOLDOWN_MS = 5 * 60_000;
export const SEMANTIC_MIN_PRIORITY_GENERATION_CALL_INTERVAL_MS = 2 * 60_000;
export const SEMANTIC_MIN_AMBIENT_GENERATION_CALL_INTERVAL_MS = 5 * 60_000;
export const SEMANTIC_MIN_GENERATION_CALL_INTERVAL_MS =
  SEMANTIC_MIN_PRIORITY_GENERATION_CALL_INTERVAL_MS;

export function semanticPriorityBand(evidence: SemanticEvidenceV1): 1 | 2 {
  if (
    evidence.attention ||
    (evidence.lifecycle && evidence.lifecycle.state !== "active") ||
    evidence.recent.some((item) => item.kind === "terminal")
  ) {
    return 1;
  }
  return 2;
}

export function semanticPendingCallIntervalMs(pending: SemanticPendingItem): number {
  return pending.band === 1
    ? SEMANTIC_MIN_PRIORITY_GENERATION_CALL_INTERVAL_MS
    : SEMANTIC_MIN_AMBIENT_GENERATION_CALL_INTERVAL_MS;
}

export function enqueueSemanticPending(
  pending: readonly SemanticPendingItem[],
  evidence: SemanticEvidenceV1,
  nowIso: string,
): SemanticPendingItem[] {
  const prior = pending.find((item) => item.generation_id === evidence.generation_id);
  const next: SemanticPendingItem = {
    generation_id: evidence.generation_id,
    evidence_digest: evidence.evidence_digest as `sha256:${string}`,
    band: semanticPriorityBand(evidence),
    pending_since:
      prior?.evidence_digest === evidence.evidence_digest ? prior.pending_since : nowIso,
  };
  return [...pending.filter((item) => item.generation_id !== evidence.generation_id), next];
}

export function selectSemanticPending(
  pending: readonly SemanticPendingItem[],
  lastFirstBandGenerationId?: string,
  callHistory: readonly SemanticCallReceipt[] = [],
): SemanticPendingItem | undefined {
  const sorted = [...pending].sort(
    (left, right) =>
      left.band - right.band ||
      left.pending_since.localeCompare(right.pending_since) ||
      left.generation_id.localeCompare(right.generation_id),
  );
  const recentlyCalled = new Set(callHistory.map((call) => call.generation_id));
  const uncovered = sorted.filter((item) => !recentlyCalled.has(item.generation_id));
  const eligible = uncovered.length > 0 ? uncovered : sorted;
  const firstBand = eligible.filter((item) => item.band === 1);
  if (firstBand.length > 0) {
    const lastIndex = firstBand.findIndex(
      (item) => item.generation_id === lastFirstBandGenerationId,
    );
    return firstBand[lastIndex >= 0 ? (lastIndex + 1) % firstBand.length : 0];
  }
  return eligible[0];
}

export function activeSemanticCallHistory(
  history: readonly SemanticCallReceipt[],
  nowMs: number,
): SemanticCallReceipt[] {
  return history.filter((call) => {
    const started = Date.parse(call.started_at);
    return Number.isFinite(started) && nowMs - started < 60 * 60_000;
  });
}

export function semanticRateCap(
  history: readonly SemanticCallReceipt[],
  nowMs: number,
  configuredLimit = SEMANTIC_HARD_CALLS_PER_HOUR,
): { available: number; eligible_after?: string } {
  const active = activeSemanticCallHistory(history, nowMs).sort((left, right) =>
    left.started_at.localeCompare(right.started_at),
  );
  const limit = Math.min(SEMANTIC_HARD_CALLS_PER_HOUR, Math.max(1, Math.floor(configuredLimit)));
  if (active.length < limit) return { available: limit - active.length };
  return {
    available: 0,
    eligible_after: new Date(Date.parse(active[0]!.started_at) + 60 * 60_000).toISOString(),
  };
}

/** Pause the affected reader across sessions, even after a daemon restart.
 * A sign-in failure is conclusive. Allow one retry for a transient failure. */
export function semanticReaderCooldown(
  history: readonly SemanticCallReceipt[],
  reader: SemanticReaderResolution,
  nowMs: number,
): SemanticReaderResolution["reason_code"] {
  let reason: SemanticReaderResolution["reason_code"];
  for (let i = history.length - 1; i >= 0; i--) {
    const call = history[i]!;
    if (
      (call.reader_harness ?? call.source_harness) !== reader.harness ||
      call.configured_model !== reader.configured_model
    )
      continue;
    if (call.outcome !== "unavailable" || !call.reason_code) break;
    if (reason) return reason;
    if (nowMs - Date.parse(call.started_at) >= SEMANTIC_INVALID_RETRY_COOLDOWN_MS) break;
    reason = call.reason_code;
    if (reason === "authentication_unavailable" || call.rate_limited) return reason;
  }
  return undefined;
}

export function semanticGenerationCallEligible(
  history: readonly SemanticCallReceipt[],
  generationId: string,
  nowMs: number,
  minimumIntervalMs = SEMANTIC_MIN_GENERATION_CALL_INTERVAL_MS,
): boolean {
  const newest = history
    .filter((call) => call.generation_id === generationId)
    .map((call) => Date.parse(call.started_at))
    .filter(Number.isFinite)
    .sort((left, right) => right - left)[0];
  return newest === undefined || nowMs - newest >= Math.max(0, minimumIntervalMs);
}

export function semanticPendingPassDue(input: {
  pending: readonly SemanticPendingItem[];
  callHistory: readonly SemanticCallReceipt[];
  nowMs: number;
  debounceMs: number;
  callsPerHour?: number;
  minimumGenerationCallIntervalMs?: number;
}): boolean {
  const matured = input.pending.filter((item) => {
    const pendingSince = Date.parse(item.pending_since);
    return (
      !Number.isFinite(pendingSince) || input.nowMs - pendingSince >= Math.max(0, input.debounceMs)
    );
  });
  if (matured.length === 0) return false;

  const cap = semanticRateCap(input.callHistory, input.nowMs, input.callsPerHour);
  // One pass is still required at the cap so runSemanticOnce can publish
  // deferred receipts and remove the matured items from the pending queue.
  if (cap.available === 0) return true;

  return matured.some((item) =>
    semanticGenerationCallEligible(
      input.callHistory,
      item.generation_id,
      input.nowMs,
      input.minimumGenerationCallIntervalMs ?? semanticPendingCallIntervalMs(item),
    ),
  );
}

export function semanticDocumentEligible(
  document: SemanticAgentReadModelV2 | undefined,
  evidence: SemanticEvidenceV1,
  nowMs: number,
): boolean {
  if (!document || document.source.evidence_digest !== evidence.evidence_digest) return true;
  if (document.reader_outcome === "accepted") return false;
  if (document.reader_outcome === "deferred") {
    return Date.parse(document.receipt.eligible_after) <= nowMs;
  }
  const generated = Date.parse(document.generated_at);
  return !Number.isFinite(generated) || nowMs - generated >= SEMANTIC_INVALID_RETRY_COOLDOWN_MS;
}
