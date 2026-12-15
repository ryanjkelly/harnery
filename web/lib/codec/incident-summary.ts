import {
  citedIncidentExplanation,
  hasSpecificIncidentLabel,
} from "../../../src/core/semantic/incident-explanation";
import type { CodecPanelScene, CodecSemanticChannel } from "./contracts";

type Occurrence = NonNullable<CodecPanelScene["last_failure" | "last_recovery"]>;

/** A recovered retry can coexist with an older, unrelated failure. */
export function latestIncident(panel: CodecPanelScene): Occurrence | undefined {
  const { last_failure: failure, last_recovery: retry } = panel;
  if (!failure || !retry) return retry ?? failure;
  return Date.parse(retry.observed_at) > Date.parse(failure.observed_at) ? retry : failure;
}

/** A newer retry changes summary freshness, but it cannot resolve an unrelated failure. */
export function primaryIncident(panel: CodecPanelScene): Occurrence | undefined {
  return panel.last_failure ?? panel.last_recovery;
}

/** Deduplicate even an exact quote of a generic status. Only a specific cause
 * can earn a separate AI explanation beside the incident. */
export function incidentCitation(
  occurrence: Occurrence,
  semantic?: CodecSemanticChannel,
): { text: string; explanation?: string } | undefined {
  if (semantic?.state !== "current" || semantic.reader_outcome !== "accepted") return;
  const { first_event_id, reason, exit_code } = occurrence.value;
  if (!first_event_id) return;
  const recovery =
    "failed_at" in occurrence.value ? occurrence.evidence_event_ids?.at(-1) : undefined;
  const label = exit_code === undefined ? reason : `${reason} (exit ${exit_code})`;
  const text = citedIncidentExplanation(
    {
      failure: { event_id: first_event_id, label },
      ...(recovery ? { recovery: { event_id: recovery } } : {}),
    },
    semantic,
  )?.value;
  if (!text) return;
  return hasSpecificIncidentLabel(label) ? { text, explanation: text } : { text };
}
