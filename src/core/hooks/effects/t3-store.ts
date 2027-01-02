/**
 * Read-only access to T3 Code's local SQLite store
 * (`~/.t3/userdata/statev2.sqlite`). Uses `bun:sqlite` under Bun and
 * `node:sqlite` under Node (22.5+), loaded lazily so a runtime without either
 * reports no engine instead of failing. Every handle is opened read-only with
 * `query_only`, used for one indexed query and closed. T3 keeps the store in
 * WAL mode, where such a reader takes no lock its writer waits for; the short
 * busy timeout only bounds how long Harnery itself waits.
 *
 * The `lookup*` functions say why they have no answer, because "T3 has no such
 * row" is final while "the store could not be read" is worth another try. The
 * older functions below them collapse both to undefined.
 */

import { existsSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { t3CodeStorePath } from "../../schedule/readers/t3-code.ts";

const require = createRequire(import.meta.url);

/** One open read-only handle. `get` returns the first row or undefined. */
export interface T3StoreHandle {
  get(sql: string, param: string): Record<string, unknown> | undefined;
  all(sql: string, param: string): Record<string, unknown>[];
  close(): void;
}

export type T3StoreOpener = (path: string) => T3StoreHandle;

interface BunStatement {
  get(...params: unknown[]): unknown;
  all(...params: unknown[]): unknown[];
}
interface BunDatabase {
  query(sql: string): BunStatement;
  exec(sql: string): void;
  close(): void;
}
interface NodeStatement {
  get(...params: unknown[]): unknown;
  all(...params: unknown[]): unknown[];
}
interface NodeDatabase {
  prepare(sql: string): NodeStatement;
  exec(sql: string): void;
  close(): void;
}

function loadBunReadonlyEngine(): T3StoreOpener | null {
  try {
    const { Database } = require("bun:sqlite") as {
      Database: new (filename: string, options?: { readonly?: boolean }) => BunDatabase;
    };
    return (path) => {
      const db = new Database(path, { readonly: true });
      try {
        db.exec("PRAGMA query_only = ON");
        db.exec("PRAGMA busy_timeout = 100");
      } catch (err) {
        db.close();
        throw err;
      }
      return {
        get: (sql, param) => db.query(sql).get(param) as Record<string, unknown> | undefined,
        all: (sql, param) => db.query(sql).all(param) as Record<string, unknown>[],
        close: () => db.close(),
      };
    };
  } catch {
    return null;
  }
}

function loadNodeReadonlyEngine(): T3StoreOpener | null {
  try {
    const { DatabaseSync } = require("node:sqlite") as {
      DatabaseSync: new (filename: string, options?: { readOnly?: boolean }) => NodeDatabase;
    };
    return (path) => {
      const db = new DatabaseSync(path, { readOnly: true });
      try {
        db.exec("PRAGMA query_only = ON");
        db.exec("PRAGMA busy_timeout = 100");
      } catch (err) {
        db.close();
        throw err;
      }
      return {
        get: (sql, param) => db.prepare(sql).get(param) as Record<string, unknown> | undefined,
        all: (sql, param) => db.prepare(sql).all(param) as Record<string, unknown>[],
        close: () => db.close(),
      };
    };
  } catch {
    return null;
  }
}

/** A read-only opener for T3 Code's SQLite store, or null when no engine loads. */
export function loadT3StoreReader(): T3StoreOpener | null {
  return typeof process.versions.bun === "string"
    ? loadBunReadonlyEngine()
    : loadNodeReadonlyEngine();
}

export interface T3StoreOptions {
  homeDir?: string;
  dbPath?: string;
}

/**
 * Why the store gave no answer. `missing-store` and `no-engine` describe the
 * machine and do not change during a session. `query-failed` covers a busy or
 * unreadable file and an unknown schema, so a caller may try again later.
 */
export type T3StoreUnavailable = {
  state: "unavailable";
  reason: "missing-store" | "no-engine" | "query-failed";
  /** The engine's own message, for diagnostics. */
  detail?: string;
};

/** Every row of a read-only query, or why it could not run. Never throws. */
function readT3StoreRows(
  sql: string,
  param: string,
  options: T3StoreOptions,
): { state: "read"; rows: Record<string, unknown>[] } | T3StoreUnavailable {
  const dbPath = options.dbPath ?? t3CodeStorePath({ homeDir: options.homeDir ?? homedir() });
  try {
    if (!existsSync(dbPath) || !statSync(dbPath).isFile()) {
      return { state: "unavailable", reason: "missing-store" };
    }
  } catch {
    return { state: "unavailable", reason: "missing-store" };
  }
  const open = loadT3StoreReader();
  if (!open) return { state: "unavailable", reason: "no-engine" };
  let handle: T3StoreHandle | undefined;
  try {
    handle = open(dbPath);
    return { state: "read", rows: handle.all(sql, param) };
  } catch (err) {
    return {
      state: "unavailable",
      reason: "query-failed",
      detail: err instanceof Error ? err.message : String(err),
    };
  } finally {
    try {
      handle?.close();
    } catch {
      // Closing a read-only handle is best-effort.
    }
  }
}

/**
 * The CASE expression repeats T3's own index on this table character for
 * character, which is what lets SQLite answer from the index instead of
 * scanning every provider's rows. It also keeps one malformed payload from
 * failing the whole query. Two rows are enough to prove an ambiguous match.
 */
export const OPENCODE_THREAD_SQL = `
SELECT DISTINCT thread_id
FROM orchestration_v2_projection_provider_threads
WHERE driver = 'opencode'
  AND CASE
        WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.nativeThreadRef.nativeId')
      END = ?
  AND thread_id IS NOT NULL AND thread_id <> ''
LIMIT 2
`;

export type T3OpenCodeThreadLookup =
  | { state: "found"; threadId: string }
  | { state: "not-found" }
  /** T3 links the session to more than one thread, so none of them is its own. */
  | { state: "ambiguous" }
  | T3StoreUnavailable;

/**
 * Which T3 Code thread hosts an OpenCode session. T3 runs every OpenCode
 * thread through one shared server, so no environment variable names the
 * thread; T3's own record of the native session does. `sessionId` must be
 * OpenCode's id, never a Harnery ledger id. Never throws.
 */
export function lookupT3ThreadForOpenCodeSession(
  sessionId: string | undefined,
  options: T3StoreOptions = {},
): T3OpenCodeThreadLookup {
  if (!sessionId) return { state: "not-found" };
  const read = readT3StoreRows(OPENCODE_THREAD_SQL, sessionId, options);
  if (read.state !== "read") return read;
  if (read.rows.length > 1) return { state: "ambiguous" };
  const threadId = read.rows[0]?.thread_id;
  return typeof threadId === "string" && threadId.length > 0
    ? { state: "found", threadId }
    : { state: "not-found" };
}

/** The thread from `lookupT3ThreadForOpenCodeSession`, or undefined for every other outcome. */
export function t3ThreadIdForOpenCodeSession(
  sessionId: string | undefined,
  options: T3StoreOptions = {},
): string | undefined {
  const found = lookupT3ThreadForOpenCodeSession(sessionId, options);
  return found.state === "found" ? found.threadId : undefined;
}

const THREAD_TITLE_SQL = `
SELECT
  title,
  CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.titleRenamed') END
    AS title_renamed
FROM orchestration_v2_projection_threads
WHERE thread_id = ?
LIMIT 1
`;

export type T3ThreadTitleLookup =
  | { state: "renamed"; title: string }
  /** T3 says nobody has renamed the thread since it was created. */
  | { state: "placeholder" }
  | { state: "not-found" }
  /** The thread predates T3's rename flag, so its title may be somebody's choice. */
  | { state: "unknown" }
  | T3StoreUnavailable;

/**
 * Whether a T3 Code thread still has the placeholder title T3 gave it. T3
 * marks `titleRenamed` once an agent or a person renames a thread, so a
 * renamed title is one somebody chose. Never throws.
 */
export function lookupT3ThreadTitle(
  threadId: string | undefined,
  options: T3StoreOptions = {},
): T3ThreadTitleLookup {
  if (!threadId) return { state: "not-found" };
  const read = readT3StoreRows(THREAD_TITLE_SQL, threadId, options);
  if (read.state !== "read") return read;
  const row = read.rows[0];
  if (!row) return { state: "not-found" };
  if (row.title_renamed === 0 || row.title_renamed === false) return { state: "placeholder" };
  if (row.title_renamed !== 1 && row.title_renamed !== true) return { state: "unknown" };
  const title = row.title;
  return typeof title === "string" && title.trim().length > 0
    ? { state: "renamed", title }
    : { state: "unknown" };
}

/**
 * The title of a T3 Code thread when the thread has been renamed since T3
 * created it, or undefined for every other outcome. This is ground truth for
 * "an earlier session already titled this thread" when Harnery holds no record
 * of that rename, for example when the rename went through a tool proxy the
 * hooks could not see.
 */
export function renamedT3ThreadTitle(
  threadId: string | undefined,
  options: T3StoreOptions = {},
): string | undefined {
  const found = lookupT3ThreadTitle(threadId, options);
  return found.state === "renamed" ? found.title : undefined;
}

/**
 * Only a helper T3 still counts as running has a parent waiting on it. T3
 * reopens the row when the parent sends the helper more work.
 */
const DELEGATING_SESSION_SQL = `
WITH waiting AS (
  SELECT parent.active_provider_thread_id AS parent_ref, child.active_provider_thread_id AS child_ref
  FROM orchestration_v2_projection_subagents AS helper
  JOIN orchestration_v2_projection_threads AS parent ON parent.thread_id = helper.thread_id
  JOIN orchestration_v2_projection_threads AS child ON child.thread_id = helper.child_thread_id
  WHERE helper.status = 'running' AND helper.origin = 'app_owned'
    AND parent.archived_at IS NULL AND parent.deleted_at IS NULL
)
SELECT DISTINCT CASE WHEN json_valid(p.payload_json)
  THEN json_extract(p.payload_json, '$.nativeThreadRef.nativeId') END AS parent_session
FROM waiting
JOIN orchestration_v2_projection_provider_threads AS c ON c.provider_thread_id = waiting.child_ref
JOIN orchestration_v2_projection_provider_threads AS p ON p.provider_thread_id = waiting.parent_ref
WHERE CASE WHEN json_valid(c.payload_json)
  THEN json_extract(c.payload_json, '$.nativeThreadRef.nativeId') END = ?
LIMIT 2
`;

/**
 * The native session waiting on this T3 Code helper, or undefined when T3
 * names none or more than one. Takes and returns adapter session ids. Never throws.
 */
export function t3DelegatingSession(
  childSessionId: string | undefined,
  options: T3StoreOptions = {},
): string | undefined {
  if (!childSessionId) return undefined;
  const read = readT3StoreRows(DELEGATING_SESSION_SQL, childSessionId, options);
  if (read.state !== "read" || read.rows.length !== 1) return undefined;
  const parent = read.rows[0]?.parent_session;
  return typeof parent === "string" && parent && parent !== childSessionId ? parent : undefined;
}
