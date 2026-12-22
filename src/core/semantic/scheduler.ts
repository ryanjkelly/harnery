import type { SemanticAgentReadModelV2, SemanticEvidenceV1 } from "./contract.ts";
import type {
  SemanticBudget,
  SemanticCallReceipt,
  SemanticPendingItem,
  SemanticReaderResolution,
} from "./storage.ts";

export const SEMANTIC_HARD_CALLS_PER_HOUR = 240;
export const SEMANTIC_READER_CALLS_PER_HOUR = 120;
const DISTINCT_FAILURE_INTERVAL_MS = 30_000;
const HOUR_MS = 60 * 60_000;

/** Count each session once, including work already charged to the same rolling
 * hour. Closing a card must not strand its peers with a suddenly smaller budget. */
export function semanticRosterSize(
  evidence: readonly SemanticEvidenceV1[],
  history: readonly SemanticCallReceipt[],
  nowMs: number,
): number {
  const ids = new Set(activeSemanticCallHistory(history, nowMs).map((call) => call.generation_id));
  for (const item of evidence) {
    const age = nowMs - Date.parse(item.source.observed_through_ts);
    if (age >= 0 && age < HOUR_MS) ids.add(item.generation_id);
  }
  return ids.size;
}

export function semanticBudget(
  activeSessions: number,
  eligibleReaders: number,
  configuredLimit = SEMANTIC_HARD_CALLS_PER_HOUR,
): SemanticBudget {
  const demand = Math.max(60, 15 * activeSessions);
  const capacity =
    eligibleReaders > 0 ? SEMANTIC_READER_CALLS_PER_HOUR + 60 * (eligibleReaders - 1) : 0;
  const limit = Math.min(
    demand,
    capacity,
    SEMANTIC_HARD_CALLS_PER_HOUR,
    Number.isFinite(configuredLimit) ? Math.max(1, Math.floor(configuredLimit)) : 1,
  );
  return {
    active_sessions: activeSessions,
    eligible_readers: eligibleReaders,
    limit,
    priority_reserve: Math.floor(limit / 5),
  };
}

/** Priority work may borrow from the routine allocation. Routine work may
 * never exhaust the remaining reserve. Both lanes pay for retries. */
export function semanticAllowance(
  history: readonly SemanticCallReceipt[],
  nowMs: number,
  budget: SemanticBudget,
) {
  const shared = semanticRateCap(history, nowMs, budget.limit);
  const routine = semanticRateCap(
    history.filter((call) => !call.priority),
    nowMs,
    budget.limit - budget.priority_reserve,
  );
  return {
    shared,
    routine: {
      available: Math.min(shared.available, routine.available),
      eligible_after: [shared.eligible_after, routine.eligible_after].sort().filter(Boolean).at(-1),
    },
  };
}

export const SEMANTIC_INVALID_RETRY_COOLDOWN_MS = 5 * 60_000;
export const SEMANTIC_MIN_PRIORITY_GENERATION_CALL_INTERVAL_MS = 2 * 60_000;
export const SEMANTIC_MIN_AMBIENT_GENERATION_CALL_INTERVAL_MS = 5 * 60_000;
export const SEMANTIC_MIN_GENERATION_CALL_INTERVAL_MS =
  SEMANTIC_MIN_PRIORITY_GENERATION_CALL_INTERVAL_MS;

export function semanticPriorityBand(evidence: SemanticEvidenceV1): 1 | 2 | 3 {
  // Nothing about an ended session can still change, so work in progress goes first.
  if (evidence.recent.some((item) => item.kind === "terminal")) return 3;
  if (evidence.attention || (evidence.lifecycle && evidence.lifecycle.state !== "active")) {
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
  alreadyCited = false,
): SemanticPendingItem[] {
  const prior = pending.find((item) => item.generation_id === evidence.generation_id);
  const failure = evidence.attention?.kind === "error" ? evidence.attention : undefined;
  // Keep the original evidence (and cache key) intact. Once the reader has
  // addressed the incident, further activity no longer needs the reserve.
  const scheduling = failure && alreadyCited ? { ...evidence, attention: undefined } : evidence;
  const band = semanticPriorityBand(scheduling);
  const next: SemanticPendingItem = {
    generation_id: evidence.generation_id,
    evidence_digest: evidence.evidence_digest as `sha256:${string}`,
    band,
    ...(scheduling.attention && band !== 3 ? { attention_kind: scheduling.attention.kind } : {}),
    ...(failure ? { incident_id: failure.event_id } : {}),
    pending_since: prior?.pending_since ?? nowIso,
  };
  return [...pending.filter((item) => item.generation_id !== evidence.generation_id), next];
}

export function selectSemanticPending(
  pending: readonly SemanticPendingItem[],
  lastFirstBandGenerationId?: string,
  callHistory: readonly SemanticCallReceipt[] = [],
): SemanticPendingItem | undefined {
  const working = pending.filter((item) => item.band !== 3);
  const sorted = [...(working.length > 0 ? working : pending)].sort(
    (left, right) =>
      left.band - right.band ||
      left.pending_since.localeCompare(right.pending_since) ||
      left.generation_id.localeCompare(right.generation_id),
  );
  // An actual transition to attention takes precedence over a batch of
  // first readings. Repeated incidents rejoin the fair rotation below.
  const lastKinds = new Map(callHistory.map((call) => [call.generation_id, call.attention_kind]));
  const incident = sorted.find(
    (item) => item.attention_kind && lastKinds.get(item.generation_id) !== item.attention_kind,
  );
  if (incident) return incident;
  const recentlyCalled = new Set(lastKinds.keys());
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
  if (configuredLimit === 0) return { available: 0 };
  const limit = Math.min(SEMANTIC_HARD_CALLS_PER_HOUR, Math.max(1, Math.floor(configuredLimit)));
  if (active.length < limit) return { available: limit - active.length };
  return {
    available: 0,
    eligible_after: new Date(
      Date.parse(active[active.length - limit]!.started_at) + HOUR_MS,
    ).toISOString(),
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

/** A change into a failure, wait or blocker should not sit behind a recent
 * routine refresh. A stream of the same issue still observes priority pacing. */
export function semanticPendingEligible(
  history: readonly SemanticCallReceipt[],
  item: SemanticPendingItem,
  nowMs: number,
  intervalOverride?: number,
): boolean {
  if (intervalOverride === undefined && item.attention_kind) {
    const previous = [...history]
      .reverse()
      .find((call) => call.generation_id === item.generation_id);
    if (previous?.attention_kind !== item.attention_kind) return true;
    if (
      item.incident_id &&
      previous.incident_id &&
      item.incident_id !== previous.incident_id &&
      !history.some((call) => call.incident_id === item.incident_id)
    ) {
      // A series of distinct failures still cannot consume the whole queue.
      return nowMs - Date.parse(previous.started_at) >= DISTINCT_FAILURE_INTERVAL_MS;
    }
  }
  return semanticGenerationCallEligible(
    history,
    item.generation_id,
    nowMs,
    intervalOverride ?? semanticPendingCallIntervalMs(item),
  );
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
    semanticPendingEligible(
      input.callHistory,
      item,
      input.nowMs,
      input.minimumGenerationCallIntervalMs,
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
