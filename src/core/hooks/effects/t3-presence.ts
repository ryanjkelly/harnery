/**
 * Read operator presence (`mobile` vs `office`) from T3 Code's local SQLite
 * store when a session runs inside a T3 Code thread.
 *
 * T3 Code sets `T3CODE_THREAD_ID` in the agent environment and records each
 * message's `creationSource` and `createdBy` inside `payload_json` in
 * `orchestration_v2_projection_messages` of `~/.t3/userdata/statev2.sqlite`.
 * Opening the store directly in read-only mode avoids copying multi-gigabyte
 * databases on every turn while reading committed WAL frames in under a
 * millisecond via the `(thread_id, created_at, message_id)` index.
 *
 * Uses `bun:sqlite` under Bun and `node:sqlite` under Node (22.5+), loaded
 * lazily so importing this module never throws on either runtime.
 */

import { existsSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import type { PresenceState } from "../../../lib/presence.ts";
import {
  T3_DELEGATED_THREAD_PREFIX,
  T3_THREAD_ID_ENV,
} from "../../agents/session-title/surfaces/t3-code.ts";
import { t3CodeStorePath } from "../../schedule/readers/t3-code.ts";

const require = createRequire(import.meta.url);

export type T3HumanCreationSource = "mobile" | "web";

export type T3PresenceProbe =
  | { kind: "detected"; state: PresenceState; creationSource: T3HumanCreationSource }
  | { kind: "ignore"; reason: "delegated-thread" | "non-human-source" }
  | {
      kind: "unavailable";
      reason:
        | "no-thread-id"
        | "missing-db"
        | "no-engine"
        | "query-failed"
        | "no-message"
        | "unknown-schema";
    };

export interface T3PresenceOptions {
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
  dbPath?: string;
}

const LATEST_USER_MESSAGE_SQL = `
SELECT
  json_extract(payload_json, '$.creationSource') AS creation_source,
  json_extract(payload_json, '$.createdBy') AS created_by
FROM orchestration_v2_projection_messages
WHERE thread_id = ? AND role = 'user'
ORDER BY created_at DESC, message_id DESC
LIMIT 1
`;

interface LatestUserMessageRow {
  creation_source?: unknown;
  created_by?: unknown;
}

interface ReadonlySqliteHandle {
  get(sql: string, param: string): LatestUserMessageRow | undefined;
  close(): void;
}

type ReadonlySqliteOpener = (path: string) => ReadonlySqliteHandle;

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

function loadBunReadonlyEngine(): ReadonlySqliteOpener | null {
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
        get: (sql, param) => db.query(sql).get(param) as LatestUserMessageRow | undefined,
        close: () => db.close(),
      };
    };
  } catch {
    return null;
  }
}

function loadNodeReadonlyEngine(): ReadonlySqliteOpener | null {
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
        get: (sql, param) => db.prepare(sql).get(param) as LatestUserMessageRow | undefined,
        close: () => db.close(),
      };
    };
  } catch {
    return null;
  }
}

function loadReadonlyEngine(): ReadonlySqliteOpener | null {
  return typeof process.versions.bun === "string"
    ? loadBunReadonlyEngine()
    : loadNodeReadonlyEngine();
}

function nonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

/**
 * Inspect the latest user message on the active T3 Code thread and classify
 * whether it came from a human mobile or desktop (`web`) surface. Never throws.
 */
export function detectT3Presence(options: T3PresenceOptions = {}): T3PresenceProbe {
  const env = options.env ?? process.env;
  const threadId = env[T3_THREAD_ID_ENV]?.trim();
  if (!threadId) return { kind: "unavailable", reason: "no-thread-id" };
  if (threadId.startsWith(T3_DELEGATED_THREAD_PREFIX)) {
    return { kind: "ignore", reason: "delegated-thread" };
  }

  const dbPath = options.dbPath ?? t3CodeStorePath({ homeDir: options.homeDir ?? homedir() });
  if (!existsSync(dbPath)) return { kind: "unavailable", reason: "missing-db" };
  try {
    if (!statSync(dbPath).isFile()) return { kind: "unavailable", reason: "missing-db" };
  } catch {
    return { kind: "unavailable", reason: "missing-db" };
  }

  const open = loadReadonlyEngine();
  if (!open) return { kind: "unavailable", reason: "no-engine" };

  let handle: ReadonlySqliteHandle | undefined;
  let row: LatestUserMessageRow | undefined;
  try {
    handle = open(dbPath);
    row = handle.get(LATEST_USER_MESSAGE_SQL, threadId);
  } catch {
    return { kind: "unavailable", reason: "query-failed" };
  } finally {
    try {
      handle?.close();
    } catch {
      // Closing a read-only handle is best-effort.
    }
  }

  if (!row) return { kind: "unavailable", reason: "no-message" };

  const creationSource = nonEmptyString(row.creation_source);
  const createdBy = nonEmptyString(row.created_by);
  if (!creationSource && !createdBy) {
    return { kind: "unavailable", reason: "unknown-schema" };
  }

  if (createdBy === "user") {
    if (creationSource === "mobile") {
      return { kind: "detected", state: "mobile", creationSource: "mobile" };
    }
    if (creationSource === "web") {
      return { kind: "detected", state: "office", creationSource: "web" };
    }
  }

  return { kind: "ignore", reason: "non-human-source" };
}
