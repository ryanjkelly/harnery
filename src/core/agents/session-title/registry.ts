import type { Adapter } from "../../adapter.ts";
import { t3ThreadIdForOpenCodeSession } from "../../hooks/effects/t3-store.ts";
import { nameBlockSurface } from "./surfaces/name-block.ts";
import { t3CodeSurface } from "./surfaces/t3-code.ts";
import type { SessionTitleState, SessionTitleSurface, TitleSurfaceContext } from "./types.ts";

/**
 * Registered title surfaces in priority order: the first whose `detect`
 * passes owns the session's title. The last entry must always match, so the
 * name block stays last and every session resolves to some surface.
 */
export const TITLE_SURFACES: readonly SessionTitleSurface[] = [t3CodeSurface, nameBlockSurface];

export function titleSurfaceById(id: string | undefined): SessionTitleSurface | undefined {
  if (!id) return undefined;
  return TITLE_SURFACES.find((surface) => surface.id === id);
}

/**
 * The surface that owns this session's title. A surface stored on the row
 * wins: it was resolved at mint time in the agent's shell, while a hook
 * process may lack the client's environment.
 */
export function resolveTitleSurface(
  ctx: TitleSurfaceContext,
  row?: SessionTitleState | null,
): SessionTitleSurface {
  const stored = titleSurfaceById(row?.session_title_surface);
  if (stored) return stored;
  return TITLE_SURFACES.find((surface) => surface.detect(ctx)) ?? nameBlockSurface;
}

export function titleSurfaceContext(
  adapter: Adapter | null,
  env: Readonly<Record<string, string | undefined>>,
  row?: (SessionTitleState & { session_id?: string; native_session_id?: string }) | null,
  openCodeThread: (sessionId: string) => string | undefined = t3ThreadIdForOpenCodeSession,
): TitleSurfaceContext {
  const ctx: TitleSurfaceContext = { adapter, env };
  let thread = row?.session_title_client_thread;
  // OpenCode's shared server cannot carry a per-thread variable, so the thread
  // comes from T3's own record. Once a surface is stored the answer is final.
  // A live coordination row's `session_id` is a hashed ledger id, so the native
  // id is preferred whenever the row has one.
  const nativeSession = row?.native_session_id ?? row?.session_id;
  if (!thread && adapter === "opencode" && nativeSession && !row?.session_title_surface) {
    thread = openCodeThread(nativeSession);
  }
  if (thread) ctx.clientThreadId = thread;
  const applied = row?.session_title_applied_for;
  if (applied) ctx.appliedTitle = applied;
  return ctx;
}

/**
 * The surface to ask for `owedTitle`. When the session's own surface already
 * failed to deliver that exact title, the name block is owed instead.
 */
export function titleSurfaceForRequest(
  ctx: TitleSurfaceContext,
  row: (SessionTitleState & { suggested_session_name?: string }) | null | undefined,
  owedTitle: string,
): SessionTitleSurface {
  if (row?.session_title_fallback_for === owedTitle) return nameBlockSurface;
  return resolveTitleSurface(ctx, row);
}
