import { COMMAND_ERROR_LABELS } from "../events/v3/live-observation.ts";

// Keep a citation useful for scheduling and deduplication even when the
// observation only explains why a diagnosis is unavailable.
const specificLabels = new Set<string>(["Timed out", ...Object.values(COMMAND_ERROR_LABELS)]);
for (const label of [
  COMMAND_ERROR_LABELS.exit_status_only,
  COMMAND_ERROR_LABELS.diagnostic_unrecognized,
  COMMAND_ERROR_LABELS.diagnostic_absent,
  COMMAND_ERROR_LABELS.search_no_match,
])
  specificLabels.delete(label);

export function hasSpecificIncidentLabel(label: string | undefined): boolean {
  return !!label && specificLabels.has(label.replace(/ \(exit -?\d+\)$/, ""));
}

/** Shared by the reader and Codec. A phase, tag or unrelated sentence with
 * the right citation is not an explanation of the observed failure. */
type ExplanationField = { value: string; evidence_event_ids?: readonly string[] };
type ExplanationFields = Partial<
  Record<"summary" | "attention" | "recent_result" | "headline", ExplanationField>
>;

export function citedIncidentExplanation(
  incident: { failure: { event_id: string; label?: string }; recovery?: { event_id: string } },
  meaning?: ExplanationFields,
): ExplanationField | undefined {
  const { failure, recovery } = incident;
  if (!failure.label || !meaning) return undefined;
  const label = failure.label.toLowerCase();
  for (const field of [
    meaning.summary,
    meaning.attention,
    meaning.recent_result,
    meaning.headline,
  ]) {
    if (!field?.evidence_event_ids?.includes(failure.event_id)) continue;
    if (!field.value.toLowerCase().includes(label)) continue;
    if (
      recovery &&
      (!field.evidence_event_ids.includes(recovery.event_id) ||
        !/\bretry succeeded\b/i.test(field.value))
    )
      continue;
    return field;
  }
  return undefined;
}
