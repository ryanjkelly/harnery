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
