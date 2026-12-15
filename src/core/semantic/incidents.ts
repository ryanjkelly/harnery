import type { EventTypeV3, EventV3 } from "../events/v3/contract.ts";
import {
  commandErrorLabel,
  isBenignCommandMiss,
  isCommandErrorClass,
} from "../events/v3/live-observation.ts";
import { hasSpecificIncidentLabel } from "./incident-explanation.ts";

interface Reference {
  event_id: string;
  observed_at: string;
}

export interface Incident extends Reference {
  first_event_id: string;
  first_observed_at: string;
  label: string;
  reason: string;
  severity: "miss" | "failure" | "blocker";
  count: number;
  error_class?: string;
  exit_code?: number;
  recovery?: Reference;
}

export interface IncidentProjection {
  unresolved?: Incident;
  recovered?: Incident;
  miss?: Incident;
  /** Used to keep secondary activity displays consistent with the main incident. */
  miss_event_ids: string[];
  duplicate_event_ids: string[];
}

/** Shared with the dashboard's sanitized, server-side source rows. Fingerprints
 * are comparison keys only. They must never be included in an incident. */
export interface IncidentEvidence {
  event_type: EventTypeV3;
  event_id: string;
  ts: string;
  generation_id?: string;
  turn_id?: string;
  span_id?: string;
  parent_span_id?: string;
  tool_name?: string;
  tool_namespace?: string;
  executable_class?: string;
  operation_fingerprint?: { digest: string; scope: "root" | "generation"; key_epoch: string };
  outcome?: "ok" | "error" | "unknown" | "started";
  failure_outcome?: "failed" | "timed_out" | "denied" | "cancelled" | "interrupted";
  failure_class?: string;
  exit_code?: number;
  recovered?: boolean;
  telemetry_issue?: string;
}

function safeClass(value: unknown): string | undefined {
  return isCommandErrorClass(value) || value === "adapter_tool_failure" ? value : undefined;
}

/** A bounded allowlist. Never read a transcript, private failure file or command output. */
export function incidentEvidence(event: EventV3): IncidentEvidence | undefined {
  if (!("generation_id" in event.scope)) return;
  const row: IncidentEvidence = {
    event_type: event.event_type,
    event_id: event.event_id,
    ts: event.time.observed_at,
    generation_id: event.scope.generation_id,
  };
  if ("turn_id" in event.scope && event.scope.turn_id) row.turn_id = event.scope.turn_id;
  switch (event.event_type) {
    case "session.started":
    case "session.resumed":
    case "turn.started":
    case "coord.task_changed":
      return row;
    case "command.started":
    case "tool.requested":
    case "command.completed":
    case "tool.completed":
      break;
    default:
      return;
  }
  const links = event.links as { span_id: string; parent_span_id?: string };
  row.span_id = links.span_id;
  if (links.parent_span_id) row.parent_span_id = links.parent_span_id;
  if (event.provenance.attribution.state === "conflict")
    row.telemetry_issue = "attribution-conflict";
  if ("recovery" in event.payload && event.payload.recovery) row.recovered = true;
  if (event.event_type === "command.started" || event.event_type === "tool.requested") {
    const { digest, scope, key_epoch } =
      event.event_type === "command.started"
        ? event.payload.exact_command
        : event.payload.exact_input;
    row.operation_fingerprint = { digest, scope, key_epoch };
    if (event.event_type === "command.started") {
      row.tool_namespace = "command";
      row.tool_name = event.payload.executable;
      row.executable_class = event.payload.executable_class;
    } else {
      row.tool_namespace = event.payload.tool.namespace;
      row.tool_name = event.payload.tool.name;
    }
    row.outcome = "started";
    return row;
  }
  const { outcome } = event.payload;
  row.outcome = outcome === "succeeded" ? "ok" : outcome === "unknown" ? "unknown" : "error";
  if (outcome !== "succeeded" && outcome !== "unknown") row.failure_outcome = outcome;
  if (event.event_type === "command.completed") {
    row.failure_class = safeClass(event.payload.error_class);
    if (event.payload.exit_code !== undefined) row.exit_code = event.payload.exit_code;
  } else {
    row.failure_class = safeClass(event.payload.error?.class);
    const status = /^exit_([1-9]\d{0,2})$/.exec(event.payload.error?.code ?? "");
    if (status && Number(status[1]) <= 255) row.exit_code = Number(status[1]);
  }
  return row;
}

const BLOCKERS = new Set([
  "permission_denied",
  "authentication_required",
  "browser_token_missing",
  "browser_script_unverified",
  "browser_action_refused",
  "desktop_in_use",
  "firewall_blocked",
  "rate_limited",
  "page_access_denied",
  "page_unexpected_login",
  "page_bot_challenge",
]);

function failure(event: IncidentEvidence): Incident {
  const denied = event.failure_outcome === "denied";
  const timeout = event.failure_outcome === "timed_out";
  const code = event.exit_code;
  const token = safeClass(event.failure_class);
  const miss = event.failure_outcome === "failed" && isBenignCommandMiss(token, code);
  // A miss token without the required exit code is inconclusive.
  const reason = token === "search_no_match" && !miss ? undefined : token;
  const fallback = event.event_type === "command.completed" ? "Command failed" : "Tool failed";
  const label = denied
    ? "Permission denied"
    : timeout
      ? "Timed out"
      : (commandErrorLabel(reason) ?? fallback);
  return {
    event_id: event.event_id,
    observed_at: event.ts,
    first_event_id: event.event_id,
    first_observed_at: event.ts,
    count: 1,
    severity: miss ? "miss" : denied || (reason && BLOCKERS.has(reason)) ? "blocker" : "failure",
    reason: label,
    label: code === undefined ? label : `${label} (exit ${code})`,
    ...(code !== undefined ? { exit_code: code } : {}),
    ...(reason ? { error_class: reason } : {}),
  };
}

interface Attempt {
  key?: string;
  prior?: Incident;
  parent?: string;
}

/** Server-side comparison only. exact_command fingerprints argv, so the
 * executable matters even when the argument fingerprints are identical. */
export function incidentOperationKey(event: IncidentEvidence): string | undefined {
  const fp = event.operation_fingerprint;
  if (
    (event.event_type !== "command.started" && event.event_type !== "tool.requested") ||
    event.recovered ||
    event.telemetry_issue === "attribution-conflict" ||
    !fp?.digest ||
    !fp.scope ||
    !fp.key_epoch ||
    !event.tool_name ||
    event.tool_name === "unknown"
  )
    return;
  return JSON.stringify([
    event.generation_id,
    event.event_type,
    event.tool_namespace,
    event.tool_name,
    event.executable_class,
    fp.scope,
    fp.key_epoch,
    fp.digest,
  ]);
}

/** Reduce one generation in ledger order. A matching success counts only if
 * its request followed the failure. Concurrent invocations can finish in any order. */
export function projectIncidentEvidence(events: Iterable<IncidentEvidence>): IncidentProjection {
  const open = new Map<string, Attempt>();
  const superseded = new Set<string>();
  const pending = new Map<string, Incident>();
  const failedChildren = new Map<string, Incident>();
  const result: IncidentProjection = { miss_event_ids: [], duplicate_event_ids: [] };
  let generation: string | undefined;
  let turn: string | undefined;
  let recoveredKey: string | undefined;
  for (const event of events) {
    const type = event.event_type;
    if (
      event.generation_id !== generation ||
      type === "session.started" ||
      type === "session.resumed" ||
      type === "turn.started" ||
      type === "coord.task_changed"
    ) {
      // A background command may close after its task or turn has changed.
      // Its terminal belongs to the old work even when it has no turn id.
      if (event.generation_id !== generation) superseded.clear();
      else for (const span of open.keys()) superseded.add(span);
      if (type !== "coord.task_changed" || event.generation_id !== generation) {
        turn = type === "turn.started" ? event.turn_id : undefined;
      }
      generation = event.generation_id;
      open.clear();
      pending.clear();
      failedChildren.clear();
      delete result.recovered;
      delete result.miss;
      recoveredKey = undefined;
    }
    if (
      (turn && event.turn_id && turn !== event.turn_id) ||
      event.telemetry_issue === "attribution-conflict"
    )
      continue;
    if (
      type !== "command.started" &&
      type !== "tool.requested" &&
      type !== "command.completed" &&
      type !== "tool.completed"
    )
      continue;
    const command = type === "command.started" || type === "command.completed";
    const span = event.span_id && `${command ? "command" : "tool"}:${event.span_id}`;
    if (type === "command.started" || type === "tool.requested") {
      if (!span) continue;
      superseded.delete(span);
      const key = incidentOperationKey(event);
      open.set(span, {
        key,
        prior: key ? pending.get(key) : undefined,
        parent: event.parent_span_id,
      });
      continue;
    }
    if (span && superseded.delete(span)) continue;
    const attempt = span ? open.get(span) : undefined;
    if (span) open.delete(span);
    const key = event.recovered ? undefined : attempt?.key;
    const prior = key ? pending.get(key) : undefined;
    const child = !command && event.span_id ? failedChildren.get(event.span_id) : undefined;
    if (!command && event.span_id) failedChildren.delete(event.span_id);
    if (event.outcome === "ok") {
      if (
        key &&
        prior &&
        prior === attempt?.prior &&
        (event.exit_code === undefined || event.exit_code === 0)
      ) {
        pending.delete(key);
        recoveredKey = key;
        result.recovered = {
          ...prior,
          recovery: { event_id: event.event_id, observed_at: event.ts },
        };
      }
      continue;
    }
    if (
      event.outcome !== "error" ||
      event.failure_outcome === "cancelled" ||
      event.failure_outcome === "interrupted"
    )
      continue;
    const incident = failure(event);
    const parent = event.parent_span_id ?? attempt?.parent;
    if (command && parent) failedChildren.set(parent, incident);
    if (
      child &&
      // A wrapper can run more commands after a lookup. A different exit
      // status is independent evidence, even if the wrapper has no diagnosis.
      (incident.exit_code === undefined ||
        child.exit_code === undefined ||
        incident.exit_code === child.exit_code) &&
      ((incident.error_class && incident.error_class === child.error_class) ||
        !hasSpecificIncidentLabel(incident.reason))
    ) {
      result.duplicate_event_ids.push(event.event_id);
      continue;
    }
    if (incident.severity === "miss") {
      result.miss_event_ids.push(event.event_id);
      result.miss = incident;
      continue;
    }
    if (key && key === recoveredKey) delete result.recovered;
    if (prior && prior.label === incident.label && prior.error_class === incident.error_class) {
      incident.first_event_id = prior.first_event_id;
      incident.first_observed_at = prior.first_observed_at;
      incident.count = prior.count + 1;
    }
    // Move repeats to the end. A successful retry can reveal an older,
    // unrelated problem that never had its own matching retry.
    if (key) pending.delete(key);
    pending.set(key ?? event.event_id, incident);
  }
  for (const incident of pending.values()) result.unresolved = incident;
  return result;
}

export function projectIncidents(events: readonly EventV3[]): IncidentProjection {
  function* rows() {
    for (const event of events) {
      const row = incidentEvidence(event);
      if (row) yield row;
    }
  }
  return projectIncidentEvidence(rows());
}
