/**
 * End-of-turn ritual verdict derived from the authoritative V3 event ledger.
 *
 * V3 keeps prompt and reply bodies private. The hook producer records only the
 * structural observations needed here: whether the reply showed the status box
 * and current session name, and whether a prompt was emitted by Harnery's own
 * Cursor remediation channel. Task and status evidence comes from the existing
 * `coord.task_changed` and `coord.status_observed` events.
 */

import {
  agentsGitSyncCommand,
  agentsRequireGitFinalization,
  endOfTurnStatusCommand,
  resolveBinName,
} from "../../config.ts";
import type { EventV3 } from "../../events/v3/contract.ts";
import { readEventV3ControlState } from "../../events/v3/control.ts";
import { liveInstanceIdV3 } from "../../events/v3/live-routing.ts";
import { readLedgerV3 } from "../../events/v3/reader.ts";
import { formatGitFinalizationFailure } from "../finalization.ts";
import { PLAIN_STATUS_MARKER } from "../render/status-plain.ts";
import { readLiveCoordinationRow } from "../state/live-coordination-view.ts";
import { resolveStatusStyle } from "../status-style.ts";
import type { StopGitFinalization } from "../stop-finalization.ts";
import { resolveTurnRange } from "../turn-range.ts";

export type { VerdictResult } from "./verdict.ts";

import type { VerdictResult } from "./verdict.ts";

/**
 * A Stop verdict plus the structure the Stop handler needs to heal it
 * (ADR 0266). `pending_blocks` lists every enforced missing step behind a
 * blocked verdict; `status_after_tools` marks a passing verdict whose closing
 * status ran before a later tool call, so the check no longer covers the end
 * of the turn.
 */
export type StopVerdict = VerdictResult & {
  pending_blocks?: VerdictResult[];
  status_after_tools?: boolean;
};

export const HEALABLE_STOP_RULES: ReadonlySet<string> = new Set([
  "stop-hook.rule_1_3",
  "stop-hook.rule_2_3",
  "stop-hook.rule_3_3",
]);

export interface StopHookRequest {
  rule: "stop-hook";
  instance_id: string;
  session_id?: string;
  adapter?: string;
  now_ms?: number;
  turn_window?: { start_ms: number; end_ms: number };
  stop_hook_active?: boolean;
  status_box_present_strict?: boolean;
  /** Current observation overrides an older failed terminal during remediation. */
  session_name_observation_unavailable?: boolean;
  bypass?: boolean;
  workflow_child?: boolean;
  /**
   * Claude Code moved this session's foreground command into the background
   * and has not yet reported it finished. Finalization cannot pass until it
   * does, so status and reply-box demands wait for the notification turn.
   */
  pending_background_handoff?: boolean;
  /** Supplemental observed state; unavailable never skips the existing ritual rules. */
  final_git_state?: StopGitFinalization;
}

export const STOP_REMEDIATION_MARKER = "[harnery:stop-remediation";

export function evaluateStopHook(coordRoot: string, req: StopHookRequest): StopVerdict {
  const unconditional = unconditionalVerdict(req);
  if (unconditional) return unconditional;

  const control = readEventV3ControlState(coordRoot);
  if (control.state !== "candidate" && control.state !== "active") {
    return evidenceUnavailable(
      `V3 control state is ${control.state}; authoritative Stop evidence is unavailable`,
    );
  }

  try {
    const ledger =
      control.state === "candidate"
        ? readLedgerV3(coordRoot, { authority: "candidate" })
        : readLedgerV3(coordRoot);
    if (!ledger.complete || ledger.diagnostics.length > 0) {
      return evidenceUnavailable(
        "V3 ledger integrity is not authority-safe; Stop remains fail-open",
      );
    }
    return evaluateStopHookV3Events(
      coordRoot,
      req,
      ledger.events.map(({ event }) => event),
    );
  } catch {
    return evidenceUnavailable("V3 ledger is not readable; Stop remains fail-open");
  }
}

/** Pure V3 evaluator used by replay and regression tests after authority checks. */
export function evaluateStopHookV3Events(
  coordRoot: string,
  req: StopHookRequest,
  events: readonly EventV3[],
): StopVerdict {
  const unconditional = unconditionalVerdict(req);
  if (unconditional) return unconditional;

  const owner = liveInstanceIdV3(req.instance_id);
  const endMs = req.turn_window?.end_ms ?? req.now_ms ?? Date.now();
  const currentTerminal = [...events]
    .reverse()
    .find(
      (event) =>
        event.event_type === "turn.completed" &&
        event.scope.instance_id === owner &&
        eventTimeMs(event) <= endMs,
    );
  if (currentTerminal?.event_type !== "turn.completed") {
    return {
      allow: true,
      exit_code: 0,
      rule: "stop-hook.no_history",
      reason: "no authoritative V3 turn terminal for this owner; nothing to evaluate",
    };
  }

  if (!("generation_id" in currentTerminal.scope)) {
    return evidenceUnavailable("turn.completed has no V3 generation scope; Stop remains fail-open");
  }
  const generationId = currentTerminal.scope.generation_id;
  const ownerEvents = events.filter(
    (event) =>
      event.scope.instance_id === owner &&
      "generation_id" in event.scope &&
      event.scope.generation_id === generationId,
  );
  const fallbackStartMs = Math.max(0, endMs - 5 * 60 * 1000);
  const continuation =
    (req.adapter === "claude-code" || req.adapter === "antigravity") &&
    req.stop_hook_active === true;
  const range = resolveTurnRange(ownerEvents, owner, endMs);
  const reopened = range ? reopenedTurnOrigin(ownerEvents, range.start, endMs) : undefined;
  const resolvedStart = reopened?.start ?? range?.start;
  const ignoredTurnIds = reopened
    ? new Set([...(range?.ignoredTurnIds ?? [])].filter((id) => !reopened.turnIds.has(id)))
    : range?.ignoredTurnIds;
  const resolvedStartMs = eventTimeMs(resolvedStart);
  const startMs =
    req.turn_window?.start_ms ??
    (Number.isFinite(resolvedStartMs) ? resolvedStartMs : fallbackStartMs);
  const inTurn = ownerEvents.filter((event) => {
    const time = eventTimeMs(event);
    return (
      Number.isFinite(time) &&
      time >= startMs &&
      time <= endMs &&
      !(
        "turn_id" in event.scope &&
        typeof event.scope.turn_id === "string" &&
        ignoredTurnIds?.has(event.scope.turn_id)
      )
    );
  });

  const policyEvents =
    continuation && resolvedStart ? originalTurnEvents(ownerEvents, resolvedStart, endMs) : inTurn;
  const usedTool = policyEvents.some((event) => event.event_type === "tool.requested");
  const cycleAnchor = remediationCycleAnchor(resolvedStart, startMs);
  const statusEvents = inTurn.filter(
    (event) =>
      event.event_type === "coord.status_observed" && event.payload.subject_instance_id === owner,
  );
  const statusChecked = statusEvents.length > 0;
  const requiredStatusChecked = agentsRequireGitFinalization(coordRoot)
    ? statusEvents.some(
        (event) =>
          event.event_type === "coord.status_observed" &&
          event.payload.status === "end_turn_checked",
      )
    : statusChecked;
  const taskSet = inTurn.some(
    (event) =>
      event.event_type === "coord.task_changed" && event.payload.subject_instance_id === owner,
  );

  const turnTerminals = inTurn.filter(
    (event): event is Extract<EventV3, { event_type: "turn.completed" }> =>
      event.event_type === "turn.completed",
  );
  const latestTerminal = turnTerminals.at(-1);
  const latestBox = observedBoolean(latestTerminal?.payload.ritual?.status_box_present_strict);
  const strictBoxObservations = turnTerminals
    .map((event) => observedBoolean(event.payload.ritual?.status_box_present_strict))
    .filter((value): value is boolean => value !== undefined);
  const currentStrictBox = continuation ? req.status_box_present_strict : undefined;
  if (latestBox === undefined && currentStrictBox === undefined) {
    return evidenceUnavailable(
      "turn.completed has no observed V3 assistant-text status-box result; Stop remains fail-open",
    );
  }

  const ackPresent = continuation
    ? strictBoxObservations.includes(true) || currentStrictBox === true
    : latestBox === true;
  const ackBlock = () => rule23Block(coordRoot, req.session_id);

  // A turn with no tool call passes (ADR 0265). Pasting a fresh status needs a
  // tool call, so demanding one here turned every reply-only turn, including
  // one opened by a background-task notification, into a forced tool turn
  // that the prompt-time ritual guidance never asked for.
  if (!usedTool) {
    return {
      allow: true,
      exit_code: 0,
      rule: "stop-hook.pure_prose_pass",
      reason: "no tool calls this turn; the end-of-turn ritual applies only to tool turns",
    };
  }

  // Collect EVERY missing signal before returning. Reporting them one at a
  // time made each additional missing signal cost a whole continuation, and
  // every continuation forks a fresh hook process: on a busy multi-agent host
  // the ritual's own enforcement became part of the hook load it polices.
  const pending: VerdictResult[] = [];
  if (!requiredStatusChecked) pending.push(rule13Block(coordRoot, req.session_id));
  if (
    agentsRequireGitFinalization(coordRoot) &&
    req.final_git_state?.state === "observed" &&
    !req.final_git_state.result.ok
  ) {
    pending.push({
      allow: false,
      exit_code: 2,
      rule: "stop-hook.git_not_finalized",
      reason: formatGitFinalizationFailure(
        req.final_git_state.result,
        resolveBinName(coordRoot),
        "stop",
        agentsGitSyncCommand(coordRoot),
      ),
    });
  }
  if (!ackPresent) pending.push(ackBlock());
  if (!taskSet) pending.push(rule33Block(coordRoot, req.session_id));

  // Claude Code can prove session-name presentation from assistant-only text.
  // Cursor cannot expose that text and Codex returned observe-only above.
  if (req.adapter !== "cursor" && !req.session_name_observation_unavailable) {
    const naming = turnTerminals
      .map((event) => observedNaming(event.payload.ritual?.session_name))
      .filter((value): value is { required: boolean; present: boolean } => value !== undefined);
    if (
      naming.some(({ required }) => required) &&
      !naming.some(({ present }) => present) &&
      !sessionNameSeenStamped(coordRoot, req.instance_id)
    ) {
      pending.push(sessionNameBlock(coordRoot, req.instance_id));
    }
  }

  // A status check run now would refuse on the in-flight commit and a box
  // cannot be issued without it, so bouncing only loops until the task ends.
  // Task and naming evidence do not depend on the task and stay enforced.
  const enforced = req.pending_background_handoff
    ? pending.filter(
        (block) =>
          block.rule !== "stop-hook.rule_1_3" &&
          block.rule !== "stop-hook.rule_2_3" &&
          block.rule !== "stop-hook.git_not_finalized",
      )
    : pending;
  const blocked = mergeStopBlocks(enforced);
  // No rerun while a backgrounded command is still running: the check would
  // refuse on its in-flight commit, which is the loop the deferral prevents.
  const staleStatus =
    !req.pending_background_handoff && statusAfterTools(inTurn, owner)
      ? { status_after_tools: true }
      : {};
  if (blocked) {
    return { ...withCycleAnchor(blocked, cycleAnchor), pending_blocks: enforced, ...staleStatus };
  }
  if (enforced.length < pending.length) return backgroundHandoffDeferred();

  return {
    allow: true,
    exit_code: 0,
    rule: "stop-hook.pass",
    ...staleStatus,
  };
}

/**
 * True when a tool was requested after the turn's last closing status check.
 * The check's own tool request precedes its status event, so only a later
 * request counts.
 */
function statusAfterTools(inTurn: readonly EventV3[], owner: string): boolean {
  let lastStatusMs = Number.NEGATIVE_INFINITY;
  let lastToolMs = Number.NEGATIVE_INFINITY;
  for (const event of inTurn) {
    const time = eventTimeMs(event);
    if (
      event.event_type === "coord.status_observed" &&
      event.payload.subject_instance_id === owner &&
      event.payload.status === "end_turn_checked"
    ) {
      lastStatusMs = Math.max(lastStatusMs, time);
    } else if (event.event_type === "tool.requested") {
      lastToolMs = Math.max(lastToolMs, time);
    }
  }
  return Number.isFinite(lastStatusMs) && lastToolMs > lastStatusMs;
}

function backgroundHandoffDeferred(): VerdictResult {
  return {
    allow: true,
    exit_code: 0,
    rule: "stop-hook.background_handoff_deferred",
    reason:
      "a command Claude Code moved to the background is still running; status and reply-box " +
      "evidence are required on the turn its completion notification starts",
  };
}

function unconditionalVerdict(req: StopHookRequest): VerdictResult | undefined {
  if (req.bypass) {
    return {
      allow: true,
      exit_code: 0,
      rule: "stop-hook.bypass",
      reason: "HARNERY_AGENT_COORD_BYPASS_STOP=1",
    };
  }
  if (req.workflow_child) {
    return {
      allow: true,
      exit_code: 0,
      rule: "stop-hook.workflow_child",
      reason: "HARNERY_WORKFLOW_CHILD=1: headless workflow child; ritual not applicable",
    };
  }
  if (req.adapter === "codex") {
    return {
      allow: true,
      exit_code: 0,
      rule: "stop-hook.codex_observe_only",
      reason: "Codex Stop continuations must not replace the user-facing answer",
    };
  }
  return undefined;
}

function originalTurnEvents(
  ownerEvents: readonly EventV3[],
  turnStart: Extract<EventV3, { event_type: "turn.started" }> | undefined,
  endMs: number,
): EventV3[] {
  if (!turnStart) return [];
  const startMs = eventTimeMs(turnStart);
  const terminal = ownerEvents.find(
    (event) => event.event_type === "turn.completed" && eventTimeMs(event) >= startMs,
  );
  const policyEndMs = terminal ? eventTimeMs(terminal) : endMs;
  return ownerEvents.filter((event) => {
    const time = eventTimeMs(event);
    return time >= startMs && time <= policyEndMs;
  });
}

type TurnStartedEvent = Extract<EventV3, { event_type: "turn.started" }>;

function turnIdOf(event: EventV3): string | undefined {
  return "turn_id" in event.scope && typeof event.scope.turn_id === "string"
    ? event.scope.turn_id
    : undefined;
}

/**
 * Find where a reopened turn really began (ADR 0265).
 *
 * After a Stop block, Claude Code's continuation opens a linked turn. When a
 * later tool call still carries the original prompt's native turn id, the
 * producer closes that continuation and starts the original turn id again
 * with no continuation link. The link walk then begins at the reopened start,
 * and evidence recorded earlier in the same prompt (the task declared before
 * the first block, a status run in the first continuation) falls outside the
 * window, so the hook repeats a demand the agent already met.
 *
 * The extension applies only when that exact pattern holds: the resolved start
 * reuses a turn id that started earlier in this generation, at least one start
 * in between continues that turn, and every start in between is either the
 * same turn id or a linked continuation. A fresh operator prompt in between
 * always has a new turn id and no link, so it stops the extension.
 */
function reopenedTurnOrigin(
  ownerEvents: readonly EventV3[],
  resolved: TurnStartedEvent,
  endMs: number,
): { start: TurnStartedEvent; turnIds: ReadonlySet<string> } | undefined {
  const reopenedId = turnIdOf(resolved);
  if (!reopenedId) return undefined;
  const starts = ownerEvents.filter(
    (event): event is TurnStartedEvent =>
      event.event_type === "turn.started" && eventTimeMs(event) <= endMs,
  );
  const resolvedIndex = starts.indexOf(resolved);
  if (resolvedIndex <= 0) return undefined;
  const originIndex = starts.findIndex((event) => turnIdOf(event) === reopenedId);
  if (originIndex < 0 || originIndex >= resolvedIndex) return undefined;

  const chain = new Set<string>([reopenedId]);
  let continued = false;
  for (const between of starts.slice(originIndex + 1, resolvedIndex)) {
    const id = turnIdOf(between);
    if (id === reopenedId) continue;
    const link = between.payload.continues_turn_id;
    if (!id || !link || !chain.has(link)) return undefined;
    chain.add(id);
    continued = true;
  }
  if (!continued) return undefined;
  return { start: starts[originIndex]!, turnIds: chain };
}

function remediationCycleAnchor(
  turnStart: Extract<EventV3, { event_type: "turn.started" }> | undefined,
  startMs: number,
): string {
  if (turnStart && "turn_id" in turnStart.scope && turnStart.scope.turn_id) {
    return turnStart.scope.turn_id;
  }
  return new Date(startMs).toISOString();
}

function withCycleAnchor(verdict: VerdictResult, anchor: string): VerdictResult {
  return { ...verdict, remediation_cycle_anchor: anchor };
}

function eventTimeMs(event: EventV3 | undefined): number {
  if (!event) return Number.NaN;
  return Date.parse(event.time.observed_at);
}

function observedBoolean(value: unknown): boolean | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const observation = value as { state?: unknown; value?: unknown };
  return observation.state === "observed" && typeof observation.value === "boolean"
    ? observation.value
    : undefined;
}

function observedNaming(value: unknown): { required: boolean; present: boolean } | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const observation = value as { state?: unknown; value?: unknown };
  if (
    observation.state !== "observed" ||
    !observation.value ||
    typeof observation.value !== "object" ||
    Array.isArray(observation.value)
  ) {
    return undefined;
  }
  const naming = observation.value as { required?: unknown; present?: unknown };
  return typeof naming.required === "boolean" && typeof naming.present === "boolean"
    ? { required: naming.required, present: naming.present }
    : undefined;
}

function evidenceUnavailable(reason: string): VerdictResult {
  return {
    allow: true,
    exit_code: 0,
    rule: "stop-hook.v3_evidence_unavailable",
    reason,
  };
}

/**
 * Remediation commands carry `--session-id` when the session id is known: the
 * remediating tool call may not descend from a pid-map-registered anchor
 * (headless children, Cursor shells), and a ppid-walk that resolves to a
 * DIFFERENT owner records evidence this verdict will never see — the block
 * then repeats forever while the agent complies every time.
 */
function sessionIdSuffix(sessionId?: string): string {
  return sessionId ? ` --session-id ${sessionId}` : "";
}

/**
 * Fold every failing end-of-turn signal into ONE verdict.
 *
 * The verdict keeps the first failure's rule id, so the `blocked_rule`
 * telemetry and the adapter's `rule=` stderr contract are unchanged; the
 * reason enumerates the rest so a single continuation can repair all of them.
 * Duplicate rules are folded so one continuation repairs every missing signal.
 */
export function mergeStopBlocks(blocks: VerdictResult[]): VerdictResult | undefined {
  let primary: VerdictResult | undefined;
  const seen = new Set<string>();
  const reasons: string[] = [];
  for (const block of blocks) {
    if (seen.has(block.rule)) continue;
    seen.add(block.rule);
    if (!primary) primary = block;
    if (block.reason) reasons.push(block.reason);
  }
  if (!primary) return undefined;
  if (reasons.length < 2) return primary;
  const numbered = reasons.map((reason, index) => `${index + 1}. ${reason}`).join("\n");
  return {
    ...primary,
    reason: `This turn cannot end yet because ${reasons.length} end-of-turn steps are missing. Do all of them now, then stop.\n${numbered}`,
  };
}

function rule13Block(coordRoot?: string, sessionId?: string): VerdictResult {
  return {
    allow: false,
    exit_code: 2,
    rule: "stop-hook.rule_1_3",
    reason: `This turn used tools but did not finish with the end-of-turn status check. Run \`${endOfTurnStatusCommand(coordRoot)}${sessionIdSuffix(sessionId)}\` as your last tool call.`,
  };
}

function rule23Block(coordRoot?: string, sessionId?: string): VerdictResult {
  // Both styles are accepted as evidence; the message names the one this
  // machine prints so the remediation matches what the agent sees (ADR 0259).
  const signal =
    resolveStatusStyle(coordRoot) === "plain"
      ? `its first line starts with \`${PLAIN_STATUS_MARKER.trim()}\``
      : "its first line starts with `┌─ agent-`";
  return {
    allow: false,
    exit_code: 2,
    rule: "stop-hook.rule_2_3",
    reason: `Your reply does not show the end-of-turn status. Paste the output of \`${endOfTurnStatusCommand(coordRoot)}${sessionIdSuffix(sessionId)}\` unchanged in a fenced code block at the end of your reply (${signal}).`,
  };
}

/**
 * A remediation stop cannot land a fresh `turn.completed`: the turn's first
 * stop closed the turn span, continuations open no new one, so the recorder
 * ignores their terminals. When that first terminal lost the transcript flush
 * race and recorded `present: false`, in-window ledger evidence can never
 * change, and the naming rule blocked every retry forever. The sighting stamp
 * on the live coordination row is the durable record that the current
 * suggested name WAS shown in an assistant reply (session-name-presence.ts
 * writes it on the first sighting), so honor it before blocking. Ledger
 * evidence stays primary; the stamp is consulted only after in-window
 * terminals said absent.
 */
function sessionNameSeenStamped(coordRoot: string, instanceId: string): boolean {
  try {
    const row = readLiveCoordinationRow(coordRoot, instanceId);
    return (
      typeof row?.suggested_session_name === "string" &&
      row.suggested_session_name.length > 0 &&
      row.session_name_seen_for === row.suggested_session_name
    );
  } catch {
    return false;
  }
}

function sessionNameBlock(coordRoot: string, instanceId: string): VerdictResult {
  let name: string | undefined;
  try {
    name = readLiveCoordinationRow(coordRoot, instanceId)?.suggested_session_name;
  } catch {
    // The ledger evidence still authorizes the block; the cache is UX only.
  }
  // The first post-mint reply was already rejected. Repeating its title later
  // cannot change that evidence; the JSON retry result opens a new window.
  const instruction = `Run \`${resolveBinName(coordRoot)} agents suggest-name --json\` as your only tool call, then show its suggested_session_name unchanged by itself in a fenced code block${name ? `: ${name}` : "."}`;
  return {
    allow: false,
    exit_code: 2,
    rule: "stop-hook.session_name",
    reason: `Your replies have not shown this session's name yet. ${instruction}`,
  };
}

function rule33Block(coordRoot?: string, sessionId?: string): VerdictResult {
  return {
    allow: false,
    exit_code: 2,
    rule: "stop-hook.rule_3_3",
    reason: `This turn used tools but did not declare what you are working on. Run \`${resolveBinName(coordRoot)} agents set-task${sessionIdSuffix(sessionId)} "<short focus>"\`.`,
  };
}
