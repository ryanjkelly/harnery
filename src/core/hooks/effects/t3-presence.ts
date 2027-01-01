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
 * OpenCode is the exception: T3 runs all its OpenCode threads through one
 * shared server, whose environment can name whichever thread started it. There
 * the thread comes from T3's own record of the native session.
 *
 * Uses `bun:sqlite` under Bun and `node:sqlite` under Node (22.5+), loaded
 * lazily so importing this module never throws on either runtime.
 */

import { existsSync, statSync } from "node:fs";
import { homedir } from "node:os";
import type { PresenceState } from "../../../lib/presence.ts";
import type { Adapter } from "../../adapter.ts";
import {
  T3_DELEGATED_THREAD_PREFIX,
  T3_THREAD_ID_ENV,
} from "../../agents/session-title/surfaces/t3-code.ts";
import { t3CodeStorePath } from "../../schedule/readers/t3-code.ts";
import { loadT3StoreReader, type T3StoreHandle, t3ThreadIdForOpenCodeSession } from "./t3-store.ts";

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
  adapter?: Adapter;
  /** The adapter's own session id, which names an OpenCode session's thread. */
  nativeSessionId?: string;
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

function nonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

/**
 * Inspect the latest user message on the active T3 Code thread and classify
 * whether it came from a human mobile or desktop (`web`) surface. Never throws.
 */
export function detectT3Presence(options: T3PresenceOptions = {}): T3PresenceProbe {
  const env = options.env ?? process.env;
  const threadId =
    options.adapter === "opencode"
      ? t3ThreadIdForOpenCodeSession(options.nativeSessionId, options)
      : env[T3_THREAD_ID_ENV]?.trim();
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

  const open = loadT3StoreReader();
  if (!open) return { kind: "unavailable", reason: "no-engine" };

  let handle: T3StoreHandle | undefined;
  let row: LatestUserMessageRow | undefined;
  try {
    handle = open(dbPath);
    row = handle.get(LATEST_USER_MESSAGE_SQL, threadId) as LatestUserMessageRow | undefined;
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
