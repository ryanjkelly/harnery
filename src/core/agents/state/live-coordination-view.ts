import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { EVENT_ADAPTER_IDS_V3, type EventAdapterIdV3 } from "../../events/v3/adapter-id.ts";
import {
  type CoordinationGenerationViewV3,
  type CoordinationViewV3,
  readCoordinationViewV3,
  requireAuthoritySafeCoordinationViewV3,
} from "../../events/v3/coordination-view.ts";
import {
  liveInstanceIdV3,
  nativeInstanceIdV3,
  observeLiveEventLedgerRouteV3,
} from "../../events/v3/live-route-observer.ts";
import { type Heartbeat, readHeartbeat } from "./heartbeat-reader.ts";
import { resolveName } from "./names.ts";
import { listWaitingParents } from "./open-work.ts";
import { recallSessionTitle } from "./session-title-memory.ts";

/**
 * Heartbeat files are disposable V3 caches. These bindings prevent a stale
 * row from a prior generation from being mistaken for current authority.
 */
export interface V3HeartbeatMaterialization extends Heartbeat {
  schema_version: 2;
  v3_instance_id: `inst_${string}`;
  v3_generation_id: `gen_${string}`;
  v3_projection_event_id: string;
  v3_task_state: "set" | "cleared";
}

/** Index exact generations; a current replacement never erases its terminal predecessor. */
export function indexCoordinationGenerationsV3(
  view: CoordinationViewV3,
): ReadonlyMap<string, CoordinationGenerationViewV3> {
  return new Map(
    [...Object.values(view.terminal_generations), ...Object.values(view.instances)].map(
      (generation) => [generation.generation_id, generation],
    ),
  );
}

/** Read the live coordination rows through the hard-cut ledger route. */
export function readLiveCoordinationRows(coordRoot: string): V3HeartbeatMaterialization[] {
  const route = observeLiveEventLedgerRouteV3(coordRoot);
  if (route.state === "blocked") return [];
  let view: CoordinationViewV3;
  try {
    view = requireAuthoritySafeCoordinationViewV3(readCoordinationViewV3(coordRoot));
  } catch {
    return [];
  }
  const caches = readV3Caches(coordRoot);
  const byGeneration = indexCoordinationGenerationsV3(view);
  return Object.values(view.instances)
    .filter((generation) => generation.authority_eligible)
    .map((generation) => {
      const parent = generation.parent_generation_id
        ? byGeneration.get(generation.parent_generation_id)
        : undefined;
      return projectHeartbeatV3(
        coordRoot,
        generation,
        matchingCache(caches, generation),
        undefined,
        parent,
      );
    });
}

/**
 * Ended sessions that a helper is still working for (ADR 0317). Presentation
 * only: these rows are not live and must never take part in claim decisions.
 */
export function readWaitingParentRows(coordRoot: string): V3HeartbeatMaterialization[] {
  const waiting = listWaitingParents(coordRoot);
  if (waiting.length === 0) return [];
  try {
    const view = requireAuthoritySafeCoordinationViewV3(readCoordinationViewV3(coordRoot));
    return waiting.flatMap(({ instance_id }) => {
      const id = liveInstanceIdV3(instance_id);
      if (view.instances[id]) return [];
      const ended = Object.values(view.terminal_generations)
        .filter((generation) => generation.instance_id === id)
        .sort((a, b) => b.last_observed_at.localeCompare(a.last_observed_at))[0];
      return ended ? [projectHeartbeatV3(coordRoot, ended, undefined, instance_id)] : [];
    });
  } catch {
    return [];
  }
}

/** Read one current row from the authority-safe V3 projection. */
export function readLiveCoordinationRow(
  coordRoot: string,
  nativeInstanceId: string,
): V3HeartbeatMaterialization | null {
  const route = observeLiveEventLedgerRouteV3(coordRoot);
  if (route.state === "blocked") return null;
  try {
    const view = requireAuthoritySafeCoordinationViewV3(readCoordinationViewV3(coordRoot));
    const generation = view.instances[liveInstanceIdV3(nativeInstanceId)];
    if (!generation?.authority_eligible) return null;
    const cache = readHeartbeat(coordRoot, nativeInstanceId);
    const parent = generation.parent_generation_id
      ? indexCoordinationGenerationsV3(view).get(generation.parent_generation_id)
      : undefined;
    return projectHeartbeatV3(
      coordRoot,
      generation,
      isCurrentV3HeartbeatCache(cache, generation) ? cache : undefined,
      nativeInstanceId,
      parent,
    );
  } catch {
    return null;
  }
}

/**
 * Resolve the adapter from the current authority-safe V3 generation. A live
 * V3 generation is stronger evidence than a missing or stale heartbeat, so
 * callers must never substitute another adapter when this function succeeds.
 */
export function liveCoordinationAdapterV3(
  coordRoot: string,
  nativeInstanceId: string,
): EventAdapterIdV3 | null {
  const route = observeLiveEventLedgerRouteV3(coordRoot);
  if (route.state === "blocked") throw new Error(`event_v3_coordination_view:${route.reason}`);
  const view = requireAuthoritySafeCoordinationViewV3(readCoordinationViewV3(coordRoot));
  const generation = view.instances[liveInstanceIdV3(nativeInstanceId)];
  if (!generation?.authority_eligible) return null;
  const adapter = observedAdapterV3(generation);
  if (!isAdapterV3(adapter)) {
    throw new Error("event_v3_coordination_view:adapter_not_observed");
  }
  return adapter;
}

function readCacheRows(coordRoot: string): Heartbeat[] {
  const dir = join(coordRoot, ".harnery", "active");
  if (!existsSync(dir)) return [];
  const rows: Heartbeat[] = [];
  for (const file of readdirSync(dir)) {
    if (!file.endsWith(".json")) continue;
    try {
      rows.push(JSON.parse(readFileSync(join(dir, file), "utf8")) as Heartbeat);
    } catch {
      // A partial heartbeat is ignored exactly as before.
    }
  }
  return rows;
}

function readV3Caches(coordRoot: string): Heartbeat[] {
  return readCacheRows(coordRoot).filter(
    (row) => row.schema_version === 2 && typeof row.v3_generation_id === "string",
  );
}

function matchingCache(
  caches: Heartbeat[],
  generation: CoordinationGenerationViewV3,
): Heartbeat | undefined {
  return caches.find((cache) => isCurrentV3HeartbeatCache(cache, generation));
}

export function isCurrentV3HeartbeatCache(
  cache: Heartbeat | null | undefined,
  generation: CoordinationGenerationViewV3,
): cache is Heartbeat {
  return (
    cache?.schema_version === 2 &&
    cache.v3_instance_id === generation.instance_id &&
    cache.v3_generation_id === generation.generation_id
  );
}

export function projectHeartbeatV3(
  coordRoot: string,
  generation: CoordinationGenerationViewV3,
  cache: Heartbeat | undefined,
  nativeInstanceId: string | undefined,
  parent?: CoordinationGenerationViewV3,
): V3HeartbeatMaterialization {
  const adapter = observedAdapterV3(generation) ?? cache?.platform ?? "unknown";
  const model = observedModel(generation) ?? cache?.model ?? "";
  const instanceId =
    nativeInstanceId ?? cache?.instance_id ?? nativeInstanceIdV3(generation.instance_id);
  const durableIdentity = resolveName(
    coordRoot,
    instanceId,
    cache?.session_id ?? generation.session_id,
  );
  const taskIsSet = generation.task_state === "set";
  // The stale sweep deletes an idle session's cache; its title state survives
  // in the durable title memory, so a row read before the cache is rebuilt
  // still carries the title (session-title-memory.ts).
  const naming: Partial<Heartbeat> =
    cache ??
    // The generation's session id is a hashed ledger id, not the native id
    // the memory stores; the instance id already names the native session.
    recallSessionTitle(coordRoot, instanceId, undefined, durableIdentity?.name || undefined);
  const lifecycle = isLifecycleState(generation.lifecycle_state)
    ? generation.lifecycle_state
    : "active";
  return {
    schema_version: 2,
    instance_id: instanceId,
    session_id: parent?.session_id ?? generation.session_id,
    native_session_id: cache?.session_id,
    name: cache?.name || durableIdentity?.name,
    kind:
      cache?.kind ??
      durableIdentity?.kind ??
      ((generation.parent_generation_id || generation.delegation_id) &&
      generation.parent_link !== "delegation_key"
        ? "subagent"
        : generation.workflow_id
          ? "workflow-child"
          : "session"),
    agent_id: cache?.agent_id ?? durableIdentity?.agent_id,
    model,
    platform: adapter,
    started_at: generation.started_at,
    last_heartbeat: generation.last_observed_at,
    files_touched: generation.files_touched,
    ...(taskIsSet && cache?.task ? { task: cache.task } : {}),
    task_updated_at: taskIsSet ? cache?.task_updated_at : null,
    activity: generation.activity === "terminal" ? "idle" : generation.activity,
    activity_updated_at: generation.last_observed_at,
    activity_source: "event-v3-coordination-view",
    task_state: lifecycle,
    task_state_updated_at: generation.lifecycle_state_updated_at,
    task_state_reason: lifecycle === "blocked" ? cache?.task_state_reason : undefined,
    suggested_session_name: naming.suggested_session_name,
    session_name_seen_at: naming.session_name_seen_at,
    session_name_seen_for: naming.session_name_seen_for,
    session_name_display_requested_for: naming.session_name_display_requested_for,
    session_name_display_reminders: naming.session_name_display_reminders,
    session_title_surface: naming.session_title_surface,
    session_title_client_thread: naming.session_title_client_thread,
    session_title_applied_for: naming.session_title_applied_for,
    session_title_fallback_for: naming.session_title_fallback_for,
    workflow_run_id: generation.run_id,
    workflow_agent_id: generation.workflow_agent_id,
    parent_instance_id: parent ? nativeInstanceIdV3(parent.instance_id) : undefined,
    v3_instance_id: generation.instance_id as `inst_${string}`,
    v3_generation_id: generation.generation_id as `gen_${string}`,
    v3_projection_event_id: generation.last_event_id,
    v3_task_state: taskIsSet ? "set" : "cleared",
  };
}

export function observedAdapterV3(generation: CoordinationGenerationViewV3): string | undefined {
  const observation = generation.runtime_attestation.adapter;
  return observation.state === "observed" ? observation.value.id : undefined;
}

export function isAdapterV3(value: string | undefined): value is EventAdapterIdV3 {
  return (EVENT_ADAPTER_IDS_V3 as readonly string[]).includes(value ?? "");
}

function observedModel(generation: CoordinationGenerationViewV3): string | undefined {
  const observation = generation.runtime_attestation.model;
  return observation.state === "observed" ? observation.value.id : undefined;
}

function isLifecycleState(value: string | undefined): value is "active" | "blocked" | "done" {
  return value === "active" || value === "blocked" || value === "done";
}

/** Why a still-live V3 generation has lost coordination authority. */
export interface LiveAuthorityBlockV3 {
  generation_id: string;
  scope: "generation" | "ledger";
  diagnostics: { code: string; event_id?: string }[];
}

/**
 * Explain an authority refusal for a generation that is still live. Callers
 * reach this after a lookup came back empty; without it the caller sees only
 * "missing", which reads like an ended session and points at a reopen that
 * cannot apply. Returns null when no live generation exists or nothing blocks.
 */
export function liveAuthorityBlockV3(
  coordRoot: string,
  nativeInstanceId: string,
): LiveAuthorityBlockV3 | null {
  let view: CoordinationViewV3;
  try {
    if (observeLiveEventLedgerRouteV3(coordRoot).state === "blocked") return null;
    view = readCoordinationViewV3(coordRoot);
  } catch {
    return null;
  }
  const generation = view.instances[liveInstanceIdV3(nativeInstanceId)];
  if (generation?.phase !== "live" || generation.authority_eligible) return null;
  const own = (view.diagnostics_by_generation[generation.generation_id] ?? []).filter(
    (diagnostic) => diagnostic.authority_blocking,
  );
  const blocking = own.length
    ? own
    : view.global_diagnostics.filter((diagnostic) => diagnostic.authority_blocking);
  if (!blocking.length) return null;
  return {
    generation_id: generation.generation_id,
    scope: own.length ? "generation" : "ledger",
    diagnostics: blocking.map((diagnostic) => ({
      code: diagnostic.source_code
        ? `${diagnostic.code}:${diagnostic.source_code}`
        : diagnostic.code,
      ...(diagnostic.event_id ? { event_id: diagnostic.event_id } : {}),
    })),
  };
}

/** One-line description of a live authority block, naming codes and events. */
export function describeLiveAuthorityBlockV3(block: LiveAuthorityBlockV3): string {
  const byCode = new Map<string, string[]>();
  for (const { code, event_id } of block.diagnostics) {
    const events = byCode.get(code) ?? [];
    if (event_id) events.push(event_id);
    byCode.set(code, events);
  }
  const parts = [...byCode].map(([code, events]) => {
    const shown = events.slice(0, 2).join(", ");
    const more = events.length > 2 ? `, +${events.length - 2} more` : "";
    return events.length ? `${code} ×${events.length} (${shown}${more})` : code;
  });
  const where =
    block.scope === "generation"
      ? `the event ledger holds ${block.diagnostics.length} authority-blocking diagnostic(s) for it`
      : "the event ledger holds authority-blocking diagnostics that block every generation";
  return `generation ${block.generation_id} is still live, but ${where}: ${parts.join("; ")}`;
}

/** Recovery pointer for a live authority block, in place of the reopen hint. */
export function liveAuthorityBlockHintV3(binName: string): string {
  return (
    `\`${binName} agents lifecycle active\` cannot help because it only reopens an ended ` +
    `generation; \`${binName} agents health\` lists the diagnostics`
  );
}
