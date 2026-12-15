import type { CodecRuntimeValue } from "./contracts";

export const FIELDS = ["harness", "model", "effort", "speed"] as const;
export type RuntimeField = (typeof FIELDS)[number];

export function modelLabel(model: string, effort: string | null | undefined): string {
  const suffix = effort?.trim().toLowerCase();
  if (!suffix || suffix === "unknown-effort" || !model.toLowerCase().endsWith(`-${suffix}`)) {
    return model;
  }
  return model.slice(0, -suffix.length - 1) || model;
}

export function reportedRuntime(runtime?: CodecRuntimeValue) {
  const read = (field: RuntimeField) => {
    const value = runtime?.[field]?.trim();
    return value && value !== `unknown-${field}` ? value : null;
  };
  return {
    harness: read("harness"),
    model: read("model"),
    effort: read("effort"),
    speed: read("speed"),
  };
}

// Only shorten an effort or speed suffix when that setting was reported.
// Keep the raw identifier in telemetry and the full base name in the tooltip.
export function badgeModel(runtime: ReturnType<typeof reportedRuntime>) {
  const { model, effort, speed } = runtime;
  if (!model) return null;
  const base = modelLabel(modelLabel(model, speed), effort);
  const name = base.split("/").at(-1) || base;
  const parts = name.toLowerCase().split(/[-_\s]+/);
  const version = name.match(/\d+(?:[.-]\d{1,2}(?!\d))?/)?.[0].replace("-", ".") ?? "";
  const variant = parts.findLast((token) =>
    [
      "opus",
      "sonnet",
      "haiku",
      "astra",
      "sol",
      "neon",
      "flash",
      "pro",
      "mini",
      "nano",
      "codex",
      "lite",
    ].includes(token),
  );
  const initials = parts
    .filter((part) => /^[a-z]/.test(part))
    .map((p) => p[0])
    .join("");
  const code = version
    ? (variant?.[0] ?? initials.slice(0, 2)) + version
    : initials.length >= 2
      ? initials
      : name;
  return { base, code: code.toUpperCase().slice(0, 5) };
}

export const EFFORT_LEVELS = ["none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"];

/** Cursor makes tuning part of its canonical model id. Other adapters carry
 * observed tuning on their runtime attestation instead; this derivation is
 * the fallback for Cursor evidence that predates observed tuning. Absent
 * values remain null instead of being guessed. */
export function tuningFromModel(
  harness: string | null,
  model: string | null,
): Pick<CodecRuntimeValue, "effort" | "speed"> {
  if (harness !== "cursor" || !model) return { effort: null, speed: null };
  const tokens = model.toLowerCase().split("-");
  let effort: string | null = null;
  for (let index = tokens.length - 1; index >= 0; index -= 1) {
    const token = tokens[index];
    if (token && EFFORT_LEVELS.includes(token)) {
      effort = token;
      break;
    }
  }
  return { effort, speed: tokens.includes("fast") ? "fast" : null };
}
