/**
 * Settle which surface owns a pending OpenCode title, at the start of a turn.
 *
 * Resolution at mint time is final for every other adapter. An OpenCode
 * session is the exception (ADR 0312), because its thread comes from T3 Code's
 * store rather than its environment. A session may hold the name block only
 * because it was named before that lookup existed, or hold nothing because the
 * store could not be read when it was named. Either may move to the T3 Code
 * surface once, and only while T3 still shows the thread's placeholder title.
 *
 * Call this from prompt-time rendering only. A tool hook must never do it: the
 * title request would then change in the middle of a turn.
 */

import type { Adapter } from "../../adapter.ts";
import {
  lookupT3ThreadForOpenCodeSession,
  lookupT3ThreadTitle,
  type T3StoreUnavailable,
  type T3ThreadTitleLookup,
} from "../../hooks/effects/t3-store.ts";
import { processLogger } from "../../storage/logger.ts";
import {
  type SessionNameDisplayState,
  sessionNameDisplayPending,
} from "../session-name-display.ts";
import type { Heartbeat } from "../state/heartbeat-reader.ts";
import {
  stampSessionTitleApplied,
  stampSessionTitleFallback,
  stampSessionTitleSurface,
  stampSuggestedSessionName,
} from "../state/heartbeat-writer.ts";
import { sessionTitleFields } from "../state/session-title-memory.ts";
import { DONE_TITLE_PREFIX, withAgentName } from "./policy.ts";
import { nativeSessionIdOf, type OpenCodeThreadLookup, type SessionIdRow } from "./registry.ts";
import { t3CodeSurface } from "./surfaces/t3-code.ts";
import { NAME_BLOCK_SURFACE_ID, type SessionTitleState, T3_CODE_SURFACE_ID } from "./types.ts";

export interface UpgradableTitleRow
  extends SessionTitleState,
    SessionNameDisplayState,
    SessionIdRow {
  instance_id: string;
  name?: string;
  kind?: string;
  workflow_run_id?: string;
}

export interface TitleUpgradeLookups {
  openCodeThread?: OpenCodeThreadLookup;
  threadTitle?: (threadId: string) => T3ThreadTitleLookup;
}

/**
 * Record that a client thread already carries `keptTitle`, so this session
 * keeps its wording (ADR 0269). Returns the title now owed when only the agent
 * name has to change, or null when the thread's title stays as it is.
 */
export function adoptThreadTitle(
  coordRoot: string,
  instanceId: string,
  agentName: string | undefined,
  keptTitle: string,
  surfaceId: string,
): string | null {
  stampSessionTitleApplied(coordRoot, instanceId, keptTitle, surfaceId);
  const renamed = agentName ? withAgentName(keptTitle, agentName) : null;
  if (renamed) stampSuggestedSessionName(coordRoot, instanceId, renamed);
  return renamed;
}

/** Record a failed store read, which the lookups themselves only return. */
export function logUnreadableT3Store(
  coordRoot: string,
  instanceId: string,
  phase: string,
  read: Pick<T3StoreUnavailable, "reason" | "detail">,
): void {
  if (read.reason !== "query-failed") return;
  try {
    processLogger(coordRoot, "agent-hook").warn("session_title.t3_store_unreadable", {
      instance_id: instanceId,
      phase,
      detail: read.detail ?? "",
    });
  } catch {
    // Diagnostics never block a prompt.
  }
}

/**
 * The row to render this prompt's title request from: the same row, or one
 * that carries what was just stored. Every final answer is stored, so the
 * store is asked again only after a failed read.
 */
export function upgradeTitleSurfaceAtPrompt<T extends UpgradableTitleRow>(
  coordRoot: string,
  adapter: Adapter | null,
  row: T,
  lookups: TitleUpgradeLookups = {},
): T {
  const owed = sessionNameDisplayPending(row);
  const stored = row.session_title_surface;
  if (
    adapter !== "opencode" ||
    !owed ||
    // A done request only prefixes the thread's current title, so on a
    // placeholder it would leave the thread without an agent name.
    owed.startsWith(DONE_TITLE_PREFIX) ||
    (stored !== undefined && stored !== NAME_BLOCK_SURFACE_ID) ||
    row.session_title_applied_for ||
    row.session_title_fallback_for ||
    row.kind === "subagent" ||
    row.kind === "transient" ||
    row.workflow_run_id
  ) {
    return row;
  }
  const nativeSession = nativeSessionIdOf(row);
  if (!nativeSession) return row;

  const id = row.instance_id;
  const withStored = (heartbeat: Heartbeat | null): T =>
    heartbeat ? { ...row, ...sessionTitleFields(heartbeat) } : row;
  const keepNameBlock = () => withStored(stampSessionTitleFallback(coordRoot, id, owed));

  const thread = (lookups.openCodeThread ?? lookupT3ThreadForOpenCodeSession)(nativeSession);
  if (thread.state === "unavailable") {
    logUnreadableT3Store(coordRoot, id, "prompt-thread", thread);
    return row;
  }
  if (thread.state !== "found") return keepNameBlock();
  const { threadId } = thread;
  // Delegated and subagent threads keep the title T3 gave them.
  if (!t3CodeSurface.detect({ adapter, env: {}, clientThreadId: threadId })) return keepNameBlock();

  const title = (lookups.threadTitle ?? lookupT3ThreadTitle)(threadId);
  if (title.state === "unavailable") {
    logUnreadableT3Store(coordRoot, id, "prompt-title", title);
    return row;
  }
  if (title.state === "placeholder") {
    return withStored(stampSessionTitleSurface(coordRoot, id, T3_CODE_SURFACE_ID, threadId));
  }
  // Somebody named the thread. A session that chose the name block leaves it
  // alone. One that never got to choose does what it would have done when it
  // was named.
  if (title.state === "renamed" && stored === undefined) {
    if (!stampSessionTitleSurface(coordRoot, id, T3_CODE_SURFACE_ID, threadId)) return row;
    const kept = title.title;
    const renamed = adoptThreadTitle(coordRoot, id, row.name, kept, T3_CODE_SURFACE_ID);
    return {
      ...row,
      session_title_surface: T3_CODE_SURFACE_ID,
      session_title_client_thread: threadId,
      session_title_applied_for: kept,
      suggested_session_name: renamed ?? owed,
      session_name_seen_for: owed,
    };
  }
  return keepNameBlock();
}
