/**
 * Match a file change to the agent whose write tool named that file.
 *
 * Agent hooks record `tool.requested` events with `payload.targets[]`
 * (`access: "write"`, `display: <project-relative path>`) just before the
 * tool writes. A change is credited to the newest such event for the same
 * path inside a short window. Bash-driven writes carry no targets and stay
 * unattributed, as do edits from people and scripts.
 */

export interface WriteIntent {
  path: string;
  instanceId: string;
  at: number;
  tool: string | null;
}

/** How far before the save a write request still counts. */
export const ATTRIBUTION_WINDOW_MS = 30_000;
/** Allowed clock slack after the save. */
export const ATTRIBUTION_SLACK_MS = 2_000;

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function relativize(display: string, projectRoot: string): string | null {
  let value = display.replace(/\\/g, "/");
  const root = projectRoot.replace(/\\/g, "/").replace(/\/+$/, "");
  if (value.startsWith("/")) {
    if (!value.startsWith(`${root}/`)) return null;
    value = value.slice(root.length + 1);
  }
  value = value.replace(/^\.\//, "");
  return value.length > 0 ? value : null;
}

/** Parse NDJSON ledger text into write intents. Malformed lines are skipped. */
export function parseWriteIntents(text: string, projectRoot: string): WriteIntent[] {
  const intents: WriteIntent[] = [];
  for (const line of text.split("\n")) {
    // Cheap prefilter: most ledger lines are not write requests.
    if (!line.includes('"tool.requested"') || !line.includes('"write"')) continue;
    let event: Record<string, unknown> | null;
    try {
      event = asRecord(JSON.parse(line));
    } catch {
      continue;
    }
    if (event?.event_type !== "tool.requested") continue;
    const payload = asRecord(event.payload);
    const instanceId = asRecord(event.scope)?.instance_id;
    const recordedAt = asRecord(event.time)?.recorded_at;
    if (!payload || typeof instanceId !== "string" || typeof recordedAt !== "string") continue;
    const at = Date.parse(recordedAt);
    if (!Number.isFinite(at) || !Array.isArray(payload.targets)) continue;
    const toolName = asRecord(payload.tool)?.name;
    for (const raw of payload.targets) {
      const target = asRecord(raw);
      if (target?.access !== "write" || typeof target.display !== "string") continue;
      const path = relativize(target.display, projectRoot);
      if (!path) continue;
      intents.push({
        path,
        instanceId,
        at,
        tool: typeof toolName === "string" ? toolName : null,
      });
    }
  }
  return intents;
}

/** The newest intent for `path` that falls inside the attribution window. */
export function matchWriteIntent(
  intents: readonly WriteIntent[],
  path: string,
  changedAt: number,
): WriteIntent | null {
  let best: WriteIntent | null = null;
  for (const intent of intents) {
    if (intent.path !== path) continue;
    if (intent.at < changedAt - ATTRIBUTION_WINDOW_MS) continue;
    if (intent.at > changedAt + ATTRIBUTION_SLACK_MS) continue;
    if (!best || intent.at > best.at) best = intent;
  }
  return best;
}
