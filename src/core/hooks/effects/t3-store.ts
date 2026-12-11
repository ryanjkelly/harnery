/**
 * Read-only access to T3 Code's local SQLite store
 * (`~/.t3/userdata/statev2.sqlite`). Uses `bun:sqlite` under Bun and
 * `node:sqlite` under Node (22.5+), loaded lazily so a runtime without either
 * reports no engine instead of failing. Every handle is opened read-only with
 * `query_only` and a short busy timeout, so a read never blocks T3.
 */

import { existsSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { t3CodeStorePath } from "../../schedule/readers/t3-code.ts";

const require = createRequire(import.meta.url);

/** One open read-only handle. `get` returns the first row or undefined. */
export interface T3StoreHandle {
  get(sql: string, param: string): Record<string, unknown> | undefined;
  close(): void;
}

export type T3StoreOpener = (path: string) => T3StoreHandle;

interface BunStatement {
  get(...params: unknown[]): unknown;
}
interface BunDatabase {
  query(sql: string): BunStatement;
  exec(sql: string): void;
  close(): void;
}
interface NodeStatement {
  get(...params: unknown[]): unknown;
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

const RENAMED_THREAD_TITLE_SQL = `
SELECT
  title,
  json_extract(payload_json, '$.titleRenamed') AS title_renamed
FROM orchestration_v2_projection_threads
WHERE thread_id = ?
LIMIT 1
`;

export interface T3ThreadTitleOptions {
  homeDir?: string;
  dbPath?: string;
}

/**
 * The title of a T3 Code thread when the thread has been renamed since T3
 * created it, or undefined. T3 gives every new thread a placeholder title and
 * marks `titleRenamed` once an agent or a person renames it, so a renamed
 * title is one somebody chose. This is ground truth for "an earlier session
 * already titled this thread" when Harnery holds no record of that rename,
 * for example when the rename went through a tool proxy the hooks could not
 * see. Never throws: a missing store, engine, row or column reads as
 * undefined.
 */
export function renamedT3ThreadTitle(
  threadId: string | undefined,
  options: T3ThreadTitleOptions = {},
): string | undefined {
  if (!threadId) return undefined;
  const dbPath = options.dbPath ?? t3CodeStorePath({ homeDir: options.homeDir ?? homedir() });
  try {
    if (!existsSync(dbPath) || !statSync(dbPath).isFile()) return undefined;
  } catch {
    return undefined;
  }
  const open = loadT3StoreReader();
  if (!open) return undefined;
  let handle: T3StoreHandle | undefined;
  try {
    handle = open(dbPath);
    const row = handle.get(RENAMED_THREAD_TITLE_SQL, threadId);
    const renamed = row?.title_renamed;
    const title = row?.title;
    if (renamed !== 1 && renamed !== true) return undefined;
    return typeof title === "string" && title.trim().length > 0 ? title : undefined;
  } catch {
    return undefined;
  } finally {
    try {
      handle?.close();
    } catch {
      // Closing a read-only handle is best-effort.
    }
  }
}
