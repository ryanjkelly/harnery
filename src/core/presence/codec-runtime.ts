/** Only display identifiers may cross the presence boundary. Apply this
 * allowlist both before publishing and when reading a peer's cached JSON. */
export function codecRuntimeFields(raw: Record<string, unknown>) {
  const token = (value: unknown) =>
    typeof value === "string" && /^[a-zA-Z0-9][a-zA-Z0-9._+-]{0,127}$/.test(value)
      ? value
      : undefined;
  const model =
    typeof raw.model === "string" &&
    raw.model.length <= 128 &&
    raw.model !== "unknown-model" &&
    /^[a-zA-Z0-9][a-zA-Z0-9._+-]*(?:\/[a-zA-Z0-9][a-zA-Z0-9._+-]*)?(?::[a-zA-Z0-9._+-]+)?$/.test(
      raw.model,
    )
      ? raw.model
      : undefined;
  const provider = model && token(raw.model_provider);
  const version = token(raw.harness_version);
  const effort = token(raw.effort);
  const speed = token(raw.speed);
  return {
    ...(version && { harness_version: version }),
    ...(model && { model }),
    ...(provider && { model_provider: provider }),
    ...(effort && { effort }),
    ...(speed && { speed }),
  };
}
