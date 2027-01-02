/**
 * UserPromptSubmit UX renderer. Combines the peer-refresh dedup, the
 * cross-adapter first-session naming nudge,
 * the Cursor/Codex set-task staleness nudge, a host-configured prompt reminder,
 * and the Codex status-footer reminder.
 * agent-hook's turn.started post-emit handler calls this
 * and forwards the result as the adapter-shaped additionalContext payload.
 *
 * Four subsections combined into one additionalContext payload:
 *   1. Peer table: re-emits only when a live peer arrives or leaves, changes
 *      lifecycle, or changes its claimed files. Activity and task text never
 *      trigger a reprint. Peers past the heartbeat-freshness window are left
 *      out and counted in "+N more".
 *   2. Focus nudge. Until the session has displayed its current suggested
 *      name, tells every adapter on every prompt to send the exact fenced block
 *      before prose or another tool call.
 *      Cursor/Codex additionally get the existing unset/stale-task reminder
 *      because their Stop hooks do not enforce task declarations as reliably
 *      as Claude Code's.
 *   3. Host prompt reminder: a project-owned, non-deduplicated line for
 *      adapters whose prompt hook can inject context and which lack a native
 *      reminder mechanism. Hook routing decides which adapters enable it.
 *   4. Codex status footer: a non-deduplicated reminder to put the live status
 *      box after the substantive answer. Stop stays observe-only, so missing the
 *      footer can never trigger a replacement response.
 *   5. Turn ritual: for adapters whose Stop hook enforces the ritual, shown on
 *      the first prompt, after a compaction, and after a bounced turn.
 *
 * Hash files live at:
 *   .harnery/.last-turn-ritual.<instance_id>
 *   .harnery/.last-peer-hash.<instance_id>
 *   .harnery/.last-task-nudge-hash.<instance_id>
 *
 * First call always emits (hash files don't exist).
 */

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { coordEnv } from "../../../lib/env.ts";
import { normalizeAdapter } from "../../adapter.ts";
import {
  coordFreshnessSeconds,
  endOfTurnStatusCommand,
  hostPromptReminder,
  type PresenceRemoteDetail,
  presenceRemoteDetail,
  resolveBinName,
} from "../../config.ts";
import { readContextState } from "../../context/index.ts";
import type { PressureWorkloadClass } from "../../diagnostics/contract.ts";
import { takeLoadNotice } from "../../hooks/load-notice.ts";
import { formatPeerInbox, peerInbox } from "../../inbox/peer-messages.ts";
import { broadcastConfigured } from "../../presence/broadcast-title.ts";
import { type RemoteMachine, readRemoteMachines } from "../../presence/index.ts";
import { readResourceStatus } from "../../resources/status.ts";
import { sessionNameDisplayBlock, sessionNameDisplayPending } from "../session-name-display.ts";
import { upgradeTitleSurfaceAtPrompt } from "../session-title/prompt-upgrade.ts";
import {
  resolveTitleSurface,
  titleSurfaceContext,
  titleSurfaceForRequest,
} from "../session-title/registry.ts";
import { NAME_BLOCK_SURFACE_ID } from "../session-title/types.ts";
import { heartbeatPath } from "../state/heartbeat-reader.ts";
import {
  readLiveCoordinationRow,
  readLiveCoordinationRows,
} from "../state/live-coordination-view.ts";
import { forkRelationLabels } from "../state/names.ts";
import type { AgentActivity, TaskState } from "../state/session-state.ts";

interface HeartbeatRow {
  instance_id?: string;
  name?: string;
  kind?: string;
  session_id?: string;
  started_at?: string;
  last_heartbeat?: string;
  files_touched?: string[];
  platform?: string;
  task?: string;
  activity?: AgentActivity;
  task_state?: TaskState;
  task_state_reason?: string;
  task_updated_at?: string | null;
  suggested_session_name?: string;
  session_name_seen_for?: string;
  session_title_surface?: string;
  session_title_client_thread?: string;
  session_title_fallback_for?: string;
  workflow_run_id?: string;
}

export interface PromptContextOpts {
  coordRoot: string;
  instanceId: string;
  sessionId: string;
  /** When true, remind a human-facing session to print the session name before
   * its first set-task. UserPromptSubmit enables this for every adapter. */
  sessionNameNudge?: boolean;
  /** When true, run the unset/stale-task check after the first set-task.
   * Cursor/Codex use this; Claude Code has Stop-hook transcript enforcement. */
  taskNudge?: boolean;
  /** When true, append the project-configured prompt reminder without hash
   * deduplication. The caller enables this only on supported adapter routes. */
  hostPromptReminder?: boolean;
  /** When true, append the non-deduplicated Codex status-footer reminder.
   * The caller enables this only for human-facing Codex sessions. */
  statusFooterNudge?: boolean;
  /** Adapter id that gets the end-of-turn ritual reminder (task_set + status
   * check). Where the Stop hook enforces the ritual, the reminder appears on
   * the session's first prompt, after a context compaction, and after a turn
   * the Stop hook bounced (see `markTurnRitualBounced`). OpenCode gets it on
   * every prompt. */
  turnRitualNudge?: string;
  /** The client environment used to pick the session's title surface.
   * Defaults to this process's environment. */
  env?: Readonly<Record<string, string | undefined>>;
  /** The emitter acknowledges exactly these IDs only after output succeeds. */
  onInboxPrepared?: (messageIds: readonly string[]) => void;
}

/**
 * Build the combined UserPromptSubmit additionalContext string. Returns "" when
 * nothing has changed since the last call (so the caller can skip the JSON emit).
 *
 * Side effects: updates `.harnery/.last-peer-hash.<id>` when the peer table
 * re-emits.
 */
export function renderPromptContext(opts: PromptContextOpts): string {
  const {
    coordRoot,
    instanceId,
    sessionId,
    sessionNameNudge,
    taskNudge,
    hostPromptReminder: promptReminderEnabled,
    statusFooterNudge,
    turnRitualNudge,
  } = opts;
  const sections: string[] = [];

  // 1. Instance-bound messages. Rendering is read-only; failed output leaves
  // this same batch pending rather than losing it before a prompt sees it.
  const delivered = peerInbox(coordRoot).prepareSurface(instanceId);
  if (delivered.length > 0) {
    opts.onInboxPrepared?.(delivered.map(({ message_id }) => message_id));
    sections.push(formatPeerInbox(coordRoot, delivered));
  }

  // 2. Peer table with hash dedup.
  const peerTable = computePeerTableIfChanged(coordRoot, instanceId, sessionId);
  if (peerTable) sections.push(peerTable);

  const resources = resourceWarningIfChanged(coordRoot, instanceId);
  if (resources) sections.push(resources);

  // Normally shown at a tool call. A session that runs its jobs in the
  // background and waits for the next message gets it here instead.
  const load = takeLoadNotice({ coordRoot, instanceId, sessionId });
  if (load) sections.push(load);

  // 4. First-session naming for every adapter, plus unset/stale-task reminders
  // for Cursor/Codex. One state machine avoids a second generic "task unset"
  // reminder immediately after the first-session reminder has been deduped.
  if (sessionNameNudge || taskNudge) {
    const nudgeMsg = computeFocusNudgeIfChanged(coordRoot, instanceId, {
      sessionNameNudge: sessionNameNudge ?? false,
      taskNudge: taskNudge ?? false,
      env: opts.env ?? process.env,
    });
    if (nudgeMsg) sections.push(nudgeMsg);
  }

  // 5. A supported adapter gets the host reminder on every prompt. The text is
  // intentionally not hash-deduped or persisted into runtime state: freshness
  // is the feature, and the project config remains its only durable copy.
  if (promptReminderEnabled) {
    const reminder = renderHostPromptReminder(coordRoot, instanceId);
    if (reminder) sections.push(reminder);
  }

  // 6. Codex gets this on every prompt. It is intentionally not hash-deduped:
  // the reminder must be fresh in the model's context when it writes the reply.
  // Missing it is harmless because Codex Stop enforcement remains observe-only.
  if (statusFooterNudge) {
    const statusMsg = renderStatusFooterReminder(coordRoot, instanceId);
    if (statusMsg) sections.push(statusMsg);
  }

  // 7. Adapters whose Stop hook ENFORCES the turn ritual get the reminder when
  // it is news: on the session's first prompt, after a context compaction,
  // and after a turn the Stop hook bounced. The Stop hook keeps enforcing on
  // every turn, so a missed ritual still costs one retry and re-arms this.
  // OpenCode has neither property (nothing enforces, and prompt context lasts
  // one turn), so it gets the reminder on every prompt.
  if (turnRitualNudge) {
    const ritualMsg = renderTurnRitualReminder(coordRoot, instanceId, sessionId, turnRitualNudge);
    if (ritualMsg) sections.push(ritualMsg);
  }

  return sections.join("\n\n");
}

/**
 * Prompts receive the published assessment, and only when it changes in a way
 * that changes what an agent should do. The dedupe key is scope, state, and
 * recommended action, so a moving number or a different contributor does not
 * re-emit the same advice.
 */
export function resourceWarningIfChanged(coordRoot: string, instanceId: string): string {
  try {
    heartbeatPath(coordRoot, instanceId);
    const status = readResourceStatus(coordRoot);
    const assessment = status.assessment;
    const hashFile = join(coordRoot, ".harnery", `.last-resource-hash.${instanceId}`);
    const previous = safeRead(hashFile);
    // Existing users without an observer should retain ordinary coordination.
    if (status.assessment_capability.reason_code === "pressure_record_missing" && !previous) {
      return "";
    }
    // Busy processors endanger nothing, and most agents have no part in it. The
    // ones that do get a personal notice (`takeLoadNotice`), so this one, which
    // every agent reads, treats the machine as fine.
    const processorOnly = assessment.limiting_resource === "cpu";
    const key = processorOnly
      ? `${assessment.scope}:normal:proceed`
      : `${assessment.scope}:${assessment.state}:${assessment.recommended_action}`;
    if (previous === key) return "";
    writeHashFile(hashFile, key);
    const warning =
      !processorOnly && (assessment.state === "elevated" || assessment.state === "critical");
    const wasWarning =
      !!previous && (previous.includes(":elevated:") || previous.includes(":critical:"));
    if (!warning && !wasWarning) return "";
    if (processorOnly) {
      return "Resource update: The memory or storage warning you were given has cleared. Ordinary work can proceed.";
    }
    const lines = [`Resource update: ${assessment.summary}`];
    if (assessment.state === "unknown") {
      lines.push(
        "Resource headroom cannot be measured right now, so continue normal coordination and judge heavy work yourself.",
      );
    } else if (!warning && wasWarning) {
      lines.push("The previously reported resource warning has cleared.");
    }
    for (const item of assessment.guidance) {
      lines.push(`${WORKLOAD_LABEL[item.workload_class]}: ${item.summary}`);
    }
    const owners = assessment.contributors
      .filter((row) => row.attribution_confidence === "exact" && row.owner_id)
      .flatMap((row) =>
        row.owner_kind === "agent"
          ? (status.agent_names?.[row.owner_id ?? ""] ?? [])
          : [`${row.owner_kind ?? "owner"} ${row.owner_id}`],
      );
    const named = [...new Set(owners)].slice(0, 3);
    if (named.length) {
      lines.push(
        `Measured owners of the contended resource: ${named.join(", ")}. That says who is holding it, not what the machine as a whole can take.`,
      );
    }
    lines.push(
      `Read \`${resolveBinName(coordRoot)} resources status --json\` for the evidence behind this.`,
    );
    return lines.join("\n");
  } catch {
    return "";
  }
}

/** How an agent recognizes the work each guidance entry is about. */
const WORKLOAD_LABEL: Readonly<Record<PressureWorkloadClass, string>> = {
  lightweight: "Reads and small edits",
  "cpu-heavy": "Renders, video encodes, builds and test runs",
  "memory-heavy": "Browser captures, page QA and large renders",
  "storage-heavy": "Large writes, video and frame exports",
};

function renderHostPromptReminder(coordRoot: string, selfInstanceId: string): string {
  const hb = readLiveCoordinationRow(coordRoot, selfInstanceId);
  if (!hb || hb.kind === "subagent" || hb.kind === "transient" || hb.workflow_run_id) return "";
  return hostPromptReminder(coordRoot) ?? "";
}

function turnRitualStatePath(coordRoot: string, instanceId: string): string {
  return join(coordRoot, ".harnery", `.last-turn-ritual.${instanceId}`);
}

const TURN_RITUAL_BOUNCED = "bounced";

/** A checkout that publishes a wall asks for the caption its viewers read. */
function captionOption(coordRoot: string): string {
  return broadcastConfigured(coordRoot)
    ? ' --broadcast-title "<caption every wall viewer can read; no private details>"'
    : "";
}

/** What the next prompt says about each step the Stop rules found missing. */
const MISSED_STEP: Readonly<Record<string, string>> = {
  "stop-hook.git_not_finalized": "your work was not committed and pushed",
  "stop-hook.rule_1_3": "the closing status check did not pass",
  "stop-hook.rule_2_3": "the final reply did not show the status output",
  "stop-hook.rule_3_3": "the turn never ran `set-task`",
  "stop-hook.session_name": "the session name was not shown",
};

/**
 * Called by the Stop hook when a turn ended, or was refused, with a ritual
 * step missing, so the next prompt carries the reminder again and names the
 * steps. `rules` are Stop rule ids; no reply text or path is stored.
 */
export function markTurnRitualBounced(
  coordRoot: string,
  instanceId: string,
  rules: readonly string[] = [],
): void {
  writeHashFile(
    turnRitualStatePath(coordRoot, instanceId),
    [TURN_RITUAL_BOUNCED, ...new Set(rules)].join(" "),
  );
}

/** The missed steps in words, or undefined when the last turn missed none. */
function missedSteps(state: string): string[] | undefined {
  const [marker, ...rules] = state.split(" ");
  if (marker !== TURN_RITUAL_BOUNCED) return undefined;
  return rules.flatMap((rule) => MISSED_STEP[rule] ?? []);
}

function renderTurnRitualReminder(
  coordRoot: string,
  selfInstanceId: string,
  sessionId: string,
  adapter: string,
): string {
  const hb = readLiveCoordinationRow(coordRoot, selfInstanceId);
  if (!hb || hb.kind === "subagent" || hb.kind === "transient" || hb.workflow_run_id) return "";

  // The key changes when native context compaction drops the earlier reminder.
  let generation = 0;
  try {
    generation = readContextState(coordRoot, sessionId)?.generation ?? 0;
  } catch {
    /* no continuity state: treat as the first context generation */
  }
  const key = `context-generation=${generation}`;
  const statePath = turnRitualStatePath(coordRoot, selfInstanceId);
  const previous = safeRead(statePath);
  // OpenCode carries prompt context in the system prompt of one turn only, so
  // an earlier reminder is gone by the next prompt.
  const observeOnly = adapter === "opencode";
  if (previous === key && !observeOnly) return "";
  writeHashFile(statePath, key);
  const missed = missedSteps(previous ?? "");
  const steps = missed?.join("; ");
  const bounced = !missed
    ? ""
    : observeOnly
      ? steps
        ? `Your previous turn ended with a closing step missing: ${steps}. `
        : "Your previous turn ended with a closing step missing. "
      : steps
        ? `The Stop hook refused your previous turn: ${steps}. `
        : "The Stop hook refused your previous turn. ";

  const bin = resolveBinName(coordRoot);
  const statusCommand = endOfTurnStatusCommand(coordRoot);
  // Claude Code, Cursor, and Antigravity can enforce completed assistant reply
  // text; OpenCode can only observe it.
  const paste =
    adapter === "claude-code" || adapter === "cursor" || adapter === "antigravity" || observeOnly
      ? ". Write your whole answer after that call, as one final reply, and paste its output verbatim in a fenced code block at the end of that reply. Never put the answer before the status call and finish with the status block alone: some surfaces show only the last message and fold everything earlier away"
      : "";
  // The Stop hook heals a missing status, paste, or repeated task itself
  // (ADR 0266); only unfinished Git work and a never-declared task refuse.
  const enforcement =
    adapter === "claude-code" || adapter === "cursor" || adapter === "antigravity"
      ? " A status in your reply is the only display every surface shows. If you skip a step, the Stop hook runs the check or carries your task forward itself. It still refuses to end a turn while your work is not committed and pushed, or while this session has never declared a task."
      : observeOnly
        ? " If the status command refuses, commit and push your own work and run it again. OpenCode cannot hold a turn open, so nothing does these steps for you: finish them before you write the final reply."
        : "";
  return (
    bounced +
    `Turn ritual: on any turn that uses tools, run \`${bin} agents set-task "<short focus>"${captionOption(coordRoot)}\` during the turn (every turn, even when the focus is unchanged; pass an empty string when there is no meaningful focus), then make \`${statusCommand}\` your final tool call${paste}.` +
    enforcement
  );
}

function renderStatusFooterReminder(coordRoot: string, selfInstanceId: string): string {
  const hb = readLiveCoordinationRow(coordRoot, selfInstanceId);
  if (!hb || hb.kind === "subagent" || hb.kind === "transient" || hb.workflow_run_id) return "";

  const statusCommand = endOfTurnStatusCommand(coordRoot);
  return (
    "Codex status footer: complete the user's request first. " +
    `Then run \`${statusCommand}\` as your final shell call and append its stdout verbatim in a fenced code block at the bottom of the same substantive reply. ` +
    "If it fails, finish the owned Git work and rerun it before replying. " +
    "Keep the answer intact. If the footer is missed, do not retry or replace the reply; the Stop hook is observe-only."
  );
}

/**
 * First-session naming for every adapter, followed by Cursor/Codex task
 * staleness checks. The absence of `task_updated_at` is the same invariant
 * `agents set-task` uses for `first_of_session`; clears still stamp the field.
 */
function computeFocusNudgeIfChanged(
  coordRoot: string,
  selfInstanceId: string,
  opts: {
    sessionNameNudge: boolean;
    taskNudge: boolean;
    env: Readonly<Record<string, string | undefined>>;
  },
): string {
  const hb = readLiveCoordinationRow(coordRoot, selfInstanceId);
  if (!hb) return "";

  const hashFile = join(coordRoot, ".harnery", `.last-task-nudge-hash.${selfInstanceId}`);
  // Subagents and workflow children have no human-owned session/tab to rename.
  if (hb.kind === "subagent" || hb.kind === "transient" || hb.workflow_run_id) {
    clearHashFile(hashFile);
    return "";
  }

  const bin = resolveBinName(coordRoot);
  const threshold = Number.parseInt(coordEnv("TASK_STALE_SECONDS") ?? "1800", 10);
  const taskValue = hb.task ?? "";
  let needsNudge = false;
  let message = "";
  let nudgeKind = "";
  let pendingSurface = "";
  // An OpenCode session can move to the client's own title here, once.
  const titleRow = opts.sessionNameNudge
    ? upgradeTitleSurfaceAtPrompt(coordRoot, normalizeAdapter(hb.platform), hb)
    : hb;

  const pendingSessionName = sessionNameDisplayPending(titleRow);
  if (opts.sessionNameNudge && (!titleRow.suggested_session_name || pendingSessionName)) {
    // Keyed on "a name was ever produced", not task_updated_at: a bare clear
    // as the first declaration must not end the naming window.
    needsNudge = true;
    nudgeKind = pendingSessionName ? "session-name-pending" : "session-name-unminted";
    // The row's stored surface wins; before the mint, the adapter and the
    // client environment decide which surface the mint will choose.
    const titleCtx = titleSurfaceContext(normalizeAdapter(hb.platform), opts.env, titleRow);
    if (pendingSessionName) {
      const surface = titleSurfaceForRequest(titleCtx, titleRow, pendingSessionName);
      if (surface.id !== NAME_BLOCK_SURFACE_ID) pendingSurface = `|surface=${surface.id}`;
      message =
        surface.id === NAME_BLOCK_SURFACE_ID
          ? `This session name is still pending display. Before any prose or another tool call, send this exact block as your next assistant text:\n\n${sessionNameDisplayBlock(pendingSessionName)}`
          : surface.reminder(pendingSessionName, titleCtx);
    } else {
      const surface = resolveTitleSurface(titleCtx, titleRow);
      const displayClause =
        surface.id === NAME_BLOCK_SURFACE_ID
          ? "When it returns `first_of_session: true`, send its `suggested_session_name` as the exact fenced block requested by the PostToolUse instruction before any prose or another tool call. "
          : "When it returns `first_of_session: true`, follow the title instruction in that command's result before any prose or another tool call. ";
      message =
        `This session has no name yet: run \`${bin} agents set-task "<2-5 word session topic>"${captionOption(coordRoot)}\` as your first tool call. ` +
        displayClause +
        "Then continue with the task; that `set-task` also satisfies this turn's focus declaration.";
    }
  } else if (opts.taskNudge && !taskValue) {
    needsNudge = true;
    nudgeKind = "task-unset";
    message =
      `Heads up: your \`task\` field is unset. Run \`${bin} agents set-task "<short focus>"\` so peers + the coord dashboard can see what you're working on. ` +
      "(This adapter cannot enforce the declaration from its Stop hook as reliably as Claude Code, so this is a one-time soft reminder per staleness state.)";
  } else if (opts.taskNudge && hb.task_updated_at) {
    const updatedSec = Math.floor(Date.parse(hb.task_updated_at) / 1000);
    const nowSec = Math.floor(Date.now() / 1000);
    if (Number.isFinite(updatedSec) && updatedSec > 0) {
      const ageSec = nowSec - updatedSec;
      if (ageSec > threshold) {
        needsNudge = true;
        nudgeKind = "task-stale";
        message = `Heads up: your \`task\` field hasn't changed in ${ageSec}s (threshold ${threshold}s). If you've moved on from "${taskValue.slice(0, 60)}", update via \`${bin} agents set-task "<new focus>"\`. Pass an empty string to clear.`;
      }
    }
  }

  if (!needsNudge) {
    clearHashFile(hashFile);
    return "";
  }

  // An unminted session still gets a fresh reminder on every prompt until its
  // first focus declaration. Once a name exists, the exact pending-name prompt
  // is delivered once per minted value. Repeating it on every prompt creates
  // an unbounded loop on adapters that cannot verify assistant reply text.
  if (nudgeKind === "session-name-unminted") {
    clearHashFile(hashFile);
    return message;
  }

  // A pending reminder is keyed to the minted name and where it is shown, so a
  // session that moves to another surface is asked there. Changing the task
  // must not reconstruct or re-request that older title. Task reminders retain
  // their own task-state key.
  const state =
    nudgeKind === "session-name-pending"
      ? `${nudgeKind}|name=${pendingSessionName ?? ""}${pendingSurface}`
      : `${nudgeKind}|task=${taskValue}|updated=${hb.task_updated_at ?? ""}|threshold=${threshold}`;
  const newHash = sha256Hex16(state);
  const oldHash = safeRead(hashFile);
  if (oldHash && oldHash === newHash) return "";
  writeHashFile(hashFile, newHash);
  return message;
}

function computePeerTableIfChanged(
  coordRoot: string,
  selfInstanceId: string,
  selfSessionIdFallback: string,
): string {
  // Read self heartbeat for session_id (group key); fall back to the caller's hint.
  let mySessionId = selfSessionIdFallback;
  const rows = readLiveCoordinationRows(coordRoot);
  const selfHb = readLiveCoordinationRow(coordRoot, selfInstanceId);
  if (selfHb?.session_id) mySessionId = selfHb.session_id;
  if (!mySessionId) return "";

  // Collect peers from the selected ledger route. Under V3 this is the
  // canonical projection, never the legacy active directory.
  const peers: HeartbeatRow[] = rows.filter(
    (heartbeat) => heartbeat.instance_id && heartbeat.instance_id !== selfInstanceId,
  );
  // Cross-machine presence (ADR 0016): sessions on other machines, from the
  // locally-fetched presence refs. Advisory only; remote presence never grants
  // claim authority.
  const remoteDetail = presenceRemoteDetail(coordRoot);
  const remote = remoteDetail === "off" ? [] : readRemoteMachinesSafe(coordRoot);
  if (peers.length === 0 && remote.length === 0) return "";

  const rendered = renderPeerTable({
    peers,
    remote,
    remoteDetail,
    mySessionId,
    nowMs: Date.now(),
    freshnessSeconds: coordFreshnessSeconds(coordRoot),
    relations: forkRelationLabels(
      coordRoot,
      selfInstanceId,
      new Set(peers.map((p) => p.instance_id ?? "")),
    ),
  });
  if (!rendered.table) return "";

  const hashFile = join(coordRoot, ".harnery", `.last-peer-hash.${selfInstanceId}`);
  const oldHash = safeRead(hashFile);
  if (oldHash && oldHash === rendered.hash) return "";

  // Persist hash atomically (temp + rename, same convention as other coord writes).
  writeHashFile(hashFile, rendered.hash);
  return rendered.table;
}

/**
 * Record a peer-table hash already rendered during SessionStart so the
 * immediately following first prompt/PreInvocation does not emit the identical
 * peer table a second time.
 */
export function seedPeerTableHash(coordRoot: string, instanceId: string, hash: string): void {
  if (!hash || !instanceId) return;
  writeHashFile(join(coordRoot, ".harnery", `.last-peer-hash.${instanceId}`), hash);
}

export interface PeerTableInput {
  peers: HeartbeatRow[];
  remote: RemoteMachine[];
  /** How much of other machines' sessions to render (`presence.remote_detail`). Default `full`. */
  remoteDetail?: PresenceRemoteDetail;
  mySessionId: string;
  nowMs: number;
  /** Sessions whose last heartbeat is older than this are folded into "+N more". */
  freshnessSeconds: number;
  relations?: Map<string, string>;
  /**
   * Fold sessions with no name into the "+N more" tail instead of listing
   * them by instance id. SessionStart sets this: a nameless row there is a
   * session still starting up and carries nothing a reader can act on.
   */
  foldNameless?: boolean;
}

/** Most local rows listed per subtable before the "+N more" tail. */
export const LOCAL_ROWS_PER_SUBTABLE = 10;
/** Most remote session rows listed across all machines in `full` mode. */
export const REMOTE_ROWS_TOTAL = 10;

/**
 * Pure peer-table render plus its change key. The key covers only what makes
 * the table news: which live sessions exist, their lifecycle, and the files
 * they claim. Activity and task text change on nearly every peer tool call, so
 * they render in the table but never trigger a reprint by themselves. The
 * remote part of the key follows what is rendered: in `summary` mode only the
 * per-machine session counts, so a remote task or claim change is silent.
 */
export function renderPeerTable(input: PeerTableInput): { hash: string; table: string } {
  const { peers, mySessionId, nowMs, freshnessSeconds } = input;
  const remoteDetail = input.remoteDetail ?? "full";
  const remote = remoteDetail === "off" ? [] : input.remote;
  const cutoffMs = nowMs - freshnessSeconds * 1000;
  const live: HeartbeatRow[] = [];
  const stale: HeartbeatRow[] = [];
  const nameless: HeartbeatRow[] = [];
  for (const peer of peers) {
    const seenMs = Date.parse(peer.last_heartbeat ?? "");
    if (!(Number.isFinite(seenMs) && seenMs >= cutoffMs)) stale.push(peer);
    else if (input.foldNameless && !peer.name?.trim()) nameless.push(peer);
    else live.push(peer);
  }

  const basis = live
    .map((p) => ({
      name: p.name ?? null,
      instance_id: p.instance_id ?? null,
      session_id: p.session_id ?? null,
      kind: p.kind ?? null,
      started_at: p.started_at ?? null,
      files_touched: Array.from(p.files_touched ?? []).sort(),
      platform: p.platform ?? null,
      task_state: p.task_state ?? "active",
      task_state_reason: p.task_state_reason ?? null,
    }))
    .sort((a, b) => (a.instance_id ?? "").localeCompare(b.instance_id ?? ""));
  const hash = sha256Hex16(
    JSON.stringify({ local: basis, remote: remoteHashBasis(remote, remoteDetail) }),
  );

  const nowSec = Math.floor(nowMs / 1000);
  const local = formatPeerTable(live, stale, mySessionId, nowSec, input.relations, nameless);
  const remoteTable = formatRemoteSection(remote, remoteDetail, nowSec);
  const table = [local, remoteTable].filter(Boolean).join("\n\n");
  return { hash, table };
}

/**
 * The remote part of the table's change key, matching what each mode renders.
 * `full` covers identity, lifecycle, and files (published_at, activity, and
 * task are excluded, as for local rows); `summary` covers only machine names
 * and session counts; `off` covers nothing.
 */
export function remoteHashBasis(remote: RemoteMachine[], detail: PresenceRemoteDetail): unknown {
  if (detail === "off") return [];
  if (detail === "summary") {
    return remote
      .filter((m) => m.agents.length > 0)
      .map((m) => ({ machine: m.machine, sessions: m.agents.length }));
  }
  return remote.map((m) => ({
    machine: m.machine,
    agents: m.agents.map((a) => ({
      instance_id: a.instance_id,
      name: a.name ?? null,
      task_state: a.task_state,
      task_state_reason: a.task_state_reason ?? null,
      files_touched: Array.from(a.files_touched ?? []).sort(),
    })),
  }));
}

/** readRemoteMachines with a local failure guard (rendering must never throw). */
function readRemoteMachinesSafe(coordRoot: string): RemoteMachine[] {
  try {
    return readRemoteMachines(coordRoot);
  } catch {
    return [];
  }
}

const REMOTE_HEADER = "Sessions on other machines (advisory, via presence refs):";

/**
 * Render sessions on other machines (presence transport) for agent context.
 * `full` lists sessions with task and files, at most `REMOTE_ROWS_TOTAL` rows
 * across all machines, then a "+N more" tail. `summary` prints one line per
 * machine with its session count and no task titles or file paths. `off`
 * renders nothing. Shared by the prompt and SessionStart renderers.
 */
export function formatRemoteSection(
  remote: RemoteMachine[],
  detail: PresenceRemoteDetail,
  nowSec: number,
): string {
  if (detail === "off") return "";
  const machines = remote.filter((m) => m.agents.length > 0);
  if (machines.length === 0) return "";
  if (detail === "summary") {
    const lines = machines.map(
      (m) => `  - @${m.machine}: ${m.agents.length} session${m.agents.length === 1 ? "" : "s"}`,
    );
    return `${REMOTE_HEADER}\n${lines.join("\n")}`;
  }
  const lines: string[] = [];
  let total = 0;
  for (const m of machines) {
    for (const a of m.agents) {
      total++;
      if (lines.length >= REMOTE_ROWS_TOTAL) continue;
      lines.push(
        formatRow(
          { ...a, display_files: Array.from(a.files_touched ?? []).sort() },
          nowSec,
        ).replace(/^ {2}- (agent-[^ ]+)/, `  - $1 @${m.machine}`),
      );
    }
  }
  const more = total - lines.length;
  const overflow = more > 0 ? `\n  +${more} more` : "";
  return `${REMOTE_HEADER}\n${lines.join("\n")}${overflow}`;
}

/* ---------- helpers ---------- */

function safeRead(path: string): string {
  try {
    return readFileSync(path, "utf8").trim();
  } catch {
    return "";
  }
}

function clearHashFile(path: string): void {
  try {
    if (existsSync(path)) rmSync(path, { force: true });
  } catch {
    /* swallow */
  }
}

function sha256Hex16(input: string): string {
  return createHash("sha256").update(input).digest("hex").slice(0, 16);
}

function writeHashFile(path: string, value: string): void {
  try {
    mkdirSync(join(path, ".."), { recursive: true });
    const tmp = `${path}.${process.pid}.tmp`;
    writeFileSync(tmp, value, "utf8");
    renameSync(tmp, path);
  } catch {
    /* swallow */
  }
}

/* The peer-table formatter is shared: session-context.ts renders its
 * SessionStart table through `renderPeerTable` so both surfaces apply the same
 * stale split, caps, and remote detail. */

type PeerRow = HeartbeatRow & { display_files: string[]; relation?: string; label?: string };

function formatPeerTable(
  peers: HeartbeatRow[],
  stalePeers: HeartbeatRow[],
  mySessionId: string,
  nowSec: number,
  relations: Map<string, string> = new Map(),
  namelessPeers: HeartbeatRow[] = [],
): string {
  if (peers.length === 0) return "";

  const fold: Record<string, string[]> = {};
  for (const p of [...peers, ...stalePeers, ...namelessPeers]) {
    const kind = p.kind ?? "unknown";
    if (kind === "transient" && p.session_id) {
      fold[p.session_id] = (fold[p.session_id] ?? []).concat(p.files_touched ?? []);
    }
  }

  const rows: PeerRow[] = peers
    .filter((p) => (p.kind ?? "unknown") !== "transient")
    .map((p) => {
      const folded = fold[p.instance_id ?? ""] ?? [];
      const display = Array.from(new Set([...(p.files_touched ?? []), ...folded])).sort();
      const relation = relations.get(p.instance_id ?? "");
      return { ...p, display_files: display, ...(relation ? { relation } : {}) };
    });
  assignUniqueLabels(rows);
  const staleRows = stalePeers.filter((p) => (p.kind ?? "unknown") !== "transient");
  const namelessRows = namelessPeers.filter((p) => (p.kind ?? "unknown") !== "transient");

  // Related sessions sort first so a fork parent never hides in "+N more".
  const blocking = rows
    .filter((p) => p.session_id !== mySessionId)
    .sort((a, b) => Number(!!b.relation) - Number(!!a.relation) || byStartedAt(a, b));
  const group = rows.filter((p) => p.session_id === mySessionId).sort(byStartedAt);
  const staleBlocking = staleRows.filter((p) => p.session_id !== mySessionId).length;
  const staleGroup = staleRows.length - staleBlocking;
  const namelessBlocking = namelessRows.filter((p) => p.session_id !== mySessionId).length;
  const namelessGroup = namelessRows.length - namelessBlocking;

  const out: string[] = [];
  const blk = renderSubtable(
    blocking,
    staleBlocking,
    "Other agent groups active (their files block you):",
    nowSec,
    namelessBlocking,
  );
  if (blk) out.push(blk);
  const grp = renderSubtable(
    group,
    staleGroup,
    "Your group (subagents / parent / siblings; no mutual block):",
    nowSec,
    namelessGroup,
  );
  if (grp) out.push(grp);
  return out.join("\n\n");
}

/**
 * One full, distinct label per row. An unnamed session shows its whole
 * instance id (an 8-character prefix collides for time-ordered ids), and a
 * name two live rows share carries its instance id so they read as two.
 */
function assignUniqueLabels(rows: PeerRow[]): void {
  const base = (r: PeerRow) => r.name ?? r.instance_id ?? "unknown";
  const counts = new Map<string, number>();
  for (const r of rows) counts.set(base(r), (counts.get(base(r)) ?? 0) + 1);
  for (const r of rows) {
    const label = base(r);
    r.label =
      (counts.get(label) ?? 0) > 1 && r.name && r.instance_id
        ? `${label} (${r.instance_id})`
        : label;
  }
}

function byStartedAt(a: HeartbeatRow, b: HeartbeatRow): number {
  return (a.started_at ?? "").localeCompare(b.started_at ?? "");
}

function renderSubtable(
  rows: PeerRow[],
  staleCount: number,
  header: string,
  nowSec: number,
  namelessCount = 0,
): string {
  if (rows.length === 0) return "";
  const first = rows.slice(0, LOCAL_ROWS_PER_SUBTABLE).map((r) => formatRow(r, nowSec));
  const more = Math.max(0, rows.length - LOCAL_ROWS_PER_SUBTABLE) + staleCount + namelessCount;
  const notes = [
    ...(staleCount > 0 ? [`${staleCount} with no recent heartbeat`] : []),
    ...(namelessCount > 0 ? [`${namelessCount} not yet named`] : []),
  ];
  const staleNote = notes.length > 0 ? ` (${notes.join(", ")})` : "";
  const overflow = more > 0 ? `\n  +${more} more${staleNote}` : "";
  return `${header}\n${first.join("\n")}${overflow}`;
}

function formatRow(r: PeerRow, nowSec: number): string {
  const taskPart = r.task ? ` "${r.task.slice(0, 60)}"` : "";
  const statePart = formatState(r);
  // Fall back started_at → last_heartbeat; if neither is a valid timestamp,
  // show "age unknown" rather than the epoch-derived "20608d ago" ghost.
  const startedSec = parseIsoSec(r.started_at) ?? parseIsoSec(r.last_heartbeat);
  const ageFrom = startedSec === null ? "age unknown" : fmtAge(nowSec - startedSec);
  const filesPart = fmtFiles(r.display_files);
  // An unnamed row shows its full instance id; a prefix can collide.
  const label = r.label ?? r.name ?? r.instance_id ?? "unknown";
  const relation = r.relation ? ` [${r.relation}]` : "";
  return `  - agent-${label}${relation}${taskPart}   (${statePart}, ${ageFrom}, ${filesPart})`;
}

function formatState(r: HeartbeatRow): string {
  const activity = r.activity ?? "unknown";
  const lifecycle = r.task_state ?? "active";
  const reason =
    lifecycle === "blocked" && r.task_state_reason ? `: ${r.task_state_reason.slice(0, 80)}` : "";
  return `activity=${activity}, lifecycle=${lifecycle}${reason}`;
}

function fmtFiles(files: string[]): string {
  if (files.length === 0) return "nothing yet";
  if (files.length <= 3) return `holds: ${files.join(", ")}`;
  return `holds: ${files.slice(0, 3).join(", ")}, +${files.length - 3} more`;
}

/** Epoch-seconds for an ISO string, or null when missing/unparseable (so callers
 * can render "age unknown" instead of an epoch-derived absurd age). */
function parseIsoSec(iso: string | undefined): number | null {
  if (!iso) return null;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? Math.floor(ms / 1000) : null;
}

function fmtAge(secs: number): string {
  if (secs < 60) return `${Math.floor(secs)}s ago`;
  if (secs < 3600) return `${Math.floor(secs / 60)}m ago`;
  if (secs < 86400) return `${Math.floor(secs / 3600)}h ago`;
  return `${Math.floor(secs / 86400)}d ago`;
}
