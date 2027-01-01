/**
 * Read-only Stop verdict (`agent-hook stop-check`).
 *
 * An adapter that cannot refuse a finished turn can still ask, before the turn
 * ends, whether a closing step is missing. This answers with the rules the real
 * Stop applies and writes nothing: no event, heartbeat, log or remediation
 * count. The Stop that follows still records the turn.
 *
 * The Stop rules read the turn's terminal event, which does not exist yet, so
 * the check adds one in memory. Anything it cannot establish allows the turn to
 * end: a wrong question costs a model call, a missed one is asked at the next
 * prompt.
 */

import type { Adapter } from "../adapter.ts";
import { textHasPlainStatusHead } from "../agents/render/status-plain.ts";
import {
  evaluateStopHookV3Events,
  type StopHookRequest,
  type StopVerdict,
} from "../agents/rules/stop-hook.ts";
import {
  assistantTextStartsWithSessionNameBlock,
  sessionNameDisplayAcceptedNames,
} from "../agents/session-name-display.ts";
import { readLiveCoordinationRow } from "../agents/state/live-coordination-view.ts";
import { observeStopGitFinalization } from "../agents/stop-finalization.ts";
import { agentsRequireGitFinalization } from "../config.ts";
import type { EventV3 } from "../events/v3/contract.ts";
import { readEventV3ControlState } from "../events/v3/control.ts";
import {
  type HookProducerStateV3,
  readHookProducerStateV3,
} from "../events/v3/producers/recorder.ts";
import { readLedgerV3 } from "../events/v3/reader.ts";
import type { ParsedPayload } from "./adapter/parse.ts";
import { resolveOwner } from "./resolve/owner.ts";
import { scanAssistantStatusBoxPresent } from "./resolve/transcript.ts";

export const STOP_CHECK_EVENT = "stop-check" as const;
export const STOP_CHECK_SCHEMA = "harnery-stop-check/v1" as const;

export interface StopCheckResult {
  schema: typeof STOP_CHECK_SCHEMA;
  /** `unavailable` means the evidence could not be read; `allow` is then true. */
  state: "evaluated" | "unavailable";
  allow: boolean;
  rule: string;
  /** Every missing closing step, by rule id. */
  missed: string[];
  reason?: string;
}

export interface StopCheckInput {
  coordRoot: string;
  adapter: Adapter;
  /** The payload the adapter will send with the real `stop`. */
  payload: ParsedPayload | null;
  workflowChild?: boolean;
  bypass?: boolean;
  nowMs?: number;
}

export function checkStop(input: StopCheckInput): StopCheckResult {
  try {
    return evaluate(input);
  } catch (error) {
    return unavailable(error instanceof Error ? error.message : String(error));
  }
}

function evaluate(input: StopCheckInput): StopCheckResult {
  const { coordRoot, adapter, payload } = input;
  const owner = resolveOwner({ payload: payload?.raw ?? null, coordRoot })?.instance_id;
  const nativeSession = payload?.session_id ?? payload?.conversation_id;
  if (!owner || !nativeSession) return unavailable("the payload names no session");

  const request: StopHookRequest = {
    rule: "stop-hook",
    instance_id: owner,
    session_id: nativeSession,
    adapter,
    now_ms: input.nowMs ?? Date.now(),
    bypass: input.bypass === true,
    workflow_child: input.workflowChild === true,
  };
  // These two need no evidence, and a worker must not wait for any.
  if (request.bypass || request.workflow_child) {
    return evaluated(evaluateStopHookV3Events(coordRoot, request, []));
  }
  const row = readLiveCoordinationRow(coordRoot, owner);
  if (!row) return unavailable("the session has no live coordination row");
  if (row.kind === "subagent" || row.kind === "transient" || row.workflow_run_id) {
    return allow("stop-check.not_a_session");
  }

  const reply = payload?.raw.last_assistant_message;
  if (typeof reply !== "string") return unavailable("the closing reply was not reported");
  const turn = readHookProducerStateV3(coordRoot, adapter, nativeSession);
  if (!turn?.current_turn_id || turn.terminal) return unavailable("no turn is open");

  const control = readEventV3ControlState(coordRoot);
  if (control.state !== "active" && control.state !== "candidate") {
    return unavailable(`V3 control state is ${control.state}`);
  }
  const ledger = readLedgerV3(
    coordRoot,
    control.state === "candidate" ? { authority: "candidate" } : undefined,
  );
  if (!ledger.complete || ledger.diagnostics.length > 0) {
    return unavailable("the V3 ledger is not authority-safe");
  }

  const openingBlocks = Array.isArray(payload?.raw.assistant_opening_blocks)
    ? payload.raw.assistant_opening_blocks.filter((text) => typeof text === "string")
    : undefined;
  const statusBox = scanAssistantStatusBoxPresent(undefined, reply);
  const evidence = turnEnd(turn, turn.current_turn_id, new Date(request.now_ms!).toISOString(), {
    status_box_present: observed(statusBox || textHasPlainStatusHead(reply)),
    status_box_present_strict: observed(statusBox),
    session_name: sessionName(row, openingBlocks),
  });
  const gitState = agentsRequireGitFinalization(coordRoot)
    ? observeStopGitFinalization(coordRoot, owner, nativeSession)
    : undefined;
  return evaluated(
    evaluateStopHookV3Events(
      coordRoot,
      { ...request, ...(gitState ? { final_git_state: gitState } : {}) },
      [...ledger.events.map(({ event }) => event), ...evidence],
    ),
  );
}

/**
 * The rows the real Stop would have appended, as far as the rules read them.
 * Tool rows can still be waiting for the next drain, so the producer's own
 * count says whether the turn used a tool.
 */
function turnEnd(
  state: HookProducerStateV3,
  turnId: string,
  observedAt: string,
  ritual: Record<string, unknown>,
): EventV3[] {
  const row = (eventType: string, payload: Record<string, unknown>) =>
    ({
      event_type: eventType,
      scope: {
        instance_id: state.instance_id,
        session_id: state.session_id,
        generation_id: state.generation_id,
        turn_id: turnId,
      },
      time: { observed_at: observedAt },
      payload,
    }) as unknown as EventV3;
  const usedTool = state.tool_call_count_turn_id === turnId && state.tool_call_count > 0;
  return [...(usedTool ? [row("tool.requested", {})] : []), row("turn.completed", { ritual })];
}

/** The same acceptance as the real Stop, without stamping the sighting. */
function sessionName(
  row: NonNullable<ReturnType<typeof readLiveCoordinationRow>>,
  openingBlocks: readonly string[] | undefined,
): Record<string, unknown> {
  const name = row.suggested_session_name;
  if (!name) return observed({ required: false, present: false });
  if (row.session_name_seen_for === name) return observed({ required: true, present: true });
  if (!openingBlocks) {
    return {
      state: "expected_but_missing",
      capability: "assistant_reply_text",
      reason: "opening_blocks_not_reported",
    };
  }
  const accepted = sessionNameDisplayAcceptedNames(row);
  return observed({
    required: true,
    present: openingBlocks.some((text) =>
      accepted.some((candidate) => assistantTextStartsWithSessionNameBlock(text, candidate)),
    ),
  });
}

function observed(value: unknown): Record<string, unknown> {
  return { state: "observed", value };
}

function evaluated(verdict: StopVerdict): StopCheckResult {
  if (verdict.rule === "stop-hook.v3_evidence_unavailable") {
    return unavailable(verdict.reason ?? verdict.rule);
  }
  return {
    schema: STOP_CHECK_SCHEMA,
    state: "evaluated",
    allow: verdict.allow,
    rule: verdict.rule,
    missed: verdict.allow ? [] : (verdict.pending_blocks ?? [verdict]).map((block) => block.rule),
    ...(!verdict.allow && verdict.reason ? { reason: verdict.reason } : {}),
  };
}

function allow(rule: string): StopCheckResult {
  return { schema: STOP_CHECK_SCHEMA, state: "evaluated", allow: true, rule, missed: [] };
}

function unavailable(reason: string): StopCheckResult {
  return {
    schema: STOP_CHECK_SCHEMA,
    state: "unavailable",
    allow: true,
    rule: "stop-check.evidence_unavailable",
    missed: [],
    reason,
  };
}
