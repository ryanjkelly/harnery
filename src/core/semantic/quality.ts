import {
  SEMANTIC_LIVE_WINDOW_MS,
  SEMANTIC_TERMINAL_WINDOW_MS,
  type SemanticAgentReadModelV2,
  type SemanticEvidenceV1,
} from "./contract.ts";
import type { SemanticSoakQuality } from "./soak.ts";
import {
  hasCitedIncidentExplanation,
  hasSpecificIncidentReason,
  semanticIncident,
} from "./validate.ts";

// Only local event IDs, timestamps and flags survive a pass. Keep enough room
// in the bounded manifest for the full hour of charged reader receipts.
const MAX_TRACKED_FAILURES = 512;
const HOUR = 60 * 60_000;

export interface SemanticIncidentReceipt {
  event_id: string;
  observed_ms: number;
  specific: boolean;
  cited?: true;
  explanation_ms?: number;
  recovered?: true;
}

export function evidenceExpiry(item: SemanticEvidenceV1): number {
  const terminal = item.recent.some((event) => event.kind === "terminal");
  return (
    Date.parse(item.source.observed_through_ts) +
    (terminal ? SEMANTIC_TERMINAL_WINDOW_MS : SEMANTIC_LIVE_WINDOW_MS)
  );
}

export function measureSemanticQuality(
  previous: readonly SemanticIncidentReceipt[],
  evidence: readonly SemanticEvidenceV1[],
  documents: ReadonlyMap<string, SemanticAgentReadModelV2>,
  now: number,
) {
  const receipts = new Map(previous.map((row) => [row.event_id, { ...row }]));
  const quality: SemanticSoakQuality = {
    failures_observed: 0,
    missing_reason: 0,
    failures_explained: 0,
    failures_recovered: 0,
    current_summaries: 0,
    stale_summaries: 0,
    explanation_ms: [],
  };
  const active = new Set<string>();
  for (const item of evidence) {
    const unresolved = semanticIncident(item, "unresolved");
    const recovered = semanticIncident(item, "recovered");
    const document = documents.get(item.generation_id);
    const accepted = document?.reader_outcome === "accepted" ? document : undefined;
    const observed = Date.parse(accepted?.source.observed_through_ts ?? "");
    const lifetime = evidenceExpiry(item) - Date.parse(item.source.observed_through_ts);
    const latest = Math.max(
      Date.parse(unresolved?.failure.observed_at ?? "") || 0,
      Date.parse(recovered?.recovery?.observed_at ?? "") || 0,
    );
    const current = accepted && observed <= now && observed + lifetime > now && observed >= latest;
    if (accepted) {
      if (current) quality.current_summaries++;
      else quality.stale_summaries++;
    }
    if (evidenceExpiry(item) <= now) continue;
    for (const incident of [unresolved, recovered]) {
      if (!incident) continue;
      const state = incident.recovery ? "recovered" : "unresolved";
      const id = incident.failure.event_id;
      const started = Date.parse(incident.failure.observed_at);
      if (!Number.isFinite(started) || started > now) continue;
      active.add(id);
      let receipt = receipts.get(id);
      if (!receipt) {
        receipt = {
          event_id: id,
          observed_ms: started,
          specific: hasSpecificIncidentReason(item, state),
        };
        receipts.set(id, receipt);
        quality.failures_observed++;
        if (!receipt.specific) quality.missing_reason++;
      }
      if (incident.recovery && !receipt.recovered) {
        receipt.recovered = true;
        quality.failures_recovered++;
      }
      if (current && !receipt.cited && hasCitedIncidentExplanation(item, accepted.meaning, state)) {
        receipt.cited = true;
        if (receipt.specific) {
          receipt.explanation_ms = Math.max(
            0,
            Math.min(now, Date.parse(accepted.generated_at)) - started,
          );
          quality.explanation_ms.push(receipt.explanation_ms);
          quality.failures_explained++;
        }
      }
    }
  }
  const history = [...receipts.values()]
    .filter((row) => active.has(row.event_id) || now - row.observed_ms < HOUR)
    .sort((a, b) => a.observed_ms - b.observed_ms)
    .slice(-MAX_TRACKED_FAILURES);
  return { history, quality };
}

export function rollingSemanticQuality(history: readonly SemanticIncidentReceipt[], now: number) {
  const rows = history.filter((row) => row.observed_ms <= now && now - row.observed_ms < HOUR);
  const delays = rows.flatMap((row) => row.explanation_ms ?? []).sort((a, b) => a - b);
  const middle = Math.floor(delays.length / 2);
  const median = delays.length % 2 ? delays[middle] : (delays[middle - 1]! + delays[middle]!) / 2;
  return {
    failures_observed: rows.length,
    failures_explained: delays.length,
    failures_recovered: rows.filter((row) => row.recovered).length,
    missing_reason: rows.filter((row) => !row.specific).length,
    ...(delays.length ? { median_ms: median } : {}),
    at_capacity: rows.length === MAX_TRACKED_FAILURES,
  };
}
