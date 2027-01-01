import type { Adapter } from "../../adapter.ts";
import {
  lookupT3ThreadForOpenCodeSession,
  type T3OpenCodeThreadLookup,
} from "../../hooks/effects/t3-store.ts";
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

/** The ids a coordination row may carry for its session. */
export interface SessionIdRow {
  native_session_id?: string;
  session_id?: string;
  instance_id?: string;
}

/** Ids Harnery's ledger mints, which no client has ever seen. */
const LEDGER_ID = /^(?:sess|inst|gen)_/;

/**
 * The client's own id for the row's session, or undefined. A live row built
 * after the stale sweep deleted the session's cache has no
 * `native_session_id`, and its `session_id` is a hashed ledger id. Its
 * `instance_id` still is the native one for a top-level session.
 */
export function nativeSessionIdOf(row: SessionIdRow | null | undefined): string | undefined {
  return [row?.native_session_id, row?.session_id, row?.instance_id].find(
    (id) => typeof id === "string" && id.length > 0 && !LEDGER_ID.test(id),
  );
}

export type OpenCodeThreadLookup = (sessionId: string) => T3OpenCodeThreadLookup;

export interface TitleSurfaceContextOptions {
  /**
   * The caller is naming the session now and will store the surface it gets.
   * Anyone else who meets a named session without a stored surface must not
   * look for its thread: the answer could hand the title to another surface in
   * the middle of a turn. `upgradeTitleSurfaceAtPrompt` settles those.
   */
  naming?: boolean;
  openCodeThread?: OpenCodeThreadLookup;
}

export function titleSurfaceContext(
  adapter: Adapter | null,
  env: Readonly<Record<string, string | undefined>>,
  row?: (SessionTitleState & SessionIdRow & { suggested_session_name?: string }) | null,
  options: TitleSurfaceContextOptions = {},
): TitleSurfaceContext {
  const ctx: TitleSurfaceContext = { adapter, env };
  if (row?.session_title_client_thread) {
    ctx.clientThreadId = row.session_title_client_thread;
  } else if (
    // OpenCode's shared server cannot carry a per-thread variable, so the
    // thread comes from T3's own record.
    adapter === "opencode" &&
    !row?.session_title_surface &&
    (options.naming || !row?.suggested_session_name)
  ) {
    const nativeSession = nativeSessionIdOf(row);
    const found = nativeSession
      ? (options.openCodeThread ?? lookupT3ThreadForOpenCodeSession)(nativeSession)
      : undefined;
    if (found?.state === "found") ctx.clientThreadId = found.threadId;
    if (found?.state === "unavailable" && found.reason === "query-failed") {
      ctx.clientThreadUnreadable = found.detail ?? found.reason;
    }
  }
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

/** The `note` a command prints beside `title` when this surface is to deliver it. */
export function titleNoteFor(
  surface: SessionTitleSurface,
  title: string,
  ctx: TitleSurfaceContext,
): string {
  return surface.noteFor?.(title, ctx) ?? surface.note;
}
