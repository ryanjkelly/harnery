import { citedIncidentExplanation } from "../../../src/core/semantic/incident-explanation";
import type { CodecPanelScene, CodecSemanticChannel } from "./contracts";

type Occurrence = NonNullable<CodecPanelScene["last_failure" | "last_recovery"]>;

/** A recovered retry can coexist with an older, unrelated failure. */
export function latestIncident(panel: CodecPanelScene): Occurrence | undefined {
  const { last_failure: failure, last_recovery: retry } = panel;
  if (!failure || !retry) return retry ?? failure;
  return Date.parse(retry.observed_at) > Date.parse(failure.observed_at) ? retry : failure;
}

export function incidentExplanation(
  occurrence: Occurrence,
  semantic?: CodecSemanticChannel,
): string | undefined {
  if (semantic?.state !== "current" || semantic.reader_outcome !== "accepted") return;
  const { first_event_id, reason, exit_code } = occurrence.value;
  if (!first_event_id) return;
  const recovery =
    "failed_at" in occurrence.value ? occurrence.evidence_event_ids?.at(-1) : undefined;
  const label = exit_code === undefined ? reason : `${reason} (exit ${exit_code})`;
  return citedIncidentExplanation(
    {
      failure: { event_id: first_event_id, label },
      ...(recovery ? { recovery: { event_id: recovery } } : {}),
    },
    semantic,
  )?.value;
}
