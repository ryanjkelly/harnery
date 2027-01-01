import { describe, expect, test } from "bun:test";
import type { Adapter } from "../../adapter.ts";
import type { T3OpenCodeThreadLookup } from "../../hooks/effects/t3-store.ts";
import {
  nativeSessionIdOf,
  resolveTitleSurface,
  TITLE_SURFACES,
  titleSurfaceById,
  titleSurfaceContext,
  titleSurfaceForRequest,
} from "./registry.ts";
import { nameBlockSurface } from "./surfaces/name-block.ts";
import { t3CodeSurface } from "./surfaces/t3-code.ts";
import { NAME_BLOCK_SURFACE_ID, T3_CODE_SURFACE_ID } from "./types.ts";

const ADAPTERS: (Adapter | null)[] = ["claude-code", "codex", "cursor", "opencode", null];
const T3_ENV = { T3CODE_THREAD_ID: "946f87f7-79bf-437b-8651-cc7fb936ab41" };

describe("registry", () => {
  test("keeps the name block last", () => {
    expect(TITLE_SURFACES.at(-1)).toBe(nameBlockSurface);
  });
  test("looks surfaces up by id", () => {
    expect(titleSurfaceById(T3_CODE_SURFACE_ID)).toBe(t3CodeSurface);
    expect(titleSurfaceById(NAME_BLOCK_SURFACE_ID)).toBe(nameBlockSurface);
    expect(titleSurfaceById("nope")).toBeUndefined();
    expect(titleSurfaceById(undefined)).toBeUndefined();
  });
  test("falls back to the name block for every adapter without T3", () => {
    for (const adapter of ADAPTERS) {
      expect(resolveTitleSurface(titleSurfaceContext(adapter, {}))).toBe(nameBlockSurface);
    }
  });
  test("resolves T3 for Claude Code and Codex only", () => {
    expect(resolveTitleSurface(titleSurfaceContext("claude-code", T3_ENV))).toBe(t3CodeSurface);
    expect(resolveTitleSurface(titleSurfaceContext("codex", T3_ENV))).toBe(t3CodeSurface);
    expect(resolveTitleSurface(titleSurfaceContext("cursor", T3_ENV))).toBe(nameBlockSurface);
    expect(resolveTitleSurface(titleSurfaceContext("opencode", T3_ENV))).toBe(nameBlockSurface);
  });
  test("finds the T3 thread of an OpenCode session by its native id", () => {
    const threads: Record<string, string> = {
      ses_1: "thread-1",
      ses_child: "thread:delegated-task:abc",
    };
    const asked: string[] = [];
    const openCodeThread = (sessionId: string): T3OpenCodeThreadLookup => {
      asked.push(sessionId);
      const threadId = threads[sessionId];
      return threadId ? { state: "found", threadId } : { state: "not-found" };
    };
    const surfaceFor = (row: Parameters<typeof titleSurfaceContext>[2]) =>
      resolveTitleSurface(titleSurfaceContext("opencode", T3_ENV, row, { openCodeThread }), row);

    expect(surfaceFor({ session_id: "ses_1" })).toBe(t3CodeSurface);
    // A live coordination row carries a hashed ledger id beside the native one.
    expect(surfaceFor({ session_id: "sess_hash", native_session_id: "ses_1" })).toBe(t3CodeSurface);
    expect(surfaceFor({ session_id: "ses_child" })).toBe(nameBlockSurface);
    expect(surfaceFor({ session_id: "ses_standalone" })).toBe(nameBlockSurface);
    // After a stale sweep the row has no native id of its own, only the
    // instance id, and the hashed id must never reach T3.
    expect(surfaceFor({ session_id: "sess_hash", instance_id: "ses_1" })).toBe(t3CodeSurface);
    expect(surfaceFor({ session_id: "sess_hash", instance_id: "inst_hash" })).toBe(
      nameBlockSurface,
    );
    expect(asked).toEqual(["ses_1", "ses_1", "ses_child", "ses_standalone", "ses_1"]);
  });
  test("prefers the native session id and ignores every ledger id", () => {
    expect(nativeSessionIdOf({ native_session_id: "ses_n", session_id: "ses_s" })).toBe("ses_n");
    expect(nativeSessionIdOf({ native_session_id: "sess_x", session_id: "ses_s" })).toBe("ses_s");
    expect(nativeSessionIdOf({ session_id: "sess_x", instance_id: "ses_i" })).toBe("ses_i");
    expect(nativeSessionIdOf({ session_id: "sess_x", instance_id: "inst_x" })).toBeUndefined();
    expect(nativeSessionIdOf(null)).toBeUndefined();
  });
  test("a named session without a surface is looked up only by the caller naming it", () => {
    const row: NonNullable<Parameters<typeof titleSurfaceContext>[2]> = {
      session_id: "ses_1",
      suggested_session_name: "Agent A - x",
    };
    const found = (): T3OpenCodeThreadLookup => ({ state: "found", threadId: "thread-1" });
    const surface = (naming: boolean) =>
      resolveTitleSurface(
        titleSurfaceContext("opencode", {}, row, { naming, openCodeThread: found }),
        row,
      );
    expect(surface(true)).toBe(t3CodeSurface);
    expect(surface(false)).toBe(nameBlockSurface);
  });
  test("marks only a failed store read as worth another try", () => {
    const unreadable = (lookup: T3OpenCodeThreadLookup) =>
      titleSurfaceContext("opencode", {}, { session_id: "ses_1" }, { openCodeThread: () => lookup })
        .clientThreadUnreadable;
    expect(unreadable({ state: "unavailable", reason: "query-failed" })).toBe("query-failed");
    expect(unreadable({ state: "unavailable", reason: "query-failed", detail: "locked" })).toBe(
      "locked",
    );
    expect(unreadable({ state: "unavailable", reason: "missing-store" })).toBeUndefined();
    expect(unreadable({ state: "not-found" })).toBeUndefined();
    expect(unreadable({ state: "ambiguous" })).toBeUndefined();
  });
  test("looks up no thread for other adapters or once a surface is stored", () => {
    const lookup = () => {
      throw new Error("unexpected lookup");
    };
    const options = { naming: true, openCodeThread: lookup };
    titleSurfaceContext("codex", T3_ENV, { session_id: "ses_1" }, options);
    titleSurfaceContext("opencode", {}, null, options);
    const stored = { session_id: "ses_1", session_title_surface: T3_CODE_SURFACE_ID };
    titleSurfaceContext("opencode", {}, stored, options);
    const ctx = titleSurfaceContext(
      "opencode",
      {},
      { ...stored, session_title_client_thread: "thread-1" },
      options,
    );
    expect(ctx.clientThreadId).toBe("thread-1");
  });
  test("excludes delegated child threads", () => {
    const env = { T3CODE_THREAD_ID: "thread:delegated-task:abc" };
    expect(resolveTitleSurface(titleSurfaceContext("codex", env))).toBe(nameBlockSurface);
  });
  test("a stored row surface wins over the environment", () => {
    expect(
      resolveTitleSurface(titleSurfaceContext("codex", T3_ENV), {
        session_title_surface: NAME_BLOCK_SURFACE_ID,
      }),
    ).toBe(nameBlockSurface);
    const row = { session_title_surface: T3_CODE_SURFACE_ID, session_title_client_thread: "t-1" };
    const ctx = titleSurfaceContext("codex", {}, row);
    expect(ctx.clientThreadId).toBe("t-1");
    expect(ctx.appliedTitle).toBeUndefined();
    expect(resolveTitleSurface(ctx, row)).toBe(t3CodeSurface);
    expect(
      titleSurfaceContext("codex", {}, { ...row, session_title_applied_for: "Agent A - x" })
        .appliedTitle,
    ).toBe("Agent A - x");
  });
  test("an unknown stored surface falls through to detection", () => {
    expect(
      resolveTitleSurface(titleSurfaceContext("claude-code", T3_ENV), {
        session_title_surface: "gone",
      }),
    ).toBe(t3CodeSurface);
  });
  test("titleSurfaceForRequest returns the name block after a failed delivery of that title", () => {
    const ctx = titleSurfaceContext("claude-code", T3_ENV);
    const row = { session_title_surface: T3_CODE_SURFACE_ID, session_title_fallback_for: "A" };
    expect(titleSurfaceForRequest(ctx, row, "A")).toBe(nameBlockSurface);
    expect(titleSurfaceForRequest(ctx, row, "[DONE] A")).toBe(t3CodeSurface);
    expect(titleSurfaceForRequest(ctx, null, "A")).toBe(t3CodeSurface);
  });
});
