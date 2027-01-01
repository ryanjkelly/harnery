import type { Adapter } from "../../adapter.ts";
import type { ParsedPayload } from "../../hooks/adapter/parse.ts";
import {
  readSettledEventV3ControlStateV3,
  refreshIncompatibleEventLedgerV3,
  repairStrandedEventLedgerV3Candidate,
  rotateOversizedEventLedgerV3,
} from "./bootstrap.ts";
import type { EventV3 } from "./contract.ts";
import {
  type EventV3ControlState,
  eventV3ControlSchemaRefreshableV3,
  readEventV3ControlState,
} from "./control.ts";
import { repairEventV3ControlPair } from "./control-writer.ts";
import {
  type LiveEventLedgerRouteV3,
  liveEventLedgerRouteFromControlV3,
  liveInstanceIdV3,
  runtimeCapabilityProfileCurrentV3,
} from "./live-route-observer.ts";
import type { HookSignalV3 } from "./producers/hook.ts";
import type { TurnRitualEvidenceV3 } from "./producers/hook-base.ts";
import {
  type ReconcilePendingRuntimeContextV3Result,
  type RecordHookSignalV3Result,
  type ReopenedSessionV3,
  reconcilePendingRuntimeContextV3,
  recordDelegatedChildSessionV3,
  recordHookSignalV3,
} from "./producers/recorder.ts";
import { livePlatformV3 } from "./runtime-identity.ts";

export {
  type LiveEventLedgerRouteV3,
  liveInstanceIdV3,
  nativeInstanceIdV3,
} from "./live-route-observer.ts";
export { liveEventV3BuildId, livePlatformV3 } from "./runtime-identity.ts";

export const LIVE_HOOK_V3_PRODUCER_ID = "prd_agent-hook" as const;
export const LIVE_COMMAND_V3_PRODUCER_ID = "prd_session-tee" as const;

export type LiveEpochReplacedHandlerV3 = (
  coordRoot: string,
  reopened: readonly ReopenedSessionV3[],
) => void;

let epochReplacedHandler: LiveEpochReplacedHandlerV3 | undefined;
let epochReplacedHandlerRunning = false;

/**
 * Register what runs after this process replaced an epoch on the route
 * boundary. The ledger reopens the sessions; their tasks and claims live in a
 * layer above it, which registers itself here so that no route caller has to
 * remember them. The handler's own route lookups do not run it again.
 */
export function onLiveEpochReplacedV3(handler: LiveEpochReplacedHandlerV3): void {
  epochReplacedHandler = handler;
}

function notifyEpochReplaced(coordRoot: string, reopened: readonly ReopenedSessionV3[] = []): void {
  if (!epochReplacedHandler || epochReplacedHandlerRunning || reopened.length === 0) return;
  epochReplacedHandlerRunning = true;
  try {
    epochReplacedHandler(coordRoot, reopened);
  } catch {
    // The epoch serves without it; each owner's next hook restores its own state.
  } finally {
    epochReplacedHandlerRunning = false;
  }
}

/** How long a signal waits for the process that is replacing the epoch. */
const CUTOVER_WAIT_MS = 3_000;

/**
 * Replace an epoch this runtime cannot use, or wait for the process that is
 * doing so. Several sessions reach a new release at once and one of them gets
 * the lease; the others would otherwise drop the signal they came with.
 */
function refreshForThisRuntime(
  coordRoot: string,
):
  | Extract<EventV3ControlState, { state: "active" }>
  | Extract<LiveEventLedgerRouteV3, { state: "blocked" }> {
  const deadline = Date.now() + CUTOVER_WAIT_MS;
  for (;;) {
    try {
      const refreshed = refreshIncompatibleEventLedgerV3(coordRoot);
      notifyEpochReplaced(coordRoot, refreshed.reopened_sessions);
      return refreshed.control;
    } catch (error) {
      // The winner keeps the lease while it reopens sessions, but its epoch
      // already serves by then.
      const control = readEventV3ControlState(coordRoot);
      if (control.state === "active" && runtimeCapabilityProfileCurrentV3(control)) return control;
      const message = error instanceof Error ? error.message : String(error);
      if (!/\bevent-v3-bootstrap\b/.test(message) || Date.now() >= deadline) {
        return { state: "blocked", reason: `runtime_refresh_failed:${message}` };
      }
    }
  }
}

/**
 * Resolve the V3-only ledger route. A root without an initialized V3 control
 * packet is blocked; no mutating producer may fall back to an older ledger.
 * Manifest-first crashes are repaired from the immutable packet and every
 * other invalid state closes the writer gate.
 *
 * `rotate: false` leaves an oversized epoch for the next hook. A hook with only
 * a few seconds must not start moving a large ledger.
 */
export function resolveLiveEventLedgerRouteV3(
  coordRoot: string,
  options: { rotate?: boolean } = {},
): LiveEventLedgerRouteV3 {
  // A half-replaced epoch is not a fault while another process is replacing it.
  let control = readSettledEventV3ControlStateV3(coordRoot, CUTOVER_WAIT_MS);
  if (control.state === "closed") return { state: "blocked", reason: "v3_not_initialized" };
  if (control.state === "repairable") control = repairEventV3ControlPair(coordRoot);
  // Only an epoch whose genesis precedes a breaking schema change, or whose
  // capability profile is stale, is refreshed. An epoch holding a schema or a
  // capability profile this runtime does not know blocks it with
  // `epoch_schema_unknown` or `epoch_capability_unknown`; nothing is appended,
  // archived or replaced.
  if (
    eventV3ControlSchemaRefreshableV3(control) ||
    ((control.state === "candidate" || control.state === "active") &&
      !runtimeCapabilityProfileCurrentV3(control))
  ) {
    const refreshed = refreshForThisRuntime(coordRoot);
    if (refreshed.state === "blocked") return refreshed;
    control = refreshed;
  }
  if (control.state === "candidate") {
    // An epoch is created and activated as one locked step, so a candidate on
    // this boundary is a stranded epoch: a crashed or failed activation that
    // every later hook would otherwise keep serving with a candidate-only
    // write gate. Finish it here. A live bootstrap lease or any other refusal
    // leaves the candidate serving and the next boundary retries.
    control = repairStrandedEventLedgerV3Candidate(coordRoot).control;
  }
  if (options.rotate !== false && (control.state === "active" || control.state === "candidate")) {
    // Bound the epoch every producer must re-validate: an oversized active
    // segment rotates into the archive here, on the shared route boundary.
    // Rotation failure never blocks recording; the current epoch stays live.
    try {
      const rotated = rotateOversizedEventLedgerV3(coordRoot);
      if (rotated.state === "rotated" && rotated.control) {
        control = rotated.control;
        notifyEpochReplaced(coordRoot, rotated.reopened_sessions);
      }
    } catch {
      // The oversized epoch keeps serving; the next route resolution retries.
    }
  }
  return liveEventLedgerRouteFromControlV3(control);
}

export function hookSignalV3(eventName: string): HookSignalV3 | undefined {
  switch (eventName) {
    case "session-start":
    case "session-end":
    case "user-prompt-submit":
    case "after-agent-response":
    case "stop":
    case "stop-failure":
    case "pre-tool-use":
    case "post-tool-use":
    case "post-tool-use-failure":
    case "permission-request":
    case "sub-agent-start":
    case "sub-agent-stop":
    case "pre-compact":
    case "post-compact":
      return eventName;
    case "before-shell-execution":
      return "pre-tool-use";
    case "after-shell-execution":
      return "post-tool-use";
    default:
      return undefined;
  }
}

/**
 * Tool lifecycle hooks may stop after publishing their event to the durable
 * ready WAL. The next non-tool hook drains the causal batch into the active
 * ledger, avoiding one global append-lease cycle for every tool boundary.
 */
export function liveHookSignalDefersDrainV3(eventName: string, override?: string): boolean {
  if (override === "1") return true;
  if (override === "0") return false;
  const signal = hookSignalV3(eventName);
  return (
    signal === "pre-tool-use" || signal === "post-tool-use" || signal === "post-tool-use-failure"
  );
}

export function recordLiveHookSignalV3(input: {
  coordRoot: string;
  route: Extract<LiveEventLedgerRouteV3, { state: "v3" }>;
  eventName: string;
  payload: ParsedPayload | null;
  adapter: Adapter;
  instanceId: string;
  run_id?: `run_${string}`;
  workflow_id?: `wf_${string}`;
  workflow_agent_id?: string;
  bridge?: "codex-wsl";
  monotonic_ns?: string;
  hook_name?: string;
  hook_duration_ms?: number;
  stop_remediation?: boolean;
  turn_ritual?: TurnRitualEvidenceV3;
  defer_drain?: boolean;
  /** Stop once the signal is durable; `drainHookSessionIntakeV3` records it. */
  queue_only?: boolean;
}): RecordHookSignalV3Result | { state: "ignored" } {
  const signal = hookSignalV3(input.eventName);
  if (!signal) return { state: "ignored" };
  const nativeChild = input.payload?.subagent_id ?? input.payload?.agent_id;
  const childOwnsSignal =
    signal !== "sub-agent-start" &&
    signal !== "sub-agent-stop" &&
    nativeChild !== undefined &&
    liveInstanceIdV3(input.instanceId) === liveInstanceIdV3(nativeChild);
  const payload = input.payload
    ? childOwnsSignal
      ? {
          ...input.payload,
          session_id: nativeChild,
          conversation_id: undefined,
          parent_session_id: input.payload.session_id ?? input.payload.conversation_id,
        }
      : input.payload
    : { raw: {} };
  return recordHookSignalV3({
    coordRoot: input.coordRoot,
    mode: input.route.mode,
    signal,
    payload,
    adapter: input.adapter,
    instance_id: liveInstanceIdV3(input.instanceId),
    run_id: input.run_id,
    workflow_id: input.workflow_id,
    workflow_agent_id: input.workflow_agent_id,
    producer_id: LIVE_HOOK_V3_PRODUCER_ID,
    build_id: input.route.build_id,
    platform: livePlatformV3(),
    ...(input.bridge ? { bridge: input.bridge } : {}),
    monotonic_ns: input.monotonic_ns,
    hook_name: input.hook_name,
    hook_duration_ms: input.hook_duration_ms,
    stop_remediation: input.stop_remediation,
    turn_ritual: input.turn_ritual,
    ...(input.defer_drain ? { writerOptions: { deferDrain: true } } : {}),
    ...(input.queue_only ? { intake: "queue_only" as const } : {}),
  });
}

export function reconcileLivePendingRuntimeContextV3(input: {
  coordRoot: string;
  route: Extract<LiveEventLedgerRouteV3, { state: "v3" }>;
  nativeSessionId: string;
  finalAttempt?: boolean;
}): ReconcilePendingRuntimeContextV3Result {
  return reconcilePendingRuntimeContextV3({
    coordRoot: input.coordRoot,
    mode: input.route.mode,
    nativeSessionId: input.nativeSessionId,
    producer_id: LIVE_HOOK_V3_PRODUCER_ID,
    build_id: input.route.build_id,
    platform: livePlatformV3(),
    finalAttempt: input.finalAttempt,
  });
}

/**
 * Open the child generation named by a native SubagentStart event.
 *
 * The parent producer owns the delegation span and mints its child generation
 * id. This second crash-safe session-start gives that exact generation its own
 * producer authority, so later child tool hooks can resolve away from the
 * parent session and the disposable heartbeat projection has a real source.
 */
export function recordLiveDelegatedChildSessionV3(input: {
  coordRoot: string;
  route: Extract<LiveEventLedgerRouteV3, { state: "v3" }>;
  parentEvent: Extract<EventV3, { event_type: "agent.started" }>;
  payload: ParsedPayload;
  adapter: Adapter;
  bridge?: "codex-wsl";
  monotonic_ns?: string;
}): RecordHookSignalV3Result | { state: "ignored" } {
  return recordDelegatedChildSessionV3(
    {
      coordRoot: input.coordRoot,
      mode: input.route.mode,
      adapter: input.adapter,
      payload: input.payload,
      producer_id: LIVE_HOOK_V3_PRODUCER_ID,
      build_id: input.route.build_id,
      platform: livePlatformV3(),
      bridge: input.bridge,
      monotonic_ns: input.monotonic_ns,
    },
    input.parentEvent,
  );
}
