/**
 * `agent-hook` CLI entry point for canonical event emission.
 *
 * Flow:
 *   1. Parse argv → event-name + adapter.
 *   2. Read stdin → adapter payload (JSON or empty).
 *   3. Find coord root (walk up for .harnery/).
 *   4. Resolve instance_id (env → payload → pid-map walk).
 *   5. Map event-name → canonical event_type.
 *   6. Build event data from payload + resolvers (intent, transcript scan).
 *   7. Record the normalized observation in the canonical V3 ledger.
 *   8. (Still also writes a debug breadcrumb to .harnery/debug/ for visibility.)
 *
 * Phase 2 ship criterion: confirms parser correctness across thousands of
 * real events without affecting behavior. Always exits 0. Failures land in
 * `.harnery/debug/agent-hook.errors.ndjson` for audit but never break the
 * adapter flow.
 */

import { spawn, spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { delimiter, dirname, join } from "node:path";
import type { SweptOwner } from "../../lib/computer/cleanup.ts";
import { coordEnv } from "../../lib/env.ts";
import { buildInstructionBundle } from "../../lib/instructions/bundle.ts";
import { windowsProcessChain } from "../../lib/windows-process.ts";
import { type Adapter, adapterFromPlatform as sharedAdapterFromPlatform } from "../adapter.ts";
import { canonicalClaimPath } from "../agents/claim-path.ts";
import { resolveCoordRoot } from "../agents/coord-client.ts";
import {
  delegationSurfaceForTool,
  waitingParentSession,
} from "../agents/delegation-surface/registry.ts";
import {
  type ClaimFinalizationDecision,
  type ClaimFinalizationDescriptor,
  classifyWriteClaimFinalization,
  formatWriteClaimFinalizationDenial,
} from "../agents/finalization.ts";
import { noteLedgerBuild } from "../agents/ledger-builds.ts";
import {
  recordLiveClaimChangeV3,
  restoreLiveCoordinationStateAfterEpochV3,
} from "../agents/live-authority-v3.ts";
import { textHasPlainStatusHead } from "../agents/render/status-plain.ts";
import { evaluateStopHook, STOP_REMEDIATION_MARKER } from "../agents/rules/stop-hook.ts";
import {
  assistantTextStartsWithSessionNameBlock,
  isSessionNameRemediationCommand,
  matchSessionNameDisplay,
  sessionNameDisplayAcceptedNames,
  sessionNameDisplayPending,
  sessionNameDisplayReminderDue,
  toolResponseMintedSessionName,
} from "../agents/session-name-display.ts";
import { NAME_BLOCK_SURFACE_ID } from "../agents/session-title/types.ts";
import { removeFinalizationPathIndex } from "../agents/state/finalization-path-index.ts";
import type { Heartbeat } from "../agents/state/heartbeat-reader.ts";
import {
  readHeartbeat,
  setAssignedNameCache,
  stampSessionNameReminded,
  stampSessionNameRequested,
  stampSessionNameSeen,
  stampSessionTitleApplied,
  stampSessionTitleFallback,
} from "../agents/state/heartbeat-writer.ts";
import { readLiveCoordinationRow } from "../agents/state/live-coordination-view.ts";
import { ensureLiveCoordinationHeartbeat } from "../agents/state/live-coordination-writer.ts";
import {
  assignName,
  readForkParent,
  readForkState,
  recordForkDetection,
  resolveName,
} from "../agents/state/names.ts";
import { backgroundWorkRunning } from "../agents/state/open-work.ts";
import {
  clearOpenWork,
  linkOpenWorkParents,
  recordOpenWork,
} from "../agents/state/open-work-writer.ts";
import { writePidmapRow } from "../agents/state/pidmap.ts";
import { remoteLiveNames } from "../agents/state/remote-live-names.ts";
import {
  observeStopGitFinalization,
  type StopGitFinalization,
} from "../agents/stop-finalization.ts";
import {
  agentsRequireGitFinalization,
  agentsWorktreePolicy,
  coordFreshnessSeconds,
  endOfTurnStatusCommand,
  helperLimitSkipped,
  hostPromptContextConfig,
  readAdmissionConfig,
  readComputerConfig,
  resolveBinName,
  resolveHelperLimit,
} from "../config.ts";
import {
  checkpointContext,
  completeContextRecovery,
  extractContextSample,
  markContextCompactionCompleted,
  type PreparedContextCheckpoint,
  type PreparedContextRecovery,
  prepareContextRecovery,
  readContextState,
  recordContextSample,
} from "../context/index.ts";
import { tryWriteLiveDisplayV3 } from "../events/v3/live-feed.ts";
import {
  liveHookSignalDefersDrainV3,
  reconcileLivePendingRuntimeContextV3,
  recordLiveDelegatedChildSessionV3,
  recordLiveHookSignalV3,
  resolveLiveEventLedgerRouteV3,
} from "../events/v3/live-routing.ts";
import type { TurnRitualEvidenceV3 } from "../events/v3/producers/hook-base.ts";
import {
  drainHookSessionIntakeV3,
  PROMPT_DELIVERED_HOOK_V3,
  readHookProducerStateV3,
} from "../events/v3/producers/recorder.ts";
import { captureSpanClockV3 } from "../events/v3/span-state.ts";
import { ensureHelperPlugin } from "../helper-plugin.ts";
import { ensureRelayDaemon, fetchPresence, publishPresence } from "../presence/index.ts";
import { importMail, publishMail } from "../presence/mail.ts";
import { stableScopeId } from "../run/scope-id.ts";
import { closeProcessLoggers, legacyLogFields, processLogger } from "../storage/logger.ts";
import { type AdapterBehavior, adapterBehavior } from "./adapter/behaviors/index.ts";
import { detectAdapter, shouldSkipHookAdapter } from "./adapter/detect.ts";
import { ADAPTER_SPECS, hookTimeoutFor, wiredHookTimeoutSec } from "./adapter/events.ts";
import {
  extractBashCommand,
  extractToolDescription,
  type NormalizedEventType,
  normalizeEventName,
  type ParsedPayload,
  parsePayload,
} from "./adapter/parse.ts";
import { autoUpdateHookContext } from "./autoupdate-cue.ts";
import {
  captureImages,
  detectTurnPresence,
  imageJanitor,
  journalArchive,
  journalJanitor,
  journalRecoveryCue,
  playSound,
  recordImageArtifactsV3,
  resetSoundCounters,
  runSessionSyncExtension,
  soundForEvent,
} from "./effects/index.ts";
import { detectClaudeCodeFork } from "./fork-lineage.ts";
import { canonicalize } from "./guard-path.ts";
import { writeToolFilePath, writeToolTargets } from "./guard-targets.ts";
import {
  beginHookHealth,
  type HookHealthState,
  markHookPhase,
  observeHookDebug,
  observeHookError,
  writeHookHealthCompletion,
} from "./health.ts";
import { buildHelperLimitNote } from "./helper-limit-note.ts";
import { takeLoadNotice } from "./load-notice.ts";
import { clearStopCapExhaustion } from "./remediation-cap.ts";
import { adapterPidFromEnv, parsePsChainLine, selectAnchorPid } from "./resolve/anchor.ts";
import { extractIntentComment, resolveIntent } from "./resolve/intent.ts";
import { resolveOwner } from "./resolve/owner.ts";
import type { SessionNameDisplayInspection } from "./resolve/transcript.ts";
import {
  inspectSessionNameDisplayImmediately,
  scanAssistantStatusBoxPresent,
  scanPendingBackgroundHandoffs,
  scanStatusBoxPresent,
  scanTranscriptRuntime,
} from "./resolve/transcript.ts";
import { clearHookRunMarker, writeHookRunMarker } from "./run-markers.ts";
import { sessionNamePresence } from "./session-name-presence.ts";
import {
  failedTitleAttempt,
  pendingTitleRequest,
  postToolTitleDecision,
  preToolTitleDecision,
  titleChangeSuppressed,
  titleGateDenial,
} from "./session-title-gate.ts";
import { shellCommitTreeReason } from "./shell-commit-tree.ts";
import { shellRmReason } from "./shell-rm.ts";
import { shellWaiterReason } from "./shell-waiter.ts";
import { checkStop, STOP_CHECK_EVENT } from "./stop-check.ts";
import { isSubagentTool } from "./subagent-tool.ts";
import type { RouteNoteEvent } from "./usage-route-note.ts";
import { worktreeReason } from "./worktree-guard.ts";

interface Argv {
  eventName: string | null;
  extra: string[];
}

let hookHealthState: HookHealthState | undefined;
let hookRunMarkerPath: string | null = null;

function parseArgv(argv: string[]): Argv {
  const out: Argv = { eventName: null, extra: [] };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--adapter") {
      i++; // detectAdapter will re-parse; just consume the value here.
      continue;
    }
    if (arg.startsWith("--adapter=")) continue;
    if (!out.eventName && !arg.startsWith("--")) {
      out.eventName = arg;
    } else {
      out.extra.push(arg);
    }
  }
  return out;
}

function extraArg(extra: string[], name: string): string | undefined {
  const index = extra.indexOf(name);
  return index >= 0 ? extra[index + 1] : undefined;
}

async function readStdin(): Promise<string> {
  if (process.stdin.isTTY) return "";
  try {
    const chunks: Uint8Array[] = [];
    for await (const chunk of process.stdin) {
      chunks.push(chunk as Uint8Array);
    }
    return Buffer.concat(chunks).toString("utf8");
  } catch {
    return "";
  }
}

/**
 * Env for a detached hook retry worker, with the coord root pinned. The hook
 * may run with the session shell's cwd (inside a submodule or journal dir), so
 * the worker must retain the root this process already resolved.
 */
function childEnv(coordRoot: string): NodeJS.ProcessEnv {
  return { ...process.env, HARNERY_COORD_ROOT_OVERRIDE: coordRoot };
}

function appendDebug(coordRoot: string, entry: Record<string, unknown>): void {
  observeHookDebug(hookHealthState, entry);
  if (coordEnv("SHARED_LOGS") !== "0") {
    try {
      processLogger(coordRoot, "agent-hook").debug("agent_hook.diagnostic", legacyLogFields(entry));
      return;
    } catch {
      /* fall through to the rollback writer */
    }
  }
  const path = join(coordRoot, ".harnery", "debug", "agent-hook.ndjson");
  try {
    mkdirSync(dirname(path), { recursive: true });
    appendFileSync(path, `${JSON.stringify(entry)}\n`, "utf8");
  } catch {
    /* swallow */
  }
}

function logError(coordRoot: string | null, err: unknown, context: Record<string, unknown>): void {
  observeHookError(hookHealthState, context.phase);
  if (!coordRoot) return;
  if (coordEnv("SHARED_LOGS") !== "0") {
    try {
      processLogger(coordRoot, "agent-hook").error(
        "agent_hook.error",
        legacyLogFields(context),
        err,
      );
      return;
    } catch {
      /* fall through to the rollback writer */
    }
  }
  const path = join(coordRoot, ".harnery", "debug", "agent-hook.errors.ndjson");
  try {
    mkdirSync(dirname(path), { recursive: true });
    appendFileSync(
      path,
      `${JSON.stringify({
        ts: new Date().toISOString(),
        error: err instanceof Error ? `${err.name}: ${err.message}` : String(err),
        stack: err instanceof Error ? err.stack : undefined,
        ...context,
      })}\n`,
      "utf8",
    );
  } catch {
    /* swallow */
  }
}

/**
 * Mint or recover the hurricane-style name for this owner in-process. Returns
 * null on any failure so session.started emission never breaks adapter flow.
 */
function assignNameInProcess(
  coordRoot: string,
  instanceId: string,
  kind: "session" | "subagent" | "transient",
  fork?: { forkedFrom?: string; fork?: boolean; forkChecked?: boolean },
): { name: string; kind: string } | null {
  try {
    const name = assignName(coordRoot, instanceId, kind, {
      freshnessSecs: coordFreshnessSeconds(coordRoot),
      remoteLiveNames: () => remoteLiveNames(coordRoot),
      ...(fork?.forkedFrom ? { forkedFrom: fork.forkedFrom } : {}),
      ...(fork?.fork ? { fork: true } : {}),
      ...(fork?.forkChecked ? { forkChecked: true } : {}),
    });
    return { name, kind };
  } catch {
    return null;
  }
}

/**
 * Name a main session, recording fork lineage when the instance is new. Every
 * main-session naming path goes through here: whichever hook first sees a new
 * instance writes its history row, and lineage can only ride that first row
 * (later detection appends a `fork.detected` row instead).
 */
function assignSessionNameInProcess(
  coordRoot: string,
  instanceId: string,
  payload: ParsedPayload | null,
  adapter: Adapter,
): { name: string; kind: string } | null {
  let fork: { forkedFrom?: string; fork?: boolean; forkChecked?: boolean } | undefined;
  try {
    if (
      adapter === "claude-code" &&
      payload?.session_id === instanceId &&
      !resolveName(coordRoot, instanceId)
    ) {
      const detected = detectClaudeCodeFork({
        coordRoot,
        transcriptPath: payload.transcript_path,
        sessionId: instanceId,
        source: payload.source,
      });
      fork = {
        ...(detected.forkedFrom ? { forkedFrom: detected.forkedFrom } : {}),
        fork: detected.fork,
        forkChecked: detected.checked,
      };
    }
  } catch {
    fork = undefined;
  }
  return assignNameInProcess(coordRoot, instanceId, "session", fork);
}

/**
 * Finish fork detection that session start could not: a CLI fork starts before
 * its transcript exists, and a mid-flight instance may never see SessionStart.
 * Runs once per instance; the appended `fork_checked` row stops later calls.
 */
function healForkLineage(
  coordRoot: string,
  instanceId: string,
  payload: ParsedPayload | null,
): void {
  if (!payload?.transcript_path || payload.session_id !== instanceId) return;
  const state = readForkState(coordRoot, instanceId);
  if (!state || state.checked) return;
  const detected = detectClaudeCodeFork({
    coordRoot,
    transcriptPath: payload.transcript_path,
    sessionId: instanceId,
    knownFork: state.fork,
  });
  if (!detected.checked) return;
  recordForkDetection(coordRoot, instanceId, detected);
}

/** Mid-flight sessions can emit tools before SessionStart assigns a pool name.
 * Stamp the disposable cache so Codec does not render the 8-character id. */
function ensureSessionDisplayName(
  coordRoot: string,
  instanceId: string,
  sessionId: string,
  adapter: Adapter,
  payload: ParsedPayload | null,
): void {
  if (coordEnv("WORKFLOW_CHILD") === "1") return;
  // This runs on every tool call. The heartbeat cache is the surface this
  // function stamps, so a cache that already carries a name, or marks a
  // session that never takes one, means there is nothing to do. Only a cache
  // that cannot answer pays for the authoritative read, which re-validates the
  // whole active ledger and cost about half a second per call at 22 MB.
  const cached = readHeartbeat(coordRoot, instanceId);
  if (cached?.kind === "subagent" || cached?.kind === "transient" || cached?.workflow_run_id) {
    return;
  }
  if (cached?.name?.trim()) return;
  const row = readLiveCoordinationRow(coordRoot, instanceId) ?? cached;
  if (row?.kind === "subagent" || row?.kind === "transient" || row?.workflow_run_id) return;
  if (row?.name?.trim()) return;
  const assigned = assignSessionNameInProcess(coordRoot, instanceId, payload, adapter);
  if (!assigned?.name) return;
  if (!readHeartbeat(coordRoot, instanceId)) {
    try {
      ensureLiveCoordinationHeartbeat(coordRoot, instanceId, sessionId, adapter);
    } catch {
      /* cache materialization is best-effort; history still holds the name */
    }
  }
  setAssignedNameCache(coordRoot, instanceId, assigned.name, "session");
}

/**
 * Direct (in-process) pidmap write, avoiding the spawn overhead of going via
 * the agent-coord CLI for every session.started signal. Pid-map rows
 * are essential for `harn agents whoami` ppid resolution.
 *
 * This used to inline its own copy of the write to keep this module's
 * dependencies narrow, which quietly mattered: the shared writer is where row
 * hygiene lives, so the duplicate meant the only hot write path in the system
 * never swept dead rows, and the map grew unbounded. It calls the shared writer
 * now, and this module already imports from that directory anyway.
 */
function writePidmapViaAgentCoord(
  coordRoot: string,
  pid: number,
  instanceId: string,
  platform: string,
): void {
  try {
    writePidmapRow(coordRoot, pid, instanceId, platform);
  } catch {
    /* never break the adapter flow */
  }
}

function clampString(s: string, max: number): { value: string; truncated: boolean } {
  if (s.length <= max) return { value: s, truncated: false };
  return { value: s.slice(0, max), truncated: true };
}

interface BuildContext {
  coordRoot: string;
  payload: ParsedPayload | null;
  adapter: Adapter;
  instanceId: string;
}

function buildEventData(
  eventType: NormalizedEventType,
  ctx: BuildContext,
): Record<string, unknown> {
  const p = ctx.payload;
  switch (eventType) {
    case "session.started": {
      // The platform label is the adapter id itself; enumerating and defaulting
      // to codex silently mislabels any adapter not in the list.
      const adapterPlatform = ctx.adapter;
      // Assign (or recover) name + kind in-process. Idempotent: resume
      // returns the original name; new owner consumes a counter slot and,
      // on claude-code, runs fork detection (fork-lineage.ts). Since Claude
      // Code 2.1.283 both fork flows fire SessionStart under the FORK's own
      // id (verified 2026-10-07), superseding the 2026-08-05 finding that a
      // fork never started on its own id. A resumed parent keeps its existing
      // history row, so it is never relabeled here.
      // Workflow children stay unnamed, as on the tool path: a pool name
      // would make them the addressee of mail held for that name.
      const assigned =
        coordEnv("WORKFLOW_CHILD") === "1"
          ? undefined
          : assignSessionNameInProcess(ctx.coordRoot, ctx.instanceId, p, ctx.adapter);
      const forkedFrom = assigned
        ? readForkParent(ctx.coordRoot, ctx.instanceId)?.instance_id
        : undefined;
      // Write the adapter pid-map row so `harn agents whoami` ppid-walks find
      // this owner. Prefer the payload pid (the actual claude binary), then the
      // anchor walk (the `node` ancestor for Cursor, which has no payload pid),
      // then our own process.ppid. Without the anchor, Cursor anchored on the
      // ephemeral hook bash parent, a PID that dies before the agent's next
      // shell tool call, so the ppid walk found nothing (no_pidmap_entry).
      const adapterPid = p?.pid ?? findAdapterAnchorPid(ctx.adapter) ?? process.ppid;
      if (adapterPid) {
        writePidmapViaAgentCoord(ctx.coordRoot, adapterPid, ctx.instanceId, adapterPlatform);
      }
      const bundle = safeInstructionBundle(ctx.coordRoot, p?.cwd ?? process.cwd(), ctx.adapter);
      return {
        started_at: new Date().toISOString(),
        cwd: p?.cwd ?? process.cwd(),
        // Claude Code's SessionStart payload omits `model` (Codex + Cursor
        // supply it). Fall back to the transcript, populated on `resume`, and
        // backfilled later by `turn.completed` for a fresh startup session.
        model: p?.model ?? scanTranscriptRuntime(p?.transcript_path)?.model,
        pid: adapterPid,
        source: p?.source,
        platform: adapterPlatform,
        name: assigned?.name,
        kind: "session",
        agent_id: ctx.instanceId,
        ...(bundle
          ? {
              instruction_bundle_id: bundle.instruction_bundle_id,
              instruction_source_id: bundle.canonical_source_id,
              instruction_profile_root: bundle.profile_root,
              instruction_component_count: bundle.components.length,
            }
          : {}),
        // Recorded fork lineage rides the canonical event too, so full replay
        // and derived readers converge on the same parent linkage that
        // .name-history carries (the ADR 0017 dual-write pattern).
        ...(forkedFrom ? { forked_from: forkedFrom } : {}),
        // Workflow-child linkage: `workflow run` children carry the run id in
        // env (spawn adapters set it via buildChildEnv), so their sessions and
        // heartbeats join back to the run transcript + /workflows web view.
        ...(coordEnv("WORKFLOW_CHILD") === "1" && coordEnv("WORKFLOW_RUN_ID")
          ? {
              workflow_run_id: coordEnv("WORKFLOW_RUN_ID"),
              // Which agent row of that run this session is. The orchestrator
              // stamps it on the way in, because the adapter does not report a
              // session id until the agent has already finished.
              ...(coordEnv("WORKFLOW_AGENT_ID")
                ? { workflow_agent_id: coordEnv("WORKFLOW_AGENT_ID") }
                : {}),
            }
          : {}),
      };
    }

    case "session.ended":
      return {
        ended_at: new Date().toISOString(),
        clean_exit: p?.clean_exit ?? true,
      };

    case "turn.started": {
      // Mid-flight onboarding (any adapter) can observe a turn before
      // SessionStart. Mint durable display identity here so a later
      // SessionStart remains idempotent and Codec is not stuck on the
      // 8-character native id.
      if (
        coordEnv("WORKFLOW_CHILD") !== "1" &&
        !readLiveCoordinationRow(ctx.coordRoot, ctx.instanceId)?.name
      ) {
        assignSessionNameInProcess(ctx.coordRoot, ctx.instanceId, p, ctx.adapter);
      }
      const prompt = p?.prompt ?? "";
      const { value, truncated } = clampString(prompt, 4000);
      return { prompt_text: value, ...(truncated ? { truncated: true } : {}) };
    }

    case "turn.completed": {
      const lastAssistantMessage =
        typeof p?.raw.last_assistant_message === "string"
          ? p.raw.last_assistant_message
          : undefined;
      const openingBlocks = stringList(p?.raw.assistant_opening_blocks);
      const fileLinkTelemetry =
        adapterBehavior(ctx.adapter).fileLinkTelemetry?.(
          ctx.coordRoot,
          p?.cwd,
          lastAssistantMessage ?? "",
        ) ?? null;
      return {
        // Backfill the model for adapters that omit it at session.started
        // (Claude Code). The transcript is populated with assistant turns by
        // Stop-hook time, so this resolves even for fresh `startup` sessions.
        model: p?.model ?? scanTranscriptRuntime(p?.transcript_path)?.model,
        // Phase 2: tool_call_count + text_length aren't cheaply available
        // from the Stop payload alone (they'd require a transcript scan that
        // races with the JSONL flush). Emit `-1` / `0` sentinels and let
        // Phase 5 (the verdict path) recompute these from the event stream
        // itself rather than re-scanning the transcript.
        tool_call_count: -1,
        text_length: 0,
        // Box present if the transcript scan finds it OR the final assistant
        // message carries the `┌─ agent-` prefix (or the plain style's head line). The latter covers codex's
        // text-only stop (box in last_assistant_message, no transcript), which
        // the verdict now sees because agent-hook emits this turn.completed itself
        // (the previous path passed those via the no-history fail-open).
        status_box_present:
          scanStatusBoxPresent(p?.transcript_path) ||
          lastAssistantMessage?.includes("┌─ agent-") === true ||
          textHasPlainStatusHead(lastAssistantMessage ?? ""),
        // Assistant-text evidence for the rule-2/3 detector: the loose scan above
        // matches the box prefix ANYWHERE in the transcript tail, including
        // the tool_result row the status command itself writes, so it can
        // report a paste that never happened. The strict variant counts
        // assistant text only (same window, same scanner as the session-name
        // detection). The Stop verdict enforces this field; the loose field is
        // retained as diagnostic telemetry for the measured detector divergence.
        status_box_present_strict: scanAssistantStatusBoxPresent(
          p?.transcript_path,
          lastAssistantMessage,
        ),
        // OpenCode has no transcript file, so the reply its plugin read is the
        // only evidence. Without it the box is unknown, which is not "missing".
        ...(ctx.adapter === "opencode" && lastAssistantMessage === undefined
          ? { assistant_reply_unavailable: true }
          : {}),
        // Whether the session's suggested name is satisfied as of this turn,
        // and which name that refers to. Reported on every stop while a name
        // exists (the stop-hook.session_name verdict reads it per turn); the
        // transcript scan itself stops once the name has been sighted.
        ...sessionNamePresence(ctx.coordRoot, ctx.instanceId, (name) => {
          // An adapter without a transcript file reports the blocks its
          // assistant texts opened with.
          if (openingBlocks) {
            return openingBlocks.some((text) => assistantTextStartsWithSessionNameBlock(text, name))
              ? { state: "present" }
              : { state: "absent" };
          }
          return inspectSessionNameDisplayImmediately(
            // Some adapters omit transcript_path on stop; the behavior may
            // discover the transcript by session id so the naming ritual can
            // verify and stamp there too.
            p?.transcript_path ??
              adapterBehavior(ctx.adapter).discoverTranscript?.(p?.session_id ?? ctx.instanceId),
            name,
            assistantTextStartsWithSessionNameBlock,
          );
        }),
        ...(fileLinkTelemetry ?? {}),
        stop_hook_active: p?.stop_hook_active,
      };
    }

    case "agent.started": {
      const subagentCallId =
        (p?.raw.subagent_id as string | undefined) ?? (p?.raw.agent_id as string | undefined);
      // Subagents inherit parent's name via the resolve-name session_id path
      // (agent-coord/state/names.ts → kind=transient). Use the call ID as the
      // instance_id input; assignName falls through to transient.
      const childInstanceId = subagentCallId ?? ctx.instanceId;
      const assigned = assignNameInProcess(ctx.coordRoot, childInstanceId, "subagent");
      return {
        agent_type:
          (p?.raw.agent_type as string | undefined) ??
          (p?.raw.subagent_type as string | undefined) ??
          "unknown",
        prompt_summary: p?.raw.prompt_summary as string | undefined,
        name: assigned?.name,
        kind: "subagent",
        agent_id: childInstanceId,
        subagent_call_id: subagentCallId,
        parent_session_id: p?.parent_session_id,
      };
    }

    case "agent.completed": {
      const status = p?.exit_status;
      const normalized: "ok" | "error" | "interrupted" =
        status === "error" || status === "interrupted" ? status : "ok";
      return { exit_status: normalized, reason: p?.reason };
    }

    case "tool.requested": {
      const toolName = p?.tool_name ?? "unknown";
      const command = extractBashCommand(toolName, p?.tool_input);
      const description = extractToolDescription(p?.tool_input);
      const { intent } = resolveIntent({
        coordRoot: ctx.coordRoot,
        instanceId: ctx.instanceId,
        commandIntentComment: extractIntentComment(command),
        description,
      });
      // V3 fingerprints the original payload in the producer. The hook only
      // needs the intent for live display and the tool name for the guard.
      return { tool_name: toolName, intent };
    }

    case "wait.started": {
      const description = extractToolDescription(p?.tool_input);
      const reason = description ? clampString(description, 500).value : undefined;
      return {
        request_kind: "permission",
        tool_name: p?.tool_name,
        ...(reason ? { reason } : {}),
      };
    }

    case "tool.completed":
      return { tool_name: p?.tool_name ?? "unknown" };

    case "context.compaction_started": {
      const metadata = objectRecord(p?.raw.compact_metadata);
      return {
        trigger: stringField(p?.raw.trigger) ?? stringField(metadata?.trigger),
        pre_tokens:
          numberField(p?.raw.pre_tokens) ??
          numberField(metadata?.pre_tokens) ??
          numberField(metadata?.pre_compact_tokens),
      };
    }

    case "context.compaction_completed": {
      const metadata = objectRecord(p?.raw.compact_metadata);
      return {
        trigger: stringField(p?.raw.trigger) ?? stringField(metadata?.trigger),
        pre_tokens:
          numberField(p?.raw.pre_tokens) ??
          numberField(metadata?.pre_tokens) ??
          numberField(metadata?.pre_compact_tokens),
        post_tokens:
          numberField(p?.raw.post_tokens) ??
          numberField(metadata?.post_tokens) ??
          numberField(metadata?.post_compact_tokens),
      };
    }
  }
}

function safeInstructionBundle(coordRoot: string, cwd: string, adapter: Adapter) {
  try {
    return buildInstructionBundle({ coordRoot, cwd, adapter });
  } catch (err) {
    logError(coordRoot, err, { phase: "instruction-bundle-identity" });
    return null;
  }
}

function objectRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function stringList(value: unknown): string[] | undefined {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string")
    : undefined;
}

/**
 * Drop the assistant text a Stop payload carried for the ritual checks. Once
 * they have run, only their results belong in the durable hook intake.
 */
function withoutAssistantText(payload: ParsedPayload | null): ParsedPayload | null {
  if (!payload) return null;
  const { last_assistant_message: _reply, assistant_opening_blocks: _blocks, ...raw } = payload.raw;
  return { ...payload, raw };
}

function stringField(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function numberField(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

/** Everything one hook invocation resolved before its event handlers run. */
interface HookRun {
  coordRoot: string;
  adapter: Adapter;
  behavior: AdapterBehavior;
  eventName: string;
  norm: NonNullable<ReturnType<typeof normalizeEventName>>;
  payload: ParsedPayload | null;
  raw: string;
  owner: NonNullable<ReturnType<typeof resolveOwner>>;
  sessionId: string;
  data: Record<string, unknown>;
  debugBase: Record<string, unknown>;
  ledgerRoute: Exclude<ReturnType<typeof resolveLiveEventLedgerRouteV3>, { state: "blocked" }>;
  hookStartedAt: number;
  hookClock: ReturnType<typeof captureSpanClockV3>;
  priorCoordination: Heartbeat | null;
  topLevelSession: boolean;
  stopRemediation: boolean;
  bridge: ReturnType<AdapterBehavior["bridgeFor"]>;
  turnRitual: TurnRitualEvidenceV3 | undefined;
  /** Set by recordSignal once the canonical V3 event has landed. */
  v3Result?: ReturnType<typeof recordLiveHookSignalV3>;
  v3EventId?: string;
  recordedGenerationId?: `gen_${string}`;
}

/** The completed-reply ritual path runs before event normalization and owner resolution. */
interface CompletedResponseRun {
  coordRoot: string;
  adapter: Adapter;
  eventName: string;
  raw: string;
  debugBase: Record<string, unknown>;
  ledgerRoute: ReturnType<typeof resolveLiveEventLedgerRouteV3>;
  hookStartedAt: number;
  hookClock: ReturnType<typeof captureSpanClockV3>;
}

async function main(): Promise<number> {
  const hookStartedAt = performance.now();
  const hookStartedRss = process.memoryUsage().rss;
  const hookClock = captureSpanClockV3();
  const { eventName, extra } = parseArgv(process.argv.slice(2));
  const adapter = detectAdapter(process.argv.slice(2));
  const behavior = adapter ? adapterBehavior(adapter) : null;
  // Adapters that kill a hook at its timeout get a start marker, so a killed
  // run leaves evidence for doctor (ADR 0197). Written before stdin is read.
  const markerTimeout = adapter && eventName ? wiredHookTimeoutSec(adapter, eventName) : undefined;
  if (markerTimeout !== undefined && adapter && eventName && coordEnv("AGENT_COORD_OFF") !== "1") {
    const markerRoot = resolveCoordRoot(process.cwd());
    if (markerRoot) {
      hookRunMarkerPath = writeHookRunMarker(markerRoot, {
        event: eventName,
        adapter,
        pid: process.pid,
        timeout_sec: markerTimeout,
      });
    }
  }
  const raw = await readStdin();
  const inputReadAt = performance.now();
  // Read-only: it answers before anything that records, plays or repairs.
  if (eventName === STOP_CHECK_EVENT) return runStopCheck(adapter, raw);
  hookHealthState = beginHookHealth({
    started_at_ms: hookStartedAt,
    started_rss_bytes: hookStartedRss,
    event_name: eventName,
    adapter,
    payload_bytes: raw.length,
  });
  // `performance.now()` counts from process start, so the first mark is the
  // runtime's own start-up, which the harness's timeout also covers.
  markHookPhase(hookHealthState, "startup", hookStartedAt);
  markHookPhase(hookHealthState, "input", inputReadAt);

  // Cursor executes the Claude Code project hooks too on hosts wired for both
  // adapters, piping them its own payload (identifiable by the top-level
  // cursor_version envelope field). That stray `--adapter claude-code`
  // dispatch must not record (twin generation) or play Claude-Code-only
  // sounds, so it bails here, before every effect. Cursor's own
  // `--adapter cursor` dispatch of the same payload carries the session.
  if (shouldSkipHookAdapter(adapter, raw)) {
    if (coordEnv("AGENT_COORD_OFF") !== "1") {
      const coordRoot = resolveCoordRoot(process.cwd());
      if (coordRoot) {
        hookHealthState.coord_root = coordRoot;
        appendDebug(coordRoot, {
          ts: new Date().toISOString(),
          event_name: eventName,
          adapter,
          extra_argv: extra,
          payload_bytes: raw.length,
          cwd: process.cwd(),
          pid: process.pid,
          ppid: process.ppid,
          skipped: "cursor-payload-claude-adapter",
        });
      }
    }
    return 0;
  }

  // Kill-switch-INDEPENDENT effects: notification sounds fire BEFORE the
  // HARNERY_AGENT_COORD_OFF gate so audible feedback survives incident-triage
  // bypass: sound playback happens before the kill-switch bailout.
  // Behavior-gated; stop-failure → error, sub-agent-start → subagent-start.
  if (behavior?.soundEffects && eventName) {
    const s = soundForEvent(eventName);
    if (s) {
      const repoRoot = resolveCoordRoot(process.cwd());
      if (repoRoot) {
        let sid = "";
        let stopContinuation = false;
        try {
          const j = JSON.parse(raw) as {
            session_id?: string;
            conversation_id?: string;
            stop_hook_active?: boolean;
          };
          sid = j.session_id ?? j.conversation_id ?? "";
          // A stop with stop_hook_active is a remediation continuation of a
          // turn that already chimed; replaying the sound on every bounce
          // turns a blocked-stop loop into a repeating alarm.
          stopContinuation = eventName === "stop" && j.stop_hook_active === true;
        } catch {
          // non-JSON payload: play unkeyed (rate-limit just won't dedup)
        }
        if (!stopContinuation) {
          playSound(repoRoot, s.sound, sid, s.maxPlays);
        }
      }
    }
  }

  // Kill switch. Disables every effect of
  // agent-hook + agent-coord: no event emit, no projection, no systemMessage,
  // no G-guard verdict. Used for the cross-client `HARNERY_AGENT_COORD_OFF=1`
  // bypass during incident triage.
  if (coordEnv("AGENT_COORD_OFF") === "1") return 0;

  const coordRoot = resolveCoordRoot(process.cwd());
  if (!coordRoot) return 0;
  hookHealthState.coord_root = coordRoot;
  if (eventName === "runtime-context-retry") {
    return runRuntimeContextRetryWorker(coordRoot, adapter, extra);
  }
  if (eventName === SESSION_MAINTENANCE_EVENT) {
    return runSessionMaintenanceWorker(coordRoot, adapter);
  }
  if (eventName === BROWSER_SWEEP_EVENT) {
    return runBrowserSweepWorker(coordRoot, extra);
  }
  if (eventName === SESSION_END_TAIL_EVENT) {
    return runSessionEndTailWorker(coordRoot, adapter, extra);
  }
  if (eventName === CONTEXT_RECOVERED_EVENT) {
    return acknowledgeContextRecovery(coordRoot, adapter, raw);
  }
  const ledgerRoute = resolveLiveEventLedgerRouteV3(coordRoot, {
    rotate: !(adapter && eventName === "session-end" && sessionEndDetaches(adapter)),
  });
  if (ledgerRoute.state === "v3") noteLedgerBuild(coordRoot);

  // Always log a breadcrumb, useful when an event_type maps to null or owner
  // resolution fails. Stays cheap (one append) and self-prunes via repo log
  // rotation policy.
  const debugBase = {
    ts: new Date().toISOString(),
    event_name: eventName,
    adapter,
    extra_argv: extra,
    payload_bytes: raw.length,
    cwd: process.cwd(),
    pid: process.pid,
    ppid: process.ppid,
  };

  if (!eventName || !adapter || !behavior) {
    appendDebug(coordRoot, { ...debugBase, skipped: "missing-event-or-adapter" });
    return 0;
  }

  // Cursor's preToolUse `agent_message` is only the current narration before
  // that tool. It is not a transcript and therefore cannot prove that an
  // earlier assistant response omitted the required session-name block.
  // afterAgentResponse is the one native boundary that carries the completed
  // assistant text. Preserve only privacy-safe ritual booleans in the V3
  // producer's open-turn state; Stop consumes them into the authoritative
  // turn.completed event. The response body never enters V3 or heartbeat.
  if (behavior && eventName && eventName === behavior.completedResponseEvent) {
    return handleCompletedResponse({
      coordRoot,
      adapter,
      eventName,
      raw,
      debugBase,
      ledgerRoute,
      hookStartedAt,
      hookClock,
    });
  }

  const norm = normalizeEventName(eventName);
  if (!norm) {
    appendDebug(coordRoot, { ...debugBase, skipped: "non-canonical-event" });
    return 0;
  }

  const payload = parsePayload(raw, adapter);
  // OpenCode evaluates a permission for every tool call and reports the answer
  // in `effect`. Only `ask` waits for a person; recording the others would show
  // a session with automatic approval as needing input while its tools run.
  if (adapter === "opencode" && eventName === "permission-request") {
    const effect = (payload?.tool_input as { effect?: unknown } | undefined)?.effect;
    if (effect === "allow" || effect === "deny") {
      appendDebug(coordRoot, {
        ...debugBase,
        skipped: "opencode-permission-already-decided",
        event_type: norm.event_type,
      });
      return 0;
    }
  }
  const bridge = behavior.bridgeFor(payload?.cwd);
  const owner = resolveOwner({
    payload: payload?.raw ?? null,
    coordRoot,
    delegatorOwns: norm.event_type === "agent.started" || norm.event_type === "agent.completed",
  });
  if (!owner) {
    appendDebug(coordRoot, {
      ...debugBase,
      skipped: "no-owner-resolved",
      event_type: norm.event_type,
    });
    return 0;
  }
  hookHealthState.owner_id = owner.instance_id;
  markHookPhase(hookHealthState, "owner", performance.now());

  const sessionId = payload?.session_id ?? payload?.conversation_id ?? owner.instance_id;

  // Antigravity fires PreInvocation before EVERY model call inside a turn
  // (not only once per user prompt), and injected systemMessage steps persist
  // permanently in conversation history. Its `invocationNum` is 0-based per
  // turn (`0`, typically omitted on the wire by proto3 JSON, on the first
  // model call; `1` on the second; `2` on the third; ...). Skip every
  // non-zero continuation invocation unconditionally so a swept or unrecovered
  // producer state never fails open and floods history with repeated
  // prompt-context injections.
  if (
    adapter === "antigravity" &&
    eventName === "user-prompt-submit" &&
    payload?.hook_event_name === "PreInvocation"
  ) {
    const rawInv = payload.raw.invocationNum;
    const invNum =
      typeof rawInv === "number"
        ? rawInv
        : typeof rawInv === "string" && /^\d+$/.test(rawInv)
          ? Number(rawInv)
          : undefined;
    if (invNum !== undefined && invNum !== 0) {
      appendDebug(coordRoot, {
        ...debugBase,
        skipped: "antigravity-mid-turn-pre-invocation",
        event_type: norm.event_type,
      });
      // The one exception: a load notice is sent once per episode.
      await deliverLoadNotice(coordRoot, adapter, "UserPromptSubmit", owner.instance_id, sessionId);
      return 0;
    }
  }

  const priorCoordination = readHeartbeat(coordRoot, owner.instance_id);
  const topLevelSession =
    coordEnv("WORKFLOW_CHILD") !== "1" &&
    priorCoordination?.kind !== "subagent" &&
    priorCoordination?.kind !== "transient" &&
    !priorCoordination?.workflow_run_id;
  if (
    norm.event_type !== "session.ended" &&
    coordEnv("WORKFLOW_CHILD") !== "1" &&
    priorCoordination?.kind !== "subagent" &&
    priorCoordination?.kind !== "transient" &&
    !priorCoordination?.workflow_run_id &&
    !priorCoordination?.name?.trim()
  ) {
    assignSessionNameInProcess(coordRoot, owner.instance_id, payload, adapter);
  }

  const data = buildEventData(norm.event_type, {
    coordRoot,
    payload,
    adapter,
    instanceId: owner.instance_id,
  });
  const turnRitual =
    norm.event_type === "turn.completed" && data.assistant_reply_unavailable !== true
      ? {
          status_box_present: data.status_box_present === true,
          status_box_present_strict: data.status_box_present_strict === true,
          session_name_required: typeof data.session_name_present_for === "string",
          session_name_present: data.session_name_present === true,
          ...(typeof data.session_name_unavailable_reason === "string"
            ? { session_name_unavailable_reason: data.session_name_unavailable_reason }
            : {}),
        }
      : undefined;
  if (typeof data.session_name_unavailable_reason === "string") {
    reportSessionNameObservationUnavailable(
      coordRoot,
      owner.instance_id,
      adapter,
      eventName,
      data.session_name_unavailable_reason,
    );
  }
  const stopRemediation =
    norm.event_type === "turn.started" &&
    typeof data.prompt_text === "string" &&
    data.prompt_text.includes(STOP_REMEDIATION_MARKER);

  if (ledgerRoute.state === "blocked") {
    appendDebug(coordRoot, {
      ...debugBase,
      skipped: "v3-control-blocked",
      reason: ledgerRoute.reason,
      event_type: norm.event_type,
      owner_source: owner.source,
    });
    return 0;
  }

  const run: HookRun = {
    coordRoot,
    adapter,
    behavior,
    eventName,
    norm,
    payload: adapter === "opencode" ? withoutAssistantText(payload) : payload,
    raw,
    owner,
    sessionId,
    data,
    debugBase,
    ledgerRoute,
    hookStartedAt,
    hookClock,
    priorCoordination,
    topLevelSession,
    stopRemediation,
    bridge,
    turnRitual,
  };
  markHookPhase(hookHealthState, "prepare", performance.now());
  recordSignal(run);
  markHookPhase(hookHealthState, "record", performance.now());
  // The prompt hook already gave this prompt its context and side effects when
  // it was submitted. Its delivery only moves the turn boundary, and a delivery
  // that opened no turn must not mark the session as working.
  if (eventName === PROMPT_DELIVERED_HOOK_V3) {
    if (run.v3Result?.state === "recorded") trackOpenWork(run);
    return 0;
  }
  trackOpenWork(run);
  recordContextTelemetry(run);

  // Client-delegated workers (ADR 0268): a child's start or a parent's
  // delegate tool result records one side of the link. OpenCode can announce a
  // session before the client records its thread, so its prompts try again.
  // Fails open.
  if (
    norm.event_type === "session.started" ||
    (norm.event_type === "turn.started" && run.adapter === "opencode") ||
    (norm.event_type === "tool.completed" &&
      eventName === "post-tool-use" &&
      delegationSurfaceForTool(run.payload?.tool_name))
  ) {
    try {
      const { observeHookDelegationV3 } = await import("../agents/delegation-link-v3.ts");
      const link = observeHookDelegationV3({
        coordRoot: run.coordRoot,
        eventType: norm.event_type,
        eventName,
        generationId: run.recordedGenerationId,
        adapter: run.adapter,
        toolName: run.payload?.tool_name,
        toolResponse: run.payload?.tool_response,
      });
      if (link.state === "recorded") {
        linkOpenWorkParents(coordRoot, (id) => delegatingParent(coordRoot, id));
      }
    } catch (err) {
      logError(run.coordRoot, err, { phase: "client-delegation-link" });
    }
  }

  // Schedule capture (ADR 0271): an agent's tool call that creates or deletes
  // a schedule appends one private observation. The inline name check keeps
  // the schedule modules unloaded for every other tool. Fails open.
  if (
    norm.event_type === "tool.completed" &&
    eventName === "post-tool-use" &&
    mayBeScheduleTool(run.payload?.tool_name) &&
    !inScheduleChild()
  ) {
    try {
      const { captureScheduleToolCall, isScheduleToolName } = await import(
        "../schedule/capture.ts"
      );
      if (isScheduleToolName(run.payload?.tool_name)) {
        captureScheduleToolCall({
          coordRoot: run.coordRoot,
          toolName: run.payload?.tool_name,
          toolInput: run.payload?.tool_input,
          toolResponse: run.payload?.tool_response,
          instanceId: owner.instance_id,
          agentName: priorCoordination?.name?.trim() || undefined,
          task: priorCoordination?.task?.trim() || undefined,
          observedAt: new Date().toISOString(),
        });
      }
    } catch (err) {
      logError(run.coordRoot, err, { phase: "schedule-capture" });
    }
  }

  // Phase 8: SessionStart post-emit: project the event so the heartbeat
  // lands synchronously, run stale-sweep, and emit the adapter-shaped
  // systemMessage JSON (peer table + peer inbox + wiring check).
  // Adapter-agnostic since v0.5.0; replaces the previous bash UX layer
  // and the equivalent per-adapter bash session_start handlers.
  if (norm.event_type === "session.started") await handleSessionStarted(run);

  // Phase 8: SessionEnd cleanup: delete heartbeat + pid-map rows. Adapter-
  // agnostic since v0.5.0.
  if (norm.event_type === "session.ended") handleSessionEnded(run);

  // Phase 8: SubagentStart: the child generation was opened above from the
  // native delegation identity. Refresh its disposable projection, log the
  // lifecycle event, and emit a context message announcing the subagent.
  if (norm.event_type === "agent.started") await handleAgentStarted(run);

  // Phase 8: SubagentStop: delete subagent heartbeat + log.
  if (norm.event_type === "agent.completed") await handleAgentCompleted(run);

  // Phase 8: UserPromptSubmit: render the dedup'd peer table and peer inbox
  // and emit the adapter-shaped systemMessage JSON. Adapter-agnostic since v0.5.0.
  if (norm.event_type === "turn.started") await handleTurnStarted(run);

  if (norm.event_type === "context.compaction_completed") handlePostCompact(run);

  // turn.completed: telemetry, then the stop verdict. The
  // verdict + codex-replay previously lived in the per-adapter shell adapters;
  // agent-hook owns them now. Runs on the normal "stop" event only;
  // "stop-failure" (API error) gets no gate, matching the previous
  // stop vs stop-failure split.
  if (norm.event_type === "turn.completed" && eventName === "stop") {
    const exit = await handleStop(run);
    if (exit !== undefined) return exit;
  }

  // Phase 7: PreToolUse: heartbeat + pid-map self-heal on every tool call.
  // Adapter-agnostic: both writes have the same shape regardless of who fired.
  // Cursor/Codex bash dispatchers still fire their own G-guard logic, but the
  // heals here keep the agent-coord layer's view of liveness fresh.
  //
  // The heartbeat + pid-map heals are paired by design; they were wired
  // side-by-side in the previous pre-tool-use adapter. The Phase 4-6 refactor
  // preserved the heartbeat half but dropped the pid-map half; the pid-map
  // call was restored here afterward.
  if (norm.event_type === "tool.requested") {
    const exit = await handleToolRequested(run);
    if (exit !== undefined) return exit;
  }

  const antigravityToolFailed =
    adapter === "antigravity" &&
    eventName === "post-tool-use" &&
    typeof payload?.raw?.error === "string" &&
    payload.raw.error.length > 0;

  if (
    norm.event_type === "tool.completed" &&
    eventName === "post-tool-use" &&
    !antigravityToolFailed &&
    !(await handlePostToolUse(run))
  )
    await deliverLoadNotice(coordRoot, adapter, "PostToolUse", owner.instance_id, sessionId);

  // Phase 7: PostToolUseFailure: release claim on failed Edit (the file
  // never landed; the claim is stale). Adapter-agnostic.
  if (
    norm.event_type === "tool.completed" &&
    (eventName === "post-tool-use-failure" || antigravityToolFailed)
  )
    await handlePostToolUseFailure(run);

  return 0;
}

function delegatingParent(coordRoot: string, instanceId: string): string | undefined {
  return (
    readLiveCoordinationRow(coordRoot, instanceId)?.parent_instance_id ??
    waitingParentSession(instanceId)
  );
}

/**
 * Keep the session's open-work record current (state/open-work.ts), so a quiet
 * session that still has a turn or a background command running stays visible.
 * Opening on a tool request as well as on a prompt covers a turn that continues
 * after a refused Stop. Subagents and workflow children are tracked by their
 * parent, whose own turn or background task stays open while they run.
 */
function trackOpenWork(run: HookRun): void {
  const { coordRoot, adapter, norm, payload, owner, topLevelSession } = run;
  const type = norm.event_type;
  try {
    if (type === "session.ended") {
      clearOpenWork(coordRoot, owner.instance_id);
      return;
    }
    if (!topLevelSession) return;
    const open =
      type === "turn.started" || type === "tool.requested"
        ? "turn"
        : type === "turn.completed" && backgroundWorkRunning(adapter, payload?.raw)
          ? "background"
          : undefined;
    if (open) {
      const pid = payload?.pid ?? findAdapterAnchorPid(adapter);
      if (pid) {
        recordOpenWork(coordRoot, owner.instance_id, open, pid, new Date(), () =>
          delegatingParent(coordRoot, owner.instance_id),
        );
      }
    } else if (type === "turn.completed") {
      clearOpenWork(coordRoot, owner.instance_id);
    }
  } catch (err) {
    logError(coordRoot, err, { phase: "open-work" });
  }
}

function recordSignal(run: HookRun): void {
  const {
    coordRoot,
    adapter,
    eventName,
    norm,
    payload,
    owner,
    sessionId,
    data,
    debugBase,
    ledgerRoute,
    hookStartedAt,
    hookClock,
    priorCoordination,
    stopRemediation,
    bridge,
    turnRitual,
  } = run;
  let capturedImages: ReturnType<typeof captureImages> = [];
  if (
    norm.event_type === "tool.requested" ||
    (norm.event_type === "tool.completed" && eventName === "post-tool-use")
  ) {
    try {
      capturedImages = captureImages(coordRoot, norm.event_type, payload);
    } catch (err) {
      logError(coordRoot, err, { phase: "image-capture" });
    }
  }

  const deferV3Drain = liveHookSignalDefersDrainV3(
    eventName,
    coordEnv("EXPERIMENT_DEFER_V3_DRAIN"),
  );
  const antigravityToolFailed =
    adapter === "antigravity" &&
    eventName === "post-tool-use" &&
    typeof payload?.raw?.error === "string" &&
    payload.raw.error.length > 0;
  const v3Result = recordLiveHookSignalV3({
    coordRoot,
    route: ledgerRoute,
    eventName: antigravityToolFailed
      ? "post-tool-use-failure"
      : eventName === PROMPT_DELIVERED_HOOK_V3
        ? "user-prompt-submit"
        : eventName,
    payload,
    adapter,
    instanceId: owner.instance_id,
    ...(coordEnv("WORKFLOW_CHILD") === "1" && coordEnv("WORKFLOW_RUN_ID")
      ? {
          run_id: stableScopeId("run", coordEnv("WORKFLOW_RUN_ID")!),
          workflow_id: stableScopeId("wf", coordEnv("WORKFLOW_RUN_ID")!),
          ...(coordEnv("WORKFLOW_AGENT_ID")
            ? { workflow_agent_id: coordEnv("WORKFLOW_AGENT_ID") }
            : {}),
        }
      : {}),
    ...(bridge ? { bridge } : {}),
    hook_name: eventName,
    hook_duration_ms: Math.max(0, Math.floor(performance.now() - hookStartedAt)),
    monotonic_ns: hookClock.monotonic_ns,
    ...(stopRemediation ? { stop_remediation: true } : {}),
    ...(turnRitual ? { turn_ritual: turnRitual } : {}),
    ...(deferV3Drain ? { defer_drain: true } : {}),
    ...(norm.event_type === "session.ended" && sessionEndDetaches(adapter)
      ? { queue_only: true }
      : {}),
  });
  observeHookDebug(hookHealthState, {
    ...(v3Result ? { event_v3_state: v3Result.state } : {}),
  });
  const recordedGenerationId =
    v3Result && "event" in v3Result && "generation_id" in v3Result.event.scope
      ? (v3Result.event.scope.generation_id as `gen_${string}`)
      : undefined;
  // The first signal after an epoch change can restore the session without
  // recording an event of its own: a tool result whose request is in the old
  // epoch has nothing to pair with. Its task and claims still have to move.
  const restoredGenerationId =
    v3Result?.state === "recorded" || v3Result?.state === "already_started"
      ? { id: recordedGenerationId }
      : v3Result?.state === "unpairable_tool" || v3Result?.state === "ignored"
        ? currentProducerGeneration(coordRoot, adapter, sessionId)
        : undefined;
  if (restoredGenerationId) {
    try {
      restoreLiveCoordinationStateAfterEpochV3({
        coordRoot,
        owner: owner.instance_id,
        nativeSessionId: sessionId,
        adapter,
        prior: priorCoordination,
        currentGenerationId: restoredGenerationId.id,
      });
    } catch (error) {
      logError(coordRoot, error, { phase: "epoch-coordination-restore" });
    }
  }
  if (norm.event_type !== "session.ended") {
    try {
      ensureSessionDisplayName(coordRoot, owner.instance_id, sessionId, adapter, payload);
    } catch (error) {
      logError(coordRoot, error, { phase: "session-display-name" });
    }
  }
  if (norm.event_type === "tool.requested" && adapter === "claude-code" && run.topLevelSession) {
    try {
      healForkLineage(coordRoot, owner.instance_id, payload);
    } catch (error) {
      logError(coordRoot, error, { phase: "fork-lineage-heal" });
    }
  }
  const v3EventId =
    v3Result && "event" in v3Result
      ? v3Result.event.event_id
      : v3Result && "event_id" in v3Result
        ? v3Result.event_id
        : undefined;

  if (
    norm.event_type === "agent.started" &&
    payload &&
    v3Result?.state === "recorded" &&
    v3Result.event.event_type === "agent.started"
  ) {
    try {
      const childResult = recordLiveDelegatedChildSessionV3({
        coordRoot,
        route: ledgerRoute,
        parentEvent: v3Result.event,
        payload,
        adapter,
        ...(bridge ? { bridge } : {}),
        monotonic_ns: hookClock.monotonic_ns,
      });
      const nativeChild = payload.subagent_id ?? payload.agent_id;
      if (
        nativeChild &&
        (childResult.state === "recorded" || childResult.state === "already_started")
      ) {
        ensureLiveCoordinationHeartbeat(coordRoot, nativeChild, sessionId, adapter, payload.model);
      }
    } catch (err) {
      logError(coordRoot, err, { phase: "subagent-child-session-start" });
    }
  }

  if (v3Result?.state === "recorded" && capturedImages.length > 0) {
    try {
      recordImageArtifactsV3(coordRoot, v3Result.event, capturedImages, ledgerRoute.genesis_id);
    } catch (err) {
      logError(coordRoot, err, { phase: "image-artifact-observation" });
    }
  }

  if (
    norm.event_type === "tool.requested" &&
    v3Result &&
    v3Result.state === "recorded" &&
    "generation_id" in v3Result.event.scope
  ) {
    const intent = typeof data.intent === "string" ? data.intent : undefined;
    if (intent && intent !== "(no intent)") {
      tryWriteLiveDisplayV3(coordRoot, {
        generation_id: v3Result.event.scope.generation_id,
        event_id: v3Result.event.event_id,
        ...(typeof data.tool_name === "string" ? { executable: data.tool_name } : {}),
        intent_display: intent,
      });
    }
  }

  appendDebug(coordRoot, {
    ...debugBase,
    event_type: norm.event_type,
    owner_source: owner.source,
    ...(v3EventId ? { event_v3_id: v3EventId } : {}),
    ...(v3Result ? { event_v3_state: v3Result.state } : {}),
    ...(v3Result && "reason" in v3Result ? { event_v3_reason: v3Result.reason } : {}),
  });
  run.v3Result = v3Result;
  run.v3EventId = v3EventId;
  run.recordedGenerationId = recordedGenerationId;
}

/** The generation the producer holds for a session, or undefined when it holds none. */
function currentProducerGeneration(
  coordRoot: string,
  adapter: Adapter,
  nativeSessionId: string,
): { id: `gen_${string}` } | undefined {
  try {
    const state = readHookProducerStateV3(coordRoot, adapter, nativeSessionId);
    return state ? { id: state.generation_id as `gen_${string}` } : undefined;
  } catch {
    return undefined;
  }
}

function recordContextTelemetry(run: HookRun): void {
  const { coordRoot, adapter, norm, payload, owner, sessionId } = run;
  // Context telemetry is opportunistic and truthful: only persist a sample
  // when the adapter payload actually exposes usage/window data. Identical
  // measurements are de-duplicated before they reach the canonical stream.
  if (payload?.raw) {
    try {
      const sample = extractContextSample(payload.raw, {
        sessionId,
        adapter,
        model: payload.model,
        source: "hook",
        confidence: "reported",
      });
      if (sample) {
        const recorded = recordContextSample(coordRoot, owner.instance_id, sample);
        void recorded;
      }
    } catch (err) {
      logError(coordRoot, err, { phase: "context-sample" });
    }
  }

  // A native pre-compaction signal is the safest available point to capture
  // external work state. The operation is idempotent until recovery, so a
  // adapter retry cannot create a storm of near-identical capsules.
  if (norm.event_type === "context.compaction_started") {
    try {
      const checkpoint = checkpointContext(coordRoot, {
        sessionId,
        instanceId: owner.instance_id,
        adapter,
        cwd: payload?.cwd ?? process.cwd(),
        reason: "pre_compact",
        model: payload?.model,
        compactionId: stringField(payload?.raw.compaction_id),
      });
      void checkpoint;
    } catch (err) {
      logError(coordRoot, err, { phase: "context-checkpoint" });
    }
  }

  if (norm.event_type === "context.compaction_completed") {
    try {
      markContextCompactionCompleted(coordRoot, {
        sessionId,
        instanceId: owner.instance_id,
      });
    } catch (err) {
      logError(coordRoot, err, { phase: "context-compaction-completed" });
    }
  }
}

/** Cross-machine peer messages (ADR 0222) ride the presence fetch: import
 * whatever mail refs are already local. Reads local refs only, at most once
 * per import interval; never blocks on the network. */
async function receiveRemoteMail(coordRoot: string): Promise<void> {
  const { peerInbox } = await import("../inbox/peer-messages.ts");
  importMail(coordRoot, peerInbox(coordRoot), { throttle: true });
}

// ---------------------------------------------------------------------------
// Schedules (ADR 0271, 0272). Every helper here is best effort and never
// throws. The schedule modules load only for a project with schedule state or
// for a tool name that may be a schedule tool.
// ---------------------------------------------------------------------------

/** Bound on how long session start waits for the schedule health cue. */
const SCHEDULE_CUE_WAIT_MS = 1_500;

/** A scheduled run's child skips capture, the cue and the tick. */
function inScheduleChild(): boolean {
  // Same variable as SCHEDULE_CHILD_ENV in core/schedule/job-types.ts.
  return coordEnv("SCHEDULE_CHILD") === "1";
}

/** Cheap superset of `isScheduleToolName`: never misses a match. */
function mayBeScheduleTool(toolName: string | undefined): boolean {
  if (!toolName) return false;
  return (
    toolName === "CronCreate" ||
    toolName === "CronDelete" ||
    toolName === "RemoteTrigger" ||
    toolName.startsWith("mcp__t3")
  );
}

/**
 * Whether the project has any schedule state. Literal copies of
 * `scheduleJobFilePath` and `scheduleStateDir` in core/schedule/paths.ts, so
 * the check costs two stats and no module load.
 */
function hasScheduleState(coordRoot: string): boolean {
  return (
    existsSync(join(coordRoot, ".harnery", "schedules.jsonc")) ||
    existsSync(join(coordRoot, ".harnery", "private", "schedule"))
  );
}

/** Start a detached catch-up tick when the throttle allows one. */
async function startScheduleActivityTick(coordRoot: string): Promise<void> {
  if (inScheduleChild() || !hasScheduleState(coordRoot)) return;
  try {
    const { shouldRunActivityTick, spawnDetachedScheduleTick } = await import(
      "../schedule/tick.ts"
    );
    if (shouldRunActivityTick(coordRoot)) spawnDetachedScheduleTick(coordRoot);
  } catch (err) {
    logError(coordRoot, err, { phase: "schedule-activity-tick" });
  }
}

/**
 * Session start: read the scheduler's health (the heartbeat is read
 * synchronously, before the tick below can refresh it), start the throttled
 * tick, and resolve to the cue text. Resolves to "" when there is nothing to
 * say or the assessment takes longer than `SCHEDULE_CUE_WAIT_MS`.
 */
async function startScheduleSessionWork(coordRoot: string): Promise<string> {
  if (inScheduleChild() || !hasScheduleState(coordRoot)) return "";
  try {
    const { assessScheduleHealth, scheduleCueLines } = await import("../schedule/cue.ts");
    const health = assessScheduleHealth({ coordRoot });
    health.catch(() => {});
    await startScheduleActivityTick(coordRoot);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<null>((resolveTimeout) => {
      timer = setTimeout(() => resolveTimeout(null), SCHEDULE_CUE_WAIT_MS);
      timer.unref?.();
    });
    try {
      const result = await Promise.race([health, timeout]);
      return result ? scheduleCueLines(result).join("\n") : "";
    } finally {
      if (timer) clearTimeout(timer);
    }
  } catch (err) {
    logError(coordRoot, err, { phase: "schedule-session-cue" });
    return "";
  }
}

async function handleSessionStarted(run: HookRun): Promise<void> {
  const { coordRoot, adapter, payload, owner, sessionId, data } = run;
  // Schedules (ADR 0272): assess health before the catch-up tick can refresh
  // the heartbeat, then start the tick; the cue is awaited just before emit.
  const scheduleCue = startScheduleSessionWork(coordRoot);
  // Import mail from refs fetched earlier, so a message sent from another
  // machine while this task was away is in the inbox this context renders.
  try {
    await receiveRemoteMail(coordRoot);
  } catch (err) {
    logError(coordRoot, err, { phase: "session-start-mail" });
  }
  // A configured backup runs out of process and is freshness-gated per host.
  // Startup never waits for restic or a remote provider; the child owns no
  // hook stdio, so the harness is not held open until it finishes. A failed
  // previous run surfaces as one line in this session's context.
  let backupCue = "";
  try {
    const { scheduleBackupSnapshot } = await import("./backup-schedule.ts");
    backupCue = scheduleBackupSnapshot(coordRoot).cue ?? "";
  } catch (err) {
    logError(coordRoot, err, { phase: "backup-schedule" });
  }
  // Project self-update (ADR 0229) fires on activity. The tick costs one stat
  // when fresh and otherwise launches a detached child; queued notices for
  // this session ride the same context as the backup cue.
  const autoUpdateCue = await autoUpdateHookContext(coordRoot, owner.instance_id, {
    deliver: coordEnv("WORKFLOW_CHILD") !== "1",
    sessionStart: true,
    onError: (err, phase) => logError(coordRoot, err, { phase }),
  });
  // Bring Harnery-owned instructions up to the installed release (ADR 0306), so
  // an upgrade needs no `init`. Child runs leave it to an interactive session.
  let instructionsCue = "";
  if (coordEnv("WORKFLOW_CHILD") !== "1") {
    try {
      const { refreshInstructions, refreshNotice } = await import(
        "../../lib/instructions/refresh.ts"
      );
      const { readLiveClaims } = await import("../strays/scan.ts");
      const refreshed = refreshInstructions(coordRoot, {
        claimedPaths: () => readLiveClaims(coordRoot)?.map((claim) => claim.path) ?? null,
      });
      instructionsCue = refreshNotice(refreshed);
      if (refreshed.skipped.length > 0) {
        appendDebug(coordRoot, { effect: "instructions-refresh", skipped: refreshed.skipped });
      }
    } catch (err) {
      logError(coordRoot, err, { phase: "instructions-refresh" });
    }
  }
  // Storage maintenance can walk large stores. It runs in a detached worker so
  // session start emits its context without waiting for it; an adapter that
  // stops a slow hook would otherwise drop that context entirely.
  scheduleSessionMaintenance(coordRoot, adapter);
  let recovery: PreparedContextRecovery | null = null;
  if (payload?.source === "compact") {
    try {
      markContextCompactionCompleted(coordRoot, {
        sessionId,
        instanceId: owner.instance_id,
      });
      recovery = prepareContextRecovery(coordRoot, {
        instanceId: owner.instance_id,
        sessionId,
        cwd: payload?.cwd ?? process.cwd(),
      });
    } catch (err) {
      logError(coordRoot, err, { phase: "context-recovery-session-start" });
    }
  }
  const scheduleCueText = await scheduleCue;
  try {
    const injected = await emitSessionStartSystemMessage(
      coordRoot,
      owner.instance_id,
      sessionId,
      data,
      adapter,
      recovery?.briefing ?? "",
      [backupCue, autoUpdateCue, instructionsCue, scheduleCueText].filter(Boolean).join("\n\n"),
    );
    if (injected && recovery) {
      completeRecoveryInjection(coordRoot, owner.instance_id, sessionId, recovery);
    }
  } catch (err) {
    logError(coordRoot, err, { phase: "session-start-systemMessage" });
  }
  // Cross-machine presence is derived from the authority-safe V3 projection,
  // not the disposable heartbeat cache. Announce this session, pull peers,
  // and keep the optional live relay connected.
  try {
    publishPresence(coordRoot);
    fetchPresence(coordRoot);
    ensureRelayDaemon(coordRoot);
  } catch (err) {
    logError(coordRoot, err, { phase: "session-start-presence" });
  }
}

function handleSessionEnded(run: HookRun): void {
  const { coordRoot, adapter, behavior, owner, sessionId, v3Result } = run;
  // An adapter that clamps SessionEnd to a few seconds (Codex: 3) kills the
  // hook when it runs long. Recording the end takes dozens of disk flushes, so
  // a slow disk alone can use up the time. There the signal is only queued, and
  // a detached worker records it and cleans up. A queued signal outlives the
  // worker too: the next session start records it.
  const queue = v3Result?.state === "spooled" ? v3Result.session_hash : undefined;
  const detached =
    sessionEndDetaches(adapter) &&
    scheduleSessionEndTail(coordRoot, adapter, owner.instance_id, queue);
  clearStopCapExhaustion(coordRoot, sessionId);
  scheduleBrowserSweep(coordRoot, adapter, owner.instance_id);
  if (detached) return;
  if (queue) recordQueuedSessionEnd(coordRoot, adapter, queue);
  runSessionEndTail(coordRoot, behavior, owner.instance_id);
}

/** A SessionEnd budget at or below this many seconds moves recording and cleanup out of the hook. */
const SESSION_END_DETACH_BUDGET_SEC = 5;
const SESSION_END_TAIL_EVENT = "session-end-tail";

function sessionEndDetaches(adapter: Adapter): boolean {
  const timeout = hookTimeoutFor(ADAPTER_SPECS[adapter], "session-end");
  return timeout !== undefined && timeout <= SESSION_END_DETACH_BUDGET_SEC;
}

function scheduleSessionEndTail(
  coordRoot: string,
  adapter: Adapter,
  instanceId: string,
  queue: `hid_${string}` | undefined,
): boolean {
  const modulePath = process.argv[1];
  if (!modulePath) return false;
  try {
    const child = spawn(
      process.execPath,
      [
        modulePath,
        SESSION_END_TAIL_EVENT,
        "--adapter",
        adapter,
        "--instance-id",
        instanceId,
        ...(queue ? ["--session-queue", queue] : []),
      ],
      {
        cwd: coordRoot,
        detached: true,
        windowsHide: true,
        stdio: "ignore",
        env: childEnv(coordRoot),
      },
    );
    child.unref();
    return true;
  } catch (err) {
    logError(coordRoot, err, { phase: "session-end-tail-spawn" });
    return false;
  }
}

function runSessionEndTailWorker(
  coordRoot: string,
  adapter: Adapter | null,
  extra: string[],
): number {
  const instanceId = extraArg(extra, "--instance-id");
  if (!adapter || !instanceId) return 0;
  const queue = extraArg(extra, "--session-queue");
  if (
    queue &&
    /^hid_[a-f0-9]{64}$/.test(queue) &&
    recordQueuedSessionEnd(coordRoot, adapter, queue as `hid_${string}`) &&
    readLiveCoordinationRow(coordRoot, instanceId)
  ) {
    // The end is recorded and the session is live, so it was resumed under the
    // same ID before this worker ran. What the cleanup would remove is in use.
    return 0;
  }
  runSessionEndTail(coordRoot, adapterBehavior(adapter), instanceId);
  return 0;
}

/** Whether everything the session had queued is now recorded. */
function recordQueuedSessionEnd(
  coordRoot: string,
  adapter: Adapter,
  queue: `hid_${string}`,
): boolean {
  try {
    // The hook skipped this: it repairs or rotates the epoch when one is due.
    if (resolveLiveEventLedgerRouteV3(coordRoot).state !== "v3") return false;
    const drained = drainHookSessionIntakeV3({ coordRoot, adapter, session_hash: queue });
    observeHookDebug(hookHealthState, { event_v3_state: drained ? "drained" : "spooled" });
    return drained;
  } catch (err) {
    logError(coordRoot, err, { phase: "session-end-record" });
    return false;
  }
}

function runSessionEndTail(coordRoot: string, behavior: AdapterBehavior, instanceId: string): void {
  try {
    cleanupSessionEnd(coordRoot, instanceId);
  } catch (err) {
    logError(coordRoot, err, { phase: "session-end-cleanup" });
  }
  // Effects: archive the ending agent's journal + force a session-telemetry
  // sync (via HARNERY_CLAUDE_SESSIONS_FORCE=1), each gated by the behavior.
  if (behavior.journalMaintenance) journalArchive(coordRoot, instanceId);
  if (behavior.sessionTelemetrySync) runSessionSyncExtension(coordRoot, true);
  // Publish the post-cleanup V3 projection so remote machines see this
  // session disappear without waiting for the stale window.
  try {
    publishPresence(coordRoot);
  } catch (err) {
    logError(coordRoot, err, { phase: "session-end-presence" });
  }
}

const BROWSER_SWEEP_EVENT = "browser-sweep";
/** The ended session can take a moment to show in the records. */
const BROWSER_SWEEP_SETTLE_MS = 20_000;
/** How soon to look again at a window the person has in front, and how often. */
const BROWSER_SWEEP_RETRY_MS = 5 * 60_000;
const BROWSER_SWEEP_TRIES = 12;

/**
 * Close the ended agent's browser tabs and window in a worker that outlives
 * the hook, because it may have to wait for the grace period (ADR 0308).
 */
function scheduleBrowserSweep(coordRoot: string, adapter: Adapter, instanceId: string): void {
  const modulePath = process.argv[1];
  if (!modulePath) return;
  try {
    if (readComputerConfig(coordRoot).mode === "off") return;
    const child = spawn(
      process.execPath,
      [modulePath, BROWSER_SWEEP_EVENT, "--adapter", adapter, "--instance-id", instanceId],
      {
        cwd: coordRoot,
        detached: true,
        windowsHide: true,
        stdio: "ignore",
        env: childEnv(coordRoot),
      },
    );
    child.unref();
  } catch (err) {
    logError(coordRoot, err, { phase: "browser-sweep-spawn" });
  }
}

async function runBrowserSweepWorker(coordRoot: string, extra: string[]): Promise<number> {
  const instanceId = extraArg(extra, "--instance-id");
  if (!instanceId) return 0;
  let seenGone = false;
  for (let i = 0; i < BROWSER_SWEEP_TRIES; i++) {
    const { swept, recorded } = await sweepBrowsers(coordRoot, instanceId);
    if (!recorded) return 0;
    const mine = swept?.find((o) => o.owner_id === instanceId);
    let waitMs = BROWSER_SWEEP_RETRY_MS;
    if (mine?.state === "live" || mine?.state === "unknown") {
      // Resumed, or not readable: a later session start looks again.
      if (seenGone || i > 1) return 0;
      waitMs = BROWSER_SWEEP_SETTLE_MS;
    } else if (mine) {
      seenGone = true;
      if (mine.state === "waiting") waitMs = (mine.wait_ms ?? 0) + 1_000;
    }
    await new Promise((resolve) => setTimeout(resolve, waitMs));
  }
  return 0;
}

/** One sweep over every agent's browser work on this computer. Never throws. */
async function sweepBrowsers(
  coordRoot: string,
  instanceId?: string,
): Promise<{ swept: SweptOwner[] | null; recorded: boolean }> {
  try {
    if (readComputerConfig(coordRoot).mode === "off") return { swept: [], recorded: false };
    const { sweepBrowserWork } = await import("../../lib/computer/cleanup.ts");
    const { createBrowserGuard } = await import("../../lib/computer/browser-guard.ts");
    const { detectHost } = await import("../../lib/computer/host.ts");
    const { loadDrivers } = await import("../../lib/computer/drivers.ts");
    const { desktopLease, leaseDir } = await import("../../lib/computer/lease.ts");
    const { agentPresence } = await import("../agents/state/agent-presence.ts");
    const host = detectHost();
    if (host.kind === "unsupported" || !host.desktopStateDir) return { swept: [], recorded: false };
    const guard = createBrowserGuard({ dir: leaseDir(host.desktopStateDir) });
    const swept = sweepBrowserWork(
      {
        binName: resolveBinName(coordRoot),
        drivers: await loadDrivers(),
        browserGuard: () => guard,
        leaseDir,
        lease: desktopLease,
        now: Date.now,
      },
      host,
      agentPresence,
    );
    const closed = swept?.filter((o) => o.state === "closed") ?? [];
    if (closed.length > 0) appendDebug(coordRoot, { effect: "browser-sweep", closed });
    return { swept, recorded: guard.owners().some((o) => o.owner_id === instanceId) };
  } catch (err) {
    logError(coordRoot, err, { phase: "browser-sweep" });
    return { swept: [], recorded: false };
  }
}

async function handleAgentStarted(run: HookRun): Promise<void> {
  const { coordRoot, adapter, owner, sessionId, data } = run;
  try {
    const childInstanceId = (data.agent_id as string | undefined) ?? owner.instance_id;
    await emitSubagentStartContext(coordRoot, childInstanceId, sessionId, data, adapter);
  } catch (err) {
    logError(coordRoot, err, { phase: "subagent-start-context" });
  }
}

async function handleAgentCompleted(run: HookRun): Promise<void> {
  const { coordRoot, payload, owner } = run;
  try {
    const childInstanceId = payload?.subagent_id ?? payload?.agent_id ?? owner.instance_id;
    cleanupSessionEnd(coordRoot, childInstanceId);
    const { reconcileSessionFinalizationV3 } = await import("../agents/session-finalizer-v3.ts");
    reconcileSessionFinalizationV3(coordRoot, { archive_observations: [] });
  } catch (err) {
    logError(coordRoot, err, { phase: "subagent-stop-cleanup" });
  }
}

const CONTEXT_RECOVERED_EVENT = "context-recovered";

/**
 * Hand over the recovery briefing for the model call that follows a compaction.
 * It is not complete yet: only the adapter knows when the model received it, so
 * the receipt travels with the briefing and comes back as `context-recovered`.
 * Until then the next prompt offers the briefing again.
 */
function handlePostCompact(run: HookRun): void {
  const { coordRoot, behavior, payload, owner, sessionId, topLevelSession } = run;
  if (!behavior.postCompactBriefing || !topLevelSession) return;
  try {
    const recovery = pendingContextRecovery(run);
    if (!recovery) return;
    process.stdout.write(
      `${JSON.stringify({
        hookSpecificOutput: {
          hookEventName: "PostCompact",
          additionalContext: recovery.briefing,
          contextRecovery: recovery.checkpoint,
        },
      })}\n`,
    );
  } catch (err) {
    logError(coordRoot, err, {
      phase: "context-recovery-post-compact",
      instance_id: owner.instance_id,
      session_id: sessionId,
      cwd: payload?.cwd,
    });
  }
}

/** The briefing of a finished compaction that no model call has received yet. */
function pendingContextRecovery(run: HookRun): PreparedContextRecovery | null {
  const { coordRoot, payload, owner, sessionId } = run;
  const state = readContextState(coordRoot, sessionId);
  if (state?.phase !== "checkpointed" || state.compaction_completed_at === undefined) return null;
  return prepareContextRecovery(coordRoot, {
    instanceId: owner.instance_id,
    sessionId,
    cwd: payload?.cwd ?? process.cwd(),
  });
}

/** Complete a recovery the adapter confirms. A foreign or older receipt changes nothing. */
function acknowledgeContextRecovery(
  coordRoot: string,
  adapter: Adapter | null,
  raw: string,
): number {
  const payload = adapter ? parsePayload(raw, adapter) : null;
  const owner = resolveOwner({ payload: payload?.raw ?? null, coordRoot });
  const sessionId = payload?.session_id;
  const receipt = objectRecord(payload?.raw.context_recovery);
  const instanceId = stringField(receipt?.instance_id);
  const capsuleId = stringField(receipt?.capsule_id);
  const receiptSession = stringField(receipt?.session_id);
  const generation = numberField(receipt?.generation);
  let completed = false;
  if (owner && sessionId && receiptSession && instanceId && capsuleId && generation !== undefined) {
    const checkpoint: PreparedContextCheckpoint = {
      session_id: receiptSession,
      instance_id: instanceId,
      generation,
      capsule_id: capsuleId,
    };
    try {
      completed =
        completeContextRecovery(coordRoot, {
          sessionId,
          instanceId: owner.instance_id,
          checkpoint,
        }) !== null;
    } catch (err) {
      logError(coordRoot, err, { phase: "context-recovery-receipt" });
    }
  }
  appendDebug(coordRoot, {
    ts: new Date().toISOString(),
    event_name: CONTEXT_RECOVERED_EVENT,
    adapter,
    effect: "context-recovery-receipt",
    completed,
  });
  return 0;
}

/** Print the Stop verdict for a turn that has not ended, and write nothing. */
function runStopCheck(adapter: Adapter | null, raw: string): number {
  if (!adapter || coordEnv("AGENT_COORD_OFF") === "1") return 0;
  const coordRoot = resolveCoordRoot(process.cwd());
  if (!coordRoot) return 0;
  const result = checkStop({
    coordRoot,
    adapter,
    payload: parsePayload(raw, adapter),
    workflowChild: coordEnv("WORKFLOW_CHILD") === "1",
    bypass: coordEnv("AGENT_COORD_BYPASS_STOP") === "1",
  });
  process.stdout.write(`${JSON.stringify(result)}\n`);
  return 0;
}

async function handleTurnStarted(run: HookRun): Promise<void> {
  const {
    coordRoot,
    adapter,
    behavior,
    payload,
    owner,
    sessionId,
    debugBase,
    topLevelSession,
    stopRemediation,
    v3EventId,
  } = run;
  // Effects: reset per-turn sound rate-limit counters + update mobile/office
  // presence (T3 Code client source when hosted in T3, else prompt heuristic).
  if (behavior.soundEffects) resetSoundCounters(sessionId);
  if (topLevelSession && !stopRemediation) {
    detectTurnPresence({
      adapter,
      nativeSessionId: payload?.session_id,
      prompt: (payload?.raw?.prompt as string | undefined) ?? "",
      allowPromptFallback: behavior.promptPresenceDetection,
    });
  }
  // Presence: throttled pull of peer machines' presence refs (default 60s
  // interval; the systemMessage below reads whatever is locally known).
  try {
    fetchPresence(coordRoot);
    await receiveRemoteMail(coordRoot);
  } catch (err) {
    logError(coordRoot, err, { phase: "user-prompt-submit-presence" });
  }
  let recovery: PreparedContextRecovery | null = null;
  try {
    recovery = pendingContextRecovery(run);
  } catch (err) {
    logError(coordRoot, err, { phase: "context-recovery-user-prompt" });
  }
  let hostPromptContext = "";
  const hostPromptEnabled = hostPromptContextConfig(coordRoot)?.enabled === true;
  if (hostPromptEnabled && topLevelSession && !stopRemediation) {
    try {
      const { runPromptContext } = await import("./prompt-context/runner.ts");
      const result = await runPromptContext({
        coordRoot,
        adapter,
        sessionId,
        turnId: payload?.turn_id ?? v3EventId ?? sessionId,
        cwd: payload?.cwd ?? process.cwd(),
        prompt: payload?.prompt ?? "",
      });
      appendDebug(coordRoot, {
        ...debugBase,
        effect: "prompt-context",
        ...result.audit,
      });
      hostPromptContext = result.context ?? "";
    } catch (err) {
      logError(coordRoot, err, { phase: "prompt-context-user-prompt" });
    }
  }
  // Schedules (ADR 0272): throttled catch-up tick only; no cue on a prompt.
  await startScheduleActivityTick(coordRoot);
  // Project self-update (ADR 0229): see handleSessionStarted.
  const autoUpdateCue = await autoUpdateHookContext(coordRoot, owner.instance_id, {
    deliver: coordEnv("WORKFLOW_CHILD") !== "1",
    onError: (err, phase) => logError(coordRoot, err, { phase }),
  });
  // A turn the Stop remediation cap let end unfinished leaves a cue for the
  // session's next real prompt: name the unmet rule and ask for a fix + report.
  let stopCapCue = "";
  if (!stopRemediation) {
    try {
      const { takeStopCapExhaustion, formatStopCapCue } = await import("./remediation-cap.ts");
      const exhaustion = takeStopCapExhaustion(coordRoot, sessionId);
      if (exhaustion) stopCapCue = formatStopCapCue(exhaustion, endOfTurnStatusCommand(coordRoot));
    } catch (err) {
      logError(coordRoot, err, { phase: "user-prompt-stop-cap-cue" });
    }
  }
  try {
    const injected = await emitUserPromptSubmitSystemMessage(
      coordRoot,
      owner.instance_id,
      sessionId,
      adapter,
      payload?.cwd,
      recovery?.briefing ?? "",
      hostPromptContext,
      [stopCapCue, autoUpdateCue].filter(Boolean).join("\n\n"),
    );
    if (injected && recovery) {
      completeRecoveryInjection(coordRoot, owner.instance_id, sessionId, recovery);
    }
  } catch (err) {
    logError(coordRoot, err, { phase: "user-prompt-submit-systemMessage" });
  }
}

async function handleStop(run: HookRun): Promise<number | undefined> {
  const { coordRoot, adapter, behavior, payload, owner, sessionId, data, debugBase } = run;
  // Session telemetry sync remains an independent side effect.
  if (behavior.sessionTelemetrySync) runSessionSyncExtension(coordRoot, false);

  // Publish after the canonical turn event has landed so the blob carries
  // current task, activity, and claim state. Re-ensure the relay here because
  // its daemon intentionally exits when a machine has no live sessions.
  try {
    publishPresence(coordRoot);
    publishMail(coordRoot);
    ensureRelayDaemon(coordRoot);
  } catch (err) {
    logError(coordRoot, err, { phase: "stop-presence" });
  }

  // Claude Code may move a running foreground command (often the agent's own
  // commit and push) into the background to deliver a user message, and
  // Antigravity reports `fullyIdle: false` on Stop while background commands
  // or subagents are still running. Until they report back, finalization
  // cannot pass, so the verdict defers the status demands instead of bouncing
  // the agent in a loop.
  const antigravityBackgroundBusy = adapter === "antigravity" && payload?.raw?.fullyIdle === false;
  const pendingBackgroundHandoffs =
    adapter === "claude-code"
      ? scanPendingBackgroundHandoffs(
          payload?.transcript_path ??
            behavior.discoverTranscript?.(payload?.session_id ?? sessionId),
        )
      : antigravityBackgroundBusy
        ? ["antigravity:background_tasks_running"]
        : [];

  const bypass = coordEnv("AGENT_COORD_BYPASS_STOP") === "1";
  const workflowChild = coordEnv("WORKFLOW_CHILD") === "1";
  let finalGitState: StopGitFinalization | undefined;
  if (
    agentsRequireGitFinalization(coordRoot) &&
    adapter !== "codex" &&
    !bypass &&
    !workflowChild &&
    pendingBackgroundHandoffs.length === 0
  ) {
    finalGitState = observeStopGitFinalization(coordRoot, owner.instance_id, sessionId);
    appendDebug(coordRoot, {
      ...debugBase,
      effect: "stop-git-finalization",
      state: finalGitState.state,
      ...(finalGitState.state === "observed"
        ? { ok: finalGitState.result.ok }
        : { reason: finalGitState.reason }),
    });
  }

  // Stop verdict (V3 ritual + task/status gate). Direct in-process call: the
  // rule lives in Harnery. agent-hook already emitted this turn.completed
  // with privacy-safe ritual observations, so the evidence is in the stream.
  const rawVerdict = evaluateStopHook(coordRoot, {
    rule: "stop-hook",
    instance_id: owner.instance_id,
    session_id: sessionId,
    adapter,
    stop_hook_active: payload?.stop_hook_active === true,
    status_box_present_strict: data.status_box_present_strict === true,
    session_name_observation_unavailable: typeof data.session_name_unavailable_reason === "string",
    bypass,
    workflow_child: workflowChild,
    pending_background_handoff: pendingBackgroundHandoffs.length > 0,
    final_git_state: finalGitState,
  });
  // Heal what the hook can do itself instead of refusing (ADR 0266).
  const { healStopForSession } = await import("./stop-heal.ts");
  const heal = await healStopForSession(
    coordRoot,
    adapter,
    owner.instance_id,
    sessionId,
    rawVerdict,
    finalGitState?.state === "observed",
  );
  const verdict = heal.verdict;
  if (Object.keys(heal.debug).length > 0) {
    appendDebug(coordRoot, {
      ...debugBase,
      effect: "stop-heal",
      rule: verdict.rule,
      ...heal.debug,
    });
  }
  if (verdict.rule === "stop-hook.background_handoff_deferred") {
    appendDebug(coordRoot, {
      ...debugBase,
      effect: "stop-deferred-background-handoff",
      background_task_ids: pendingBackgroundHandoffs,
    });
  }
  if (!verdict.allow) {
    // Re-arm the prompt-time ritual reminder; it is otherwise shown only on a
    // session's first prompt so the per-prompt context stays small.
    try {
      const { markTurnRitualBounced } = await import("../agents/render/prompt-context.ts");
      // Healing leaves only the steps it refused; OpenCode is never healed.
      const missed = Array.isArray(heal.debug.refused_rules)
        ? (heal.debug.refused_rules as string[])
        : (rawVerdict.pending_blocks ?? [verdict]).map((block) => block.rule);
      markTurnRitualBounced(coordRoot, owner.instance_id, missed);
    } catch (err) {
      logError(coordRoot, err, { phase: "stop-ritual-rearm" });
    }
    // Backstop for sessions whose evidence can never land (e.g. a headless
    // child whose status command resolves to a different owner): after
    // `cap` consecutive blocked stops in one cycle, allow the stop instead
    // of bouncing the model forever. Cycle boundaries come from the
    // adapter's continuation flag, so adapters without one are unaffected.
    const { recordRemediationBlock } = await import("./remediation-cap.ts");
    const remediation = recordRemediationBlock(sessionId, payload?.stop_hook_active === true);
    if (remediation.exceeded) {
      appendDebug(coordRoot, {
        ...debugBase,
        skipped: "stop-remediation-cap-exhausted",
        blocked_rule: verdict.rule,
        blocked_count: remediation.count,
        session_id: sessionId,
        remediation_cycle_anchor: verdict.remediation_cycle_anchor,
      });
      // The stop is allowed, but never silently: the human sees a notice
      // where the adapter supports one, and the next prompt carries a cue.
      try {
        const { recordStopCapExhaustion, formatStopCapNotice } = await import(
          "./remediation-cap.ts"
        );
        const exhaustion = {
          rule: verdict.rule,
          ...(verdict.reason ? { reason: verdict.reason } : {}),
          blocked_count: remediation.count - 1,
          at: new Date().toISOString(),
        };
        recordStopCapExhaustion(coordRoot, sessionId, exhaustion);
        const { emitStopCapNotice } = await import("./adapter/output.ts");
        emitStopCapNotice(adapter, formatStopCapNotice(exhaustion));
      } catch (err) {
        logError(coordRoot, err, { phase: "stop-remediation-cap-notice" });
      }
    } else {
      // Adapter-aware enforcement channel: Claude Code honors exit-2 + stderr
      // as a turn block; Cursor ignores exit codes and re-prompts only via a
      // `followup_message` it auto-submits.
      const { emitStopOutcome } = await import("./adapter/output.ts");
      return emitStopOutcome(adapter, { verdict }, coordRoot);
    }
  } else {
    const { clearRemediationCount } = await import("./remediation-cap.ts");
    clearRemediationCount(sessionId);
    if (heal.userMessage) {
      const { emitStopUserMessage } = await import("./adapter/output.ts");
      emitStopUserMessage(adapter, heal.userMessage);
    }
  }

  // An explicit end requested from inside this turn cannot be authoritative
  // until the adapter has committed turn.completed above. Reconcile only
  // when such a request exists; any later real work cancels it in the
  // finalizer instead of being terminated underneath the agent.
  // A deferred stop proves nothing about finalization; an explicit end must
  // wait for the turn that reports the background task's result.
  if (verdict.rule === "stop-hook.background_handoff_deferred") {
    if (behavior.runtimeContextRetry) scheduleRuntimeContextRetry(coordRoot, adapter, sessionId);
    return undefined;
  }
  try {
    const { hasPendingExplicitSessionEndV3, reconcileSessionFinalizationV3 } = await import(
      "../agents/session-finalizer-v3.ts"
    );
    if (hasPendingExplicitSessionEndV3(coordRoot)) {
      reconcileSessionFinalizationV3(coordRoot);
    }
  } catch (err) {
    logError(coordRoot, err, { phase: "stop-explicit-session-finalization" });
  }
  if (behavior.runtimeContextRetry) scheduleRuntimeContextRetry(coordRoot, adapter, sessionId);
  return undefined;
}

async function handleToolRequested(run: HookRun): Promise<number | undefined> {
  const { coordRoot, adapter, behavior, payload, owner, sessionId, data, recordedGenerationId } =
    run;
  try {
    // Recorded fork lineage, heal-path flavor. A forked CC conversation
    // never fires its own session.started (SessionStart fires under the
    // PARENT's session id with source=resume, before the fork id is
    // minted; verified 2026-08-05), so the fork's new instance first
    // materializes right here. Gate detection on "no heartbeat yet" so the
    // transcript scan runs once per instance lifetime, not per tool call.
    refreshPidmap(coordRoot, owner.instance_id, adapter, payload?.pid);
  } catch (err) {
    logError(coordRoot, err, { phase: "pre-tool-use-heal" });
  }

  // The suggested name is a pending display latch. The set-task call itself
  // runs before a name exists; every later tool waits until the exact block
  // is the first assistant text after the mint result. Cursor supplies
  // agent_message directly; Claude Code and Codex are resolved from their
  // JSONL transcripts. Cursor's current narration can provide positive
  // evidence, but cannot disprove an earlier response; afterAgentResponse
  // stamps that durable sighting. Later commentary must not erase an
  // already-correct display, and unavailable evidence must not deadlock
  // every tool.
  try {
    const displayAllowed = await enforcePendingSessionNameDisplay(
      coordRoot,
      owner.instance_id,
      adapter,
      payload,
      generationBoundHeartbeat(readHeartbeat(coordRoot, owner.instance_id), recordedGenerationId),
    );
    if (!displayAllowed) return 0;
  } catch (err) {
    logError(coordRoot, err, { phase: "pre-tool-use-session-name" });
  }

  // Windows-native Codex + WSL UNC only: block the one cross-shell shape
  // proven to corrupt argument boundaries. Normal WSL argv calls, literal
  // bash -s scripts, native Linux/macOS sessions, and every other adapter
  // pass through. The host instructions name its concrete safe bridge.
  const unsafeShellReason =
    behavior.unsafeCrossShellReason?.({
      cwd: payload?.cwd,
      toolName: payload?.tool_name,
      toolInput: payload?.tool_input,
    }) ?? null;
  if (unsafeShellReason) {
    const { emitDeny } = await import("./adapter/output.ts");
    emitDeny(adapter, unsafeShellReason);
    return 0;
  }

  const waiterReason = shellWaiterReason(payload?.tool_name, payload?.tool_input);
  if (waiterReason) {
    const { emitDeny } = await import("./adapter/output.ts");
    emitDeny(adapter, waiterReason);
    return 0;
  }

  const rmReason = shellRmReason(
    payload?.tool_name,
    payload?.tool_input,
    resolveBinName(coordRoot),
  );
  if (rmReason) {
    const { emitDeny } = await import("./adapter/output.ts");
    emitDeny(adapter, rmReason);
    return 0;
  }

  const commitTreeReason = shellCommitTreeReason(
    payload?.tool_name,
    payload?.tool_input,
    resolveBinName(coordRoot),
  );
  if (commitTreeReason) {
    const { emitDeny } = await import("./adapter/output.ts");
    emitDeny(adapter, commitTreeReason);
    return 0;
  }

  // A project that keeps every agent in one checkout refuses new worktrees.
  if (agentsWorktreePolicy(coordRoot) === "deny") {
    const worktreeDenial = worktreeReason(payload?.tool_name, payload?.tool_input);
    if (worktreeDenial) {
      const { emitDeny } = await import("./adapter/output.ts");
      emitDeny(adapter, worktreeDenial);
      return 0;
    }
  }

  // G-guard for ALL adapters. Claude Code previously ran this via a
  // pre-tool-use bash adapter (which called `agent-coord verdict --rule=claim`);
  // that adapter is now deleted, so agent-hook owns the deny for every adapter.
  // emitDeny() inside emits the adapter-shaped permission JSON (claude-code +
  // codex use hookSpecificOutput.permissionDecision; cursor uses .permission).
  // apply_patch (codex) parses paths from the patch body and runs verdict
  // per-path; Edit/Write/NotebookEdit resolve a single target. Non-write tools
  // (incl. Agent) yield no targets and pass through with no deny.
  let guardAllowed = true;
  try {
    guardAllowed = await runPreToolUseGuard(
      coordRoot,
      owner.instance_id,
      sessionId,
      data,
      adapter,
      payload?.tool_input,
    );
  } catch (err) {
    logError(coordRoot, err, { phase: "pre-tool-use-guard" });
  }
  if (!guardAllowed) return 0;

  // Heavy shell checks queue for a machine-wide admission slot when the
  // project configures one. Fails open: any error runs the command as written.
  try {
    if (await emitAdmissionRewrite(coordRoot, adapter, payload)) return 0;
  } catch (err) {
    logError(coordRoot, err, { phase: "pre-tool-use-admission" });
  }

  // A subagent launch on a nearly spent account gets a one-line reminder of
  // the sibling account with room. Advisory only; the launch proceeds.
  if (isSubagentTool(payload?.tool_name) && coordEnv("WORKFLOW_CHILD") !== "1") {
    const note = await routeNoteFor(
      coordRoot,
      adapter,
      owner.instance_id,
      "PreToolUse",
      payload?.tool_name,
      payload?.tool_input,
    );
    if (note) {
      const { emitContext } = await import("./adapter/output.ts");
      if (emitContext(adapter, "PreToolUse", note)) return 0;
    }
  }
  return undefined;
}

/** The usage-routing line for a hook event; "" when none is due or on error. */
async function routeNoteFor(
  coordRoot: string,
  adapter: Adapter,
  instanceId: string,
  event: RouteNoteEvent,
  toolName?: string,
  toolInput?: unknown,
): Promise<string> {
  try {
    const { sessionRouteNote } = await import("./usage-route-note.ts");
    return sessionRouteNote({
      adapter,
      event,
      instanceId,
      bin: resolveBinName(coordRoot),
      toolName,
      toolInput,
    });
  } catch (err) {
    logError(coordRoot, err, { phase: "usage-route-note" });
    return "";
  }
}

/**
 * Whether Git Bash can start `bin`. It runs the extensionless npm script or an
 * .exe, never a .cmd file, and a rewrite to a missing command would fail a
 * command that works as written.
 */
function gitBashFinds(bin: string): boolean {
  return (process.env.PATH ?? "")
    .split(delimiter)
    .some((dir) => dir && ["", ".exe"].some((end) => existsSync(join(dir, `${bin}${end}`))));
}

async function emitAdmissionRewrite(
  coordRoot: string,
  adapter: Adapter,
  payload: HookRun["payload"],
): Promise<boolean> {
  const guard = readAdmissionConfig(coordRoot)?.guard;
  if (!guard) return false;
  const { admissionHookOutput } = await import("./shell-admission.ts");
  const bin = resolveBinName(coordRoot);
  const output = admissionHookOutput({
    adapter,
    ...guard,
    bin,
    binAvailable: process.platform !== "win32" || gitBashFinds(bin),
    projectRoot: coordRoot,
    toolName: payload?.tool_name,
    toolInput: payload?.tool_input,
    cwd: payload?.cwd,
    skip: coordEnv("ADMISSION_SKIP") === "1" || Boolean(coordEnv("ADMISSION_HELD")),
    platform: process.platform,
  });
  if (!output) return false;
  process.stdout.write(`${JSON.stringify(output)}\n`);
  return true;
}

/** Returns whether it wrote context: a hook may print only one answer. */
async function handlePostToolUse(run: HookRun): Promise<boolean> {
  const { coordRoot, adapter, eventName, payload, owner } = run;
  // Inject the full instruction only at the successful tool boundary that
  // actually minted or retried a name: the first non-empty set-task, a
  // pending-name set-task retry, or the transition to lifecycle done. The
  // coordination row intentionally remains pending until transcript evidence
  // catches up, so the latch alone cannot drive injection: that would print
  // the same block after every later tool.
  //
  // Between those two extremes sits a bounded reminder. Since ADR 0182 the
  // PreToolUse gate allows a tool when transcript evidence is unavailable
  // and says so only on stderr, which the model never reads. A model that
  // skipped the block after the mint was therefore never asked again
  // (ADR 0183). While the requested title is still pending, ordinary tool
  // results carry an idempotent reminder up to a fixed count; coordination
  // chores (set-task, status, suggest-name) are skipped because a mint or
  // retry response already carries the full instruction and an end-turn
  // status is the wrong place to ask.
  try {
    // A workflow child has no user-visible title to set.
    if (coordEnv("WORKFLOW_CHILD") === "1") return false;
    // The live row copies every name-display field from a current heartbeat
    // cache and leaves them unset otherwise, so a raw cache with nothing
    // pending proves the row has nothing pending either. That skips a full
    // ledger read on almost every tool call; only a pending title pays for
    // the authoritative check below.
    if (!sessionNameDisplayPending(readHeartbeat(coordRoot, owner.instance_id))) return false;
    const row = readLiveCoordinationRow(coordRoot, owner.instance_id);
    const request = pendingTitleRequest(adapter, process.env, row);
    if (!request) return false;
    const name = request.owed;
    const minted = toolResponseMintedSessionName(payload?.tool_response, name);
    const decision = postToolTitleDecision(
      request,
      row,
      {
        toolName: payload?.tool_name,
        toolInput: payload?.tool_input,
        toolServer: payload?.tool_server,
        toolResponse: payload?.tool_response,
      },
      minted,
    );
    if (decision.kind === "suppressed") {
      // A client title changes only at session start and at done; a name
      // minted in between is recorded as shown without asking for anything.
      stampSessionNameSeen(coordRoot, owner.instance_id, name);
      appendDebug(coordRoot, {
        ts: new Date().toISOString(),
        event_name: eventName,
        adapter,
        instance_id: owner.instance_id,
        effect: "session-title-change-suppressed",
        title_surface: request.surface.id,
        session_title_applied_for: decision.applied,
        session_name_pending: name,
      });
    } else if (decision.kind === "instruct") {
      // Record the title before asking for it. The suggestion can still
      // change afterwards (an assigned-name rewrite, a lifecycle re-mint, a
      // rebuilt cache), and the agent must not be stranded for displaying
      // exactly what it was handed.
      stampSessionNameRequested(coordRoot, owner.instance_id, name);
      const { emitContext } = await import("./adapter/output.ts");
      return emitContext(adapter, "PostToolUse", decision.text);
    } else if (decision.kind === "applied") {
      stampSessionTitleApplied(coordRoot, owner.instance_id, decision.title, request.surface.id);
      appendDebug(coordRoot, {
        ts: new Date().toISOString(),
        event_name: eventName,
        adapter,
        instance_id: owner.instance_id,
        effect: "session-title-applied",
        title_surface: request.surface.id,
        session_title_applied_for: decision.title,
        session_name_pending: name,
        ...(decision.drift ? { session_name_drift: true } : {}),
      });
    } else if (decision.kind === "fallback") {
      return await emitTitleFallback(run, request.surface.id, name, decision, "PostToolUse");
    } else if (!decision.allowedWhilePending) {
      const due = sessionNameDisplayReminderDue(row);
      const command = extractBashCommand(payload?.tool_name, payload?.tool_input);
      if (due && !isSessionNameRemediationCommand(command, resolveBinName(coordRoot))) {
        stampSessionNameReminded(coordRoot, owner.instance_id, due);
        appendDebug(coordRoot, {
          ts: new Date().toISOString(),
          event_name: eventName,
          adapter,
          instance_id: owner.instance_id,
          effect: "session-name-display-reminded",
          session_name_pending: due,
          reminders: (row?.session_name_display_reminders ?? 0) + 1,
        });
        const { emitContext } = await import("./adapter/output.ts");
        return emitContext(adapter, "PostToolUse", request.surface.reminder(due, request.ctx));
      }
    }
  } catch (err) {
    logError(coordRoot, err, { phase: "post-tool-use-session-name" });
  }
  return false;
}

/**
 * Tell the agent about the load its own jobs cause while it still works
 * (ADR 0320). Antigravity takes no context after a tool and gets it before its
 * next model call instead, so nothing is taken from the file for it here.
 */
async function deliverLoadNotice(
  coordRoot: string,
  adapter: Adapter,
  event: "PostToolUse" | "UserPromptSubmit",
  instanceId: string,
  sessionId: string,
): Promise<void> {
  if (coordEnv("WORKFLOW_CHILD") === "1") return;
  if (adapter === "antigravity" && event === "PostToolUse") return;
  try {
    const text = takeLoadNotice({ coordRoot, instanceId, sessionId });
    if (!text) return;
    const { emitContext } = await import("./adapter/output.ts");
    emitContext(adapter, event, text);
  } catch (err) {
    logError(coordRoot, err, { phase: "load-notice" });
  }
}

async function handlePostToolUseFailure(run: HookRun): Promise<void> {
  const { coordRoot, adapter, payload, owner, data } = run;
  try {
    releaseClaimOnFailure(coordRoot, owner.instance_id, data, payload?.tool_input);
  } catch (err) {
    logError(coordRoot, err, { phase: "post-tool-use-failure-release" });
  }
  // A rename call that failed outright arrives here instead of PostToolUse.
  // The name block is then owed for the same title.
  try {
    if (coordEnv("WORKFLOW_CHILD") === "1") return;
    if (!sessionNameDisplayPending(readHeartbeat(coordRoot, owner.instance_id))) return;
    const row = readLiveCoordinationRow(coordRoot, owner.instance_id);
    const request = pendingTitleRequest(adapter, process.env, row);
    if (!request || titleChangeSuppressed(row, request.owed)) return;
    const fallback = failedTitleAttempt(request, row, {
      toolName: payload?.tool_name,
      toolInput: payload?.tool_input,
      toolServer: payload?.tool_server,
      toolResponse: payload?.tool_response ?? payload?.raw.error,
    });
    if (fallback) {
      await emitTitleFallback(
        run,
        request.surface.id,
        request.owed,
        fallback,
        "PostToolUseFailure",
      );
    }
  } catch (err) {
    logError(coordRoot, err, { phase: "post-tool-use-failure-session-title" });
  }
}

/**
 * Record that the session's own title surface failed to deliver `owed`, and
 * send the name-block instruction the first time. Later requests for the same
 * title resolve to the name-block surface, so the gate and reminders use its
 * wording from here on.
 */
async function emitTitleFallback(
  run: HookRun,
  surfaceId: string,
  owed: string,
  fallback: { text: string; reason: string; first: boolean },
  hookEventName: "PostToolUse" | "PostToolUseFailure",
): Promise<boolean> {
  const { coordRoot, adapter, eventName, owner } = run;
  stampSessionTitleFallback(coordRoot, owner.instance_id, owed);
  appendDebug(coordRoot, {
    ts: new Date().toISOString(),
    event_name: eventName,
    adapter,
    instance_id: owner.instance_id,
    effect: "session-title-fallback",
    title_surface: surfaceId,
    reason: fallback.reason,
    session_name_pending: owed,
    ...(fallback.first ? {} : { repeated: true }),
  });
  if (!fallback.first) return false;
  stampSessionNameRequested(coordRoot, owner.instance_id, owed);
  if (hookEventName === "PostToolUse") {
    const { emitContext } = await import("./adapter/output.ts");
    return emitContext(adapter, "PostToolUse", fallback.text);
  }
  // Antigravity expects `{}` on PostToolUse (including failed calls) and never
  // consumes Claude Code's hookSpecificOutput envelope.
  if (adapter === "antigravity") return false;
  // The shared emitter covers only the events every adapter accepts context
  // on; the failure event uses the same envelope with its own event name.
  const json =
    adapter === "cursor"
      ? { additional_context: fallback.text }
      : {
          hookSpecificOutput: {
            hookEventName: "PostToolUseFailure",
            additionalContext: fallback.text,
          },
        };
  process.stdout.write(`${JSON.stringify(json)}\n`);
  return true;
}

async function handleCompletedResponse(run: CompletedResponseRun): Promise<number> {
  const { coordRoot, adapter, eventName, raw, debugBase, ledgerRoute, hookStartedAt, hookClock } =
    run;
  const payload = parsePayload(raw, adapter);
  const owner = resolveOwner({ payload: payload?.raw ?? null, coordRoot });
  if (!owner) {
    appendDebug(coordRoot, { ...debugBase, skipped: "no-owner-resolved" });
    return 0;
  }
  markHookPhase(hookHealthState, "owner", performance.now());
  const row = readLiveCoordinationRow(coordRoot, owner.instance_id);
  const name = sessionNameDisplayPending(row);
  const text = typeof payload?.raw.text === "string" ? payload.raw.text : "";
  const sighting = matchSessionNameDisplay(row, text);
  if (sighting) {
    stampSessionNameSeen(coordRoot, owner.instance_id, sighting.pending);
    appendDebug(coordRoot, {
      ...debugBase,
      effect: "session-name-display-stamped",
      session_name_pending: sighting.pending,
      ...(sighting.displayed === sighting.pending
        ? {}
        : { session_name_displayed: sighting.displayed, session_name_drift: true }),
    });
  } else if (!name) {
    // Nothing was owed. Distinct from a miss: conflating the two is what made
    // a latched Cursor session undiagnosable from this log.
    appendDebug(coordRoot, { ...debugBase, skipped: "no-pending-session-name" });
  } else {
    appendDebug(coordRoot, {
      ...debugBase,
      skipped: "session-name-block-absent",
      session_name_pending: name,
      reply_bytes: text.length,
      reply_leads_with_fence: /^\s*`{3,}/.test(text),
    });
  }
  if (ledgerRoute.state === "blocked") {
    appendDebug(coordRoot, {
      ...debugBase,
      skipped: "v3-control-blocked",
      reason: ledgerRoute.reason,
      owner_source: owner.source,
    });
    return 0;
  }
  const statusBoxPresentStrict = scanAssistantStatusBoxPresent(undefined, text);
  // The hook parser needs the completed reply long enough to scan it, but
  // durable hook intake must never retain that body. Keep every other native
  // field so turn correlation remains available to the producer.
  const { text: _completedReply, ...privacySafeRaw } = payload?.raw ?? {};
  const privacySafePayload = payload ? { ...payload, raw: privacySafeRaw } : null;
  markHookPhase(hookHealthState, "prepare", performance.now());
  const v3Result = recordLiveHookSignalV3({
    coordRoot,
    route: ledgerRoute,
    eventName,
    payload: privacySafePayload,
    adapter,
    instanceId: owner.instance_id,
    hook_name: eventName,
    hook_duration_ms: Math.max(0, Math.floor(performance.now() - hookStartedAt)),
    monotonic_ns: hookClock.monotonic_ns,
    turn_ritual: {
      status_box_present: statusBoxPresentStrict,
      status_box_present_strict: statusBoxPresentStrict,
      session_name_required: name !== undefined,
      session_name_present: name ? assistantTextStartsWithSessionNameBlock(text, name) : false,
    },
  });
  markHookPhase(hookHealthState, "record", performance.now());
  observeHookDebug(hookHealthState, { event_v3_state: v3Result.state });
  appendDebug(coordRoot, {
    ...debugBase,
    effect: "cursor-response-ritual-observed",
    owner_source: owner.source,
    event_v3_state: v3Result.state,
    status_box_present_strict: statusBoxPresentStrict,
    ...(v3Result.state === "observed"
      ? {
          generation_id: v3Result.generation_id,
          turn_id: v3Result.turn_id,
          response_observed_at: v3Result.observed_at,
        }
      : {}),
  });
  return 0;
}

const SESSION_MAINTENANCE_EVENT = "session-maintenance";

function scheduleSessionMaintenance(coordRoot: string, adapter: Adapter): void {
  const modulePath = process.argv[1];
  if (!modulePath) return;
  try {
    const child = spawn(
      process.execPath,
      [modulePath, SESSION_MAINTENANCE_EVENT, "--adapter", adapter],
      {
        cwd: coordRoot,
        detached: true,
        windowsHide: true,
        stdio: "ignore",
        env: childEnv(coordRoot),
      },
    );
    child.unref();
  } catch (err) {
    logError(coordRoot, err, { phase: "session-maintenance-spawn" });
  }
}

/**
 * Session-start storage maintenance, run out of the hook's process. Every step
 * is best-effort and throttled by its own stamp: a failure logs and never
 * reaches the session.
 */
async function runSessionMaintenanceWorker(
  coordRoot: string,
  adapter: Adapter | null,
): Promise<number> {
  const journalMaintenance = adapter ? adapterBehavior(adapter).journalMaintenance : false;
  // Effect (journal-maintaining adapters): prune stale journal archives +
  // sweep orphans. The recovery cue is read separately at session start.
  if (journalMaintenance) journalJanitor(coordRoot);
  imageJanitor(coordRoot);
  const { autoCleanArtifacts } = await import("../artifacts/index.ts");
  const { autoCleanEventV3Archives } = await import("../events/v3/archive-retention.ts");
  const { createAutomaticMaintenanceComposition, runAutomaticMaintenancePass } = await import(
    "../storage/maintenance-providers.ts"
  );
  // Effect: throttled hourly artifact sweep (see autoCleanArtifacts). It
  // deletes expired workspaces, plus unheld workspaces over the per-bundle
  // ceiling or repository budget once they have been idle past
  // artifacts.idle_grace_hours. Each deletion is rechecked first and recorded
  // in .harnery/artifact-deletions.jsonl.
  try {
    autoCleanArtifacts(coordRoot);
  } catch (err) {
    logError(coordRoot, err, { phase: "artifact-auto-clean" });
  }
  // Effect: apply the same daily throttle to closed V3 epochs. The newest
  // recovery epochs remain protected by the archive retention policy.
  try {
    autoCleanEventV3Archives(coordRoot);
  } catch (err) {
    logError(coordRoot, err, { phase: "event-v3-archive-auto-clean" });
  }
  // Plan one bounded, claim-first global slice from cached pressure only.
  // Existing owner janitors above remain the only active executors until
  // each provider receives a separate production activation.
  try {
    await runAutomaticMaintenancePass(
      createAutomaticMaintenanceComposition(coordRoot, {
        journal: () => {
          if (journalMaintenance) journalJanitor(coordRoot);
        },
        images: () => imageJanitor(coordRoot),
        artifacts: () => autoCleanArtifacts(coordRoot),
      }),
    );
  } catch (err) {
    logError(coordRoot, err, { phase: "storage-maintenance-auto" });
  }
  // Effect: close browser work whose agent died, or whose end-of-session
  // worker did not finish (ADR 0308).
  await sweepBrowsers(coordRoot);
  return 0;
}

function scheduleRuntimeContextRetry(
  coordRoot: string,
  adapter: Adapter,
  nativeSessionId: string,
): void {
  const modulePath = process.argv[1];
  if (!modulePath) return;
  try {
    const child = spawn(
      process.execPath,
      [modulePath, "runtime-context-retry", "--adapter", adapter, "--session-id", nativeSessionId],
      {
        cwd: coordRoot,
        detached: true,
        windowsHide: true,
        stdio: "ignore",
        env: childEnv(coordRoot),
      },
    );
    child.unref();
  } catch (err) {
    logError(coordRoot, err, { phase: "runtime-context-retry-spawn" });
  }
}

async function runRuntimeContextRetryWorker(
  coordRoot: string,
  adapter: Adapter | null,
  extra: string[],
): Promise<number> {
  const nativeSessionId = extraArg(extra, "--session-id");
  if (!adapter || !adapterBehavior(adapter).runtimeContextRetry || !nativeSessionId) return 0;
  for (const [index, delayMs] of [400, 1_000].entries()) {
    await new Promise((resolve) => setTimeout(resolve, delayMs));
    const route = resolveLiveEventLedgerRouteV3(coordRoot);
    if (route.state !== "v3") return 0;
    const result = reconcileLivePendingRuntimeContextV3({
      coordRoot,
      route,
      nativeSessionId,
      finalAttempt: index === 1,
    });
    if (result.state !== "pending" && result.state !== "busy") return 0;
  }
  return 0;
}

function reportSessionNameObservationUnavailable(
  coordRoot: string,
  instanceId: string,
  adapter: Adapter,
  eventName: string,
  reason: string,
): void {
  appendDebug(coordRoot, {
    ts: new Date().toISOString(),
    event_name: eventName,
    adapter,
    instance_id: instanceId,
    effect: "session-name-observation-unavailable",
    reason,
    action: "fail-open",
  });
  process.stderr.write(
    `Harnery: session-name observation unavailable (${reason}); allowing this ${eventName} without display enforcement. The name remains pending.\n`,
  );
}

async function enforcePendingSessionNameDisplay(
  coordRoot: string,
  instanceId: string,
  adapter: Adapter,
  payload: ParsedPayload | null,
  coordination: Heartbeat | null,
): Promise<boolean> {
  if (coordEnv("WORKFLOW_CHILD") === "1") return true;
  const name = sessionNameDisplayPending(coordination);
  if (!name) return true;

  const command = extractBashCommand(payload?.tool_name, payload?.tool_input);
  if (isSessionNameRemediationCommand(command, resolveBinName(coordRoot))) return true;

  const request = pendingTitleRequest(adapter, process.env, coordination);
  if (!request) return true;
  const decision = preToolTitleDecision(request, coordination, {
    toolName: payload?.tool_name,
    toolInput: payload?.tool_input,
    toolServer: payload?.tool_server,
  });
  if (decision.kind === "suppressed") {
    stampSessionNameSeen(coordRoot, instanceId, name);
    appendDebug(coordRoot, {
      ts: new Date().toISOString(),
      event_name: "pre-tool-use",
      adapter,
      instance_id: instanceId,
      effect: "session-title-change-suppressed",
      title_surface: request.surface.id,
      session_title_applied_for: decision.applied,
      session_name_pending: name,
    });
    return true;
  }
  // The calls that deliver the title through the surface itself (loading and
  // calling the rename tool) must pass, or the gate would block its own cure.
  if (decision.kind === "allow") return true;

  // A correctly placed name block closes the latch on every surface: it is
  // the fallback when a surface's own delivery is unavailable.
  const inspection = inspectDisplayEvidence(instanceId, adapter, payload, coordination);
  if (inspection.state === "present") {
    stampSessionNameSeen(coordRoot, instanceId, name);
    return true;
  }

  if (inspection.state === "unavailable") {
    reportSessionNameObservationUnavailable(
      coordRoot,
      instanceId,
      adapter,
      "pre-tool-use",
      inspection.reason,
    );
    return true;
  }

  // Record the refusal. Without this the gate was the one enforcement path
  // that left no trace, so a session reporting "the gate keeps denying me"
  // could not be confirmed or refuted from the hook log.
  appendDebug(coordRoot, {
    ts: new Date().toISOString(),
    event_name: "pre-tool-use",
    adapter,
    effect: "session-name-display-denied",
    session_name_pending: name,
    tool_name: payload?.tool_name,
    ...(request.surface.id === NAME_BLOCK_SURFACE_ID ? {} : { title_surface: request.surface.id }),
  });
  const { emitDeny } = await import("./adapter/output.ts");
  emitDeny(adapter, titleGateDenial(request, resolveBinName(coordRoot)));
  return false;
}

/**
 * Evidence for the pending display, over every title whose display counts.
 *
 * Cursor supplies the current narration directly; Claude Code and Codex are
 * resolved from their JSONL transcripts. Absent is the only state that denies,
 * so a title is refused only when a readable surface positively shows some
 * other opening text for every accepted title.
 */
function inspectDisplayEvidence(
  instanceId: string,
  adapter: Adapter,
  payload: ParsedPayload | null,
  coordination: Heartbeat | null,
): SessionNameDisplayInspection {
  const behavior = adapterBehavior(adapter);
  const inlineText = behavior.inlineAssistantText?.(payload);
  if (inlineText !== undefined) {
    return matchSessionNameDisplay(coordination, inlineText)
      ? { state: "present" }
      : { state: "unavailable", reason: "transcript_not_ready" };
  }

  // Some adapters omit transcript_path on every event, which left this
  // inspection permanently unavailable and the latch never stamped. The
  // behavior may discover the transcript by session id; the scan only runs
  // while a name is pending, so the latch closes after one success.
  const transcriptPath =
    payload?.transcript_path ?? behavior.discoverTranscript?.(payload?.session_id ?? instanceId);

  let verdict: SessionNameDisplayInspection = { state: "absent" };
  for (const candidate of sessionNameDisplayAcceptedNames(coordination)) {
    const inspection = inspectSessionNameDisplayImmediately(
      transcriptPath,
      candidate,
      assistantTextStartsWithSessionNameBlock,
    );
    if (inspection.state === "present") return inspection;
    if (inspection.state === "unavailable") verdict = inspection;
  }
  return verdict;
}

function generationBoundHeartbeat(
  heartbeat: Heartbeat | null,
  generationId: `gen_${string}` | undefined,
): Heartbeat | null {
  return generationId && heartbeat?.v3_generation_id === generationId ? heartbeat : null;
}

async function runPreToolUseGuard(
  coordRoot: string,
  instanceId: string,
  sessionId: string,
  data: Record<string, unknown>,
  adapter: Adapter,
  toolInput: unknown,
): Promise<boolean> {
  const toolName = (data.tool_name as string | undefined) ?? "";
  // Always claim from the full native input, including large writes.
  const rawTargets = writeToolTargets(toolName, toolInput);
  if (rawTargets.length === 0) return true;

  let targets: Array<{ path: string; finalization?: ClaimFinalizationDescriptor }>;
  if (agentsRequireGitFinalization(coordRoot)) {
    const decisions = rawTargets.map((path) => classifyWriteClaimFinalization(coordRoot, path));
    const denied = decisions.find((decision) => !decision.allow);
    if (denied && !denied.allow) {
      const { emitDeny } = await import("./adapter/output.ts");
      emitDeny(adapter, formatWriteClaimFinalizationDenial(denied, resolveBinName(coordRoot)));
      return false;
    }
    const allowed = decisions.filter(
      (decision): decision is Extract<ClaimFinalizationDecision, { allow: true }> => decision.allow,
    );
    targets = allowed.map((decision) => ({
      path: decision.path,
      finalization: decision.descriptor,
    }));
  } else {
    targets = rawTargets
      .map((path) => canonicalize(coordRoot, path))
      .filter((path): path is string => path !== null)
      .map((path) => ({ path }));
  }
  if (targets.length === 0) return true;

  const { evaluateClaim } = await import("../agents/rules/claim-conflict.ts");

  // For apply_patch (multi-file), collect siblings so the deny reason names
  // them. For single-file tools the array has one entry.
  for (const target of targets) {
    try {
      const parsed = evaluateClaim(coordRoot, {
        rule: "claim",
        instance_id: instanceId,
        session_id: sessionId,
        path: target.path,
      });
      if (parsed.allow !== false) continue;
      let reason =
        parsed.reason ?? `Path ${target.path} is currently being edited by another agent.`;
      if (targets.length > 1) {
        const siblings = targets
          .filter((candidate) => candidate !== target)
          .map((candidate) => candidate.path)
          .slice(0, 3)
          .join(", ");
        if (siblings) {
          reason += ` The patch also touched: ${siblings}: pick a different file or wait.`;
        }
      }
      const { emitDeny } = await import("./adapter/output.ts");
      emitDeny(adapter, reason);
      return false;
    } catch (err) {
      // Fail open: a broken claim read must not block every edit in the
      // project. Record it so an unreadable claim state is visible instead of
      // silently letting writes past a peer's claim.
      logError(coordRoot, err, { phase: "pretool-guard", path: target.path });
    }
  }
  return true;
}

/** Canonicalize a path to monorepo-relative form. Absolute paths under
 * coordRoot get the prefix stripped; relative paths pass through (assumed
 * already canonical). */

/**
 * Walk up the ppid chain on Linux/WSL looking for the adapter anchor PID,
 * the PID of the claude / cursor / codex binary. Finds the agent PID. Used by
 * `tool.requested` pid-map self-heal so a re-parented adapter binary (the
 * VS Code 2.1.x sibling-claude spawn case) gets its pid-map row rewritten on
 * the next tool call rather than going invisible until SessionStart fires
 * again, which it may never do.
 *
 * Returns undefined only when no anchor is found; callers fall back to
 * `process.ppid` (the bash wrapper's parent, which is usually the adapter binary
 * itself). `HARNERY_AGENT_COORD_TEST_ANCHOR_PID` overrides everything so the
 * test sandbox can pin a deterministic PID.
 */
function findAdapterAnchorPid(adapter?: Adapter): number | undefined {
  const override = coordEnv("AGENT_COORD_TEST_ANCHOR_PID");
  if (override) {
    const n = Number(override);
    if (Number.isFinite(n) && n > 0) return n;
  }
  // A adapter that states its own pid ends the search. Nothing inferred from the
  // process tree beats the adapter naming itself, and the inference is the part
  // that has been failing: comm matching wants a binary called after its
  // adapter, and one Claude Code build ships its CLI under a version-numbered
  // filename, so the walk found nothing and the caller fell back to the hook's
  // own shell. That row was dead within seconds, leaving every session in this
  // environment unattributed.
  const fromEnv = adapterPidFromEnv();
  if (fromEnv) return fromEnv;
  // Build the ppid chain (nearest → root, up to 20 hops), then hand it to the
  // pure selector. Linux/WSL reads /proc; macOS/BSD (no /proc) falls back to
  // `ps -o ppid=,comm=` parsed by the unit-tested `parsePsChainLine`. Splitting
  // the walk (untestable off a live box) from the matching keeps the selector
  // logic verifiable.
  //
  // Only the /proc branch carries an executable path for the selector's
  // path-based pass. Asking `ps` for one means either a second spawn per hop or
  // splitting `comm` from `args` on a line where comm may itself contain spaces,
  // and the adapter that needs the path pass states its pid in the env anyway.
  if (process.platform === "win32") {
    const winChain = windowsProcessChain(process.pid, 20);
    return winChain ? selectAnchorPid(winChain, adapter) : undefined;
  }
  const chain: Array<{ pid: number; comm: string; exe?: string }> = [];
  let pid = process.pid;
  for (let hops = 0; hops < 20; hops++) {
    let hop: { comm: string; ppid: number; exe?: string } | null = null;
    try {
      const comm = readFileSync(`/proc/${pid}/comm`, "utf8").trim();
      const status = readFileSync(`/proc/${pid}/status`, "utf8");
      const m = status.match(/^PPid:\s+(\d+)/m);
      // argv[0], for the path-based second pass. cmdline is NUL-separated.
      let exe: string | undefined;
      try {
        exe = readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0")[0] || undefined;
      } catch {
        /* exe is optional */
      }
      hop = { comm, ppid: m ? Number(m[1]) : 0, exe };
    } catch {
      // no /proc (macOS/BSD) — fall through to ps
    }
    if (!hop) {
      const out = spawnSync("ps", ["-o", "ppid=,comm=", "-p", String(pid)], {
        windowsHide: true,
        encoding: "utf8",
      });
      if (out.status === 0) hop = parsePsChainLine(out.stdout);
    }
    if (!hop) break;
    chain.push({ pid, comm: hop.comm, exe: hop.exe });
    if (!Number.isFinite(hop.ppid) || hop.ppid === 0 || hop.ppid === 1) break;
    pid = hop.ppid;
  }
  return selectAnchorPid(chain, adapter);
}

/**
 * Pid-map self-heal for `tool.requested`.
 *
 * The pid argument prefers the payload's `pid` (CC populates it on
 * SessionStart and may also send it on PreToolUse), then
 * `findAdapterAnchorPid`, then `process.ppid`. Writes go through the same
 * idempotent `writePidmapViaAgentCoord` helper that SessionStart uses: no
 * disk I/O on no-op heals (when the row already points at us).
 *
 * Follow-up: emit `PIDMAP_HEAL` telemetry on actual writes to keep
 * `harn agents heal-events` pidmap counts meaningful. The inline helper does
 * not yet.
 */
function refreshPidmap(
  coordRoot: string,
  instanceId: string,
  adapter: Adapter,
  payloadPid?: number,
): void {
  const pid = payloadPid ?? findAdapterAnchorPid(adapter) ?? process.ppid;
  if (!Number.isFinite(pid) || pid <= 0) return;
  writePidmapViaAgentCoord(coordRoot, pid, instanceId, adapterPlatform(adapter));
}

function releaseClaimOnFailure(
  coordRoot: string,
  instanceId: string,
  data: Record<string, unknown>,
  toolInput: unknown,
): void {
  const toolName = (data.tool_name as string | undefined) ?? "";
  if (toolName !== "Edit" && toolName !== "Write" && toolName !== "NotebookEdit") return;
  const filePath = writeToolFilePath(toolInput);
  if (!filePath) return;

  // The same identity the claim was stored under, so a Windows `C:\...` target
  // matches its repo-relative claim.
  const canonical = canonicalClaimPath(coordRoot, filePath);

  // In V3 the release is an authority event, not a heartbeat mutation. Avoid
  // creating a disposable cache for a failure that never acquired a claim,
  // but release the exact path when the validated projection says it is held.
  const row = readLiveCoordinationRow(coordRoot, instanceId);
  if (!row?.files_touched?.includes(canonical)) return;

  const before = readHeartbeat(coordRoot, instanceId);
  try {
    recordLiveClaimChangeV3({
      coordRoot,
      owner: instanceId,
      nativeSessionId: before?.session_id ?? instanceId,
      adapter: sharedAdapterFromPlatform(before?.platform, { context: "hook-claim-release" }),
      operation: "released",
      path: canonical,
      access: "write",
    });
  } catch {
    /* best-effort release must not break adapter flow */
  }
}

function cleanupSessionEnd(coordRoot: string, instanceId: string): void {
  removeFinalizationPathIndex(coordRoot, instanceId);
  // Sweep pid-map entries pointing to this instance
  const pidmapDir = join(coordRoot, ".harnery", "pid-map");
  if (existsSync(pidmapDir)) {
    try {
      const fs = require("node:fs") as typeof import("node:fs");
      for (const f of fs.readdirSync(pidmapDir)) {
        const rowPath = join(pidmapDir, f);
        try {
          const row = fs.readFileSync(rowPath, "utf8").trim();
          const ownerCol = row.split("\t")[0]?.trim() ?? "";
          if (ownerCol === instanceId) {
            fs.unlinkSync(rowPath);
          }
        } catch {
          /* swallow */
        }
      }
    } catch {
      /* swallow */
    }
  }
}

async function emitUserPromptSubmitSystemMessage(
  coordRoot: string,
  instanceId: string,
  sessionId: string,
  adapter: Adapter,
  workspaceCwd?: string,
  recoveryBriefing = "",
  hostPromptContext = "",
  autoUpdateCue = "",
): Promise<boolean> {
  // Workflow children get no prompt-time coordination context, matching
  // SessionStart. The turn ritual is not enforced for them, the naming nudge
  // would register them as named peers, and rendering drains peer mail.
  if (coordEnv("WORKFLOW_CHILD") === "1") return false;
  const behavior = adapterBehavior(adapter);
  const { renderPromptContext } = await import("../agents/render/prompt-context.ts");
  let peerMessageIds: readonly string[] = [];
  let additionalContext = renderPromptContext({
    coordRoot,
    instanceId,
    sessionId,
    sessionNameNudge: true,
    ...behavior.promptContextNudges,
    onInboxPrepared: (ids) => {
      peerMessageIds = ids;
    },
  }).trim();
  const fileLinkContext = behavior.fileLinkContext?.(coordRoot, workspaceCwd) ?? "";
  if (fileLinkContext) {
    additionalContext = [additionalContext, fileLinkContext].filter(Boolean).join("\n\n");
  }
  if (recoveryBriefing) {
    additionalContext = [additionalContext, recoveryBriefing].filter(Boolean).join("\n\n");
  }
  if (hostPromptContext) {
    additionalContext = [additionalContext, hostPromptContext].filter(Boolean).join("\n\n");
  }
  if (autoUpdateCue) {
    additionalContext = [additionalContext, autoUpdateCue].filter(Boolean).join("\n\n");
  }
  const routeNote = await routeNoteFor(coordRoot, adapter, instanceId, "UserPromptSubmit");
  if (routeNote) {
    additionalContext = [additionalContext, routeNote].filter(Boolean).join("\n\n");
  }
  if (!additionalContext) return false;

  const { emitContext } = await import("./adapter/output.ts");
  const emitted = emitContext(adapter, "UserPromptSubmit", additionalContext);
  if (emitted) {
    const { acknowledgeEmittedPeerInbox } = await import("../inbox/peer-messages.ts");
    await acknowledgeEmittedPeerInbox(coordRoot, instanceId, peerMessageIds);
  }
  return emitted;
}

async function emitSubagentStartContext(
  coordRoot: string,
  instanceId: string,
  sessionId: string,
  data: Record<string, unknown>,
  adapter: Adapter,
): Promise<void> {
  // Look up the subagent's assigned name (just-written by the in-process name
  // in session.started data) + the parent's short id for the "you are a subagent
  // of X" framing.
  const subagentName = (data.name as string | undefined) ?? "";
  if (!subagentName) return;
  const platformLabel = adapterPlatform(adapter);
  const parentShort =
    sessionId && sessionId !== instanceId ? `agent-${sessionId.slice(0, 8)}` : "the parent session";
  const message = `You are agent-${subagentName} (${platformLabel} subagent). You're a subagent of ${parentShort}.`;

  // Render peer table inline since the subagent might want to know who else
  // is around. Reuse prompt-context (which dedups against the per-owner hash);
  // first call will always emit.
  let combined = message;
  let peerMessageIds: readonly string[] = [];
  const { renderPromptContext } = await import("../agents/render/prompt-context.ts");
  const context = renderPromptContext({
    coordRoot,
    instanceId,
    sessionId,
    onInboxPrepared: (ids) => {
      peerMessageIds = ids;
    },
  }).trim();
  if (context) combined = `${message}\n\n${context}`;

  // Use SubagentStart event-name in CC's hookSpecificOutput shape; cursor's
  // flat `additional_context` works the same way.
  const { emitContext } = await import("./adapter/output.ts");
  if (emitContext(adapter, "SubagentStart", combined)) {
    const { acknowledgeEmittedPeerInbox } = await import("../inbox/peer-messages.ts");
    await acknowledgeEmittedPeerInbox(coordRoot, instanceId, peerMessageIds);
  }
}

function adapterPlatform(adapter: Adapter): string {
  return adapter;
}

async function emitSessionStartSystemMessage(
  coordRoot: string,
  instanceId: string,
  sessionId: string,
  emittedData: Record<string, unknown>,
  adapter: Adapter,
  recoveryBriefing = "",
  backupCue = "",
): Promise<boolean> {
  const behavior = adapterBehavior(adapter);
  const workflowChild = coordEnv("WORKFLOW_CHILD") === "1";
  let additionalContext = "";
  let peerMessageIds: readonly string[] = [];
  // Opportunistic reconciliation makes normal session starts a failsafe for
  // archive, idle, cascade, and host lifecycle observations. It also runs the
  // stale cache sweep through the shared ADR 0077 composition.
  const { reconcileCoordinationV3 } = await import("../agents/reconcile-coordination-v3.ts");
  reconcileCoordinationV3(coordRoot);

  // Workflow children retain lifecycle/event capture but do not receive
  // operator-facing peer or init-remediation context. Injecting
  // that context can make a bounded child follow housekeeping instructions
  // instead of its assigned prompt.
  if (!workflowChild) {
    const agentName = (emittedData.name as string | undefined) ?? "";
    const { renderSessionContext } = await import("../agents/render/session-context.ts");
    additionalContext = renderSessionContext({
      coordRoot,
      instanceId,
      sessionId,
      agentName: agentName || undefined,
      platformLabel: behavior.sessionStartPlatformLabel,
      onInboxPrepared: (ids) => {
        peerMessageIds = ids;
      },
    }).trim();
  }

  // Effect (journal-maintaining adapters): merge the journal recovery cue into
  // the session-start context. Was a standalone additionalContext emission
  // from the previous journal-on-start adapter; now that agent-hook is the
  // single SessionStart entry, it folds in here.
  if (behavior.journalMaintenance && !workflowChild) {
    const cue = journalRecoveryCue(coordRoot);
    if (cue) additionalContext = [additionalContext, cue].filter(Boolean).join("\n\n");
  }
  if (recoveryBriefing && !workflowChild) {
    additionalContext = [additionalContext, recoveryBriefing].filter(Boolean).join("\n\n");
  }
  if (backupCue && !workflowChild) {
    additionalContext = [additionalContext, backupCue].filter(Boolean).join("\n\n");
  }
  healHelperPlugin(coordRoot, adapter);
  if (!workflowChild) {
    const helperNote = sessionHelperLimitNote(coordRoot, adapter);
    if (helperNote)
      additionalContext = [additionalContext, helperNote].filter(Boolean).join("\n\n");
    const routeNote = await routeNoteFor(coordRoot, adapter, instanceId, "SessionStart");
    if (routeNote) additionalContext = [additionalContext, routeNote].filter(Boolean).join("\n\n");
  }
  if (!workflowChild && behavior.bridgeFor(emittedData.cwd)) {
    const fileLinkContext = behavior.fileLinkContext?.(coordRoot, emittedData.cwd) ?? "";
    if (fileLinkContext) {
      additionalContext = [additionalContext, fileLinkContext].filter(Boolean).join("\n\n");
    }
    const warning = behavior.bridgeWarning?.(coordRoot, emittedData.cwd);
    if (warning) {
      additionalContext = [additionalContext, warning].filter(Boolean).join("\n\n");
    }
  }
  const { emitContext } = await import("./adapter/output.ts");
  const emitted = emitContext(adapter, "SessionStart", additionalContext);
  if (emitted) {
    const { acknowledgeEmittedPeerInbox } = await import("../inbox/peer-messages.ts");
    await acknowledgeEmittedPeerInbox(coordRoot, instanceId, peerMessageIds);
  }
  return emitted;
}

/**
 * Keep the helper-limit plugin installed for this Claude Code config while a
 * limit is in effect, so every config directory heals on its first session.
 * Adds nothing to the agent's context; any failure is logged and ignored.
 */
function healHelperPlugin(coordRoot: string, adapter: Adapter): void {
  if (adapter !== "claude-code") return;
  try {
    if (helperLimitSkipped()) return;
    if (!resolveHelperLimit(adapter, { coordRoot }).limit) return;
    // The version check is the status reader's job; skip spawning Claude Code here.
    ensureHelperPlugin({ claudeVersion: () => null });
  } catch (err) {
    logError(coordRoot, err, { phase: "helper-plugin-heal" });
  }
}

/** The helper-limit line for the session-start context; "" when none is due or on error. */
function sessionHelperLimitNote(coordRoot: string, adapter: Adapter): string {
  if (adapter !== "claude-code") return "";
  try {
    return buildHelperLimitNote({
      adapter,
      limit: resolveHelperLimit(adapter, { coordRoot }).limit,
      skipped: helperLimitSkipped(),
      bin: resolveBinName(coordRoot),
    });
  } catch (err) {
    logError(coordRoot, err, { phase: "helper-limit-note" });
    return "";
  }
}

function completeRecoveryInjection(
  coordRoot: string,
  instanceId: string,
  sessionId: string,
  recovery: PreparedContextRecovery,
): void {
  completeContextRecovery(coordRoot, {
    sessionId,
    instanceId,
    checkpoint: recovery.checkpoint,
  });
}

// Antigravity parses every hook's stdout as JSON (`{}` on PostToolUse /
// SessionStart / PreInvocation no-ops; `{"decision":"allow"}` on PreToolUse /
// Stop when neither denying nor continuing). Track whether any handler wrote
// to stdout so the top-level exit path always completes the JSON contract.
let antigravityStdoutWritten = false;
const antigravityStartupArgv = process.argv.slice(2);
const antigravityStartupEvent = parseArgv(antigravityStartupArgv).eventName;
const antigravityStartupAdapter = detectAdapter(antigravityStartupArgv);
const rawStdoutWrite = process.stdout.write.bind(process.stdout);
if (antigravityStartupAdapter === "antigravity") {
  process.stdout.write = ((...args: Parameters<typeof process.stdout.write>) => {
    const chunk = args[0];
    if (
      (typeof chunk === "string" && chunk.length > 0) ||
      (chunk instanceof Uint8Array && chunk.byteLength > 0)
    ) {
      antigravityStdoutWritten = true;
    }
    return rawStdoutWrite(...args);
  }) as typeof process.stdout.write;
}

function flushAntigravityFallbackStdout(): void {
  if (antigravityStartupAdapter !== "antigravity" || antigravityStdoutWritten) return;
  if (!antigravityStartupEvent) return;
  const fallback =
    antigravityStartupEvent === "pre-tool-use" || antigravityStartupEvent === "stop"
      ? '{"decision":"allow"}\n'
      : antigravityStartupEvent === "session-start" ||
          antigravityStartupEvent === "user-prompt-submit" ||
          antigravityStartupEvent === "post-tool-use"
        ? "{}\n"
        : "";
  if (fallback) {
    antigravityStdoutWritten = true;
    rawStdoutWrite(fallback);
  }
}

main()
  .then(async (code) => {
    flushAntigravityFallbackStdout();
    clearHookRunMarker(hookRunMarkerPath);
    writeHookHealthCompletion(hookHealthState, {
      finished_at_ms: performance.now(),
      finished_rss_bytes: process.memoryUsage().rss,
      pid: process.pid,
    });
    await closeProcessLoggers();
    process.exit(code);
  })
  .catch(async (err) => {
    flushAntigravityFallbackStdout();
    logError(resolveCoordRoot(process.cwd()), err, {
      argv: process.argv.slice(2),
      pid: process.pid,
      phase: "top-level",
    });
    clearHookRunMarker(hookRunMarkerPath);
    writeHookHealthCompletion(hookHealthState, {
      finished_at_ms: performance.now(),
      finished_rss_bytes: process.memoryUsage().rss,
      pid: process.pid,
      faulted: true,
    });
    await closeProcessLoggers();
    process.exit(0);
  });
