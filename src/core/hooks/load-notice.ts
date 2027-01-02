/**
 * Hand a published load notice to the agent it is for (ADR 0320).
 *
 * This runs on every tool call of every agent, so it reads one small file,
 * compares and returns. All judgement happened in the observer
 * (`../resources/agent-load.ts`). A missing, old or unreadable file means
 * silence.
 */

import { closeSync, mkdirSync, openSync, readFileSync, writeSync } from "node:fs";
import { join } from "node:path";
import {
  AGENT_LOAD_SCHEMA_VERSION,
  isAgentLoadSession,
  isObject,
} from "../resources/agent-load.ts";
import { stateDirMode, stateFileMode } from "../storage/modes.ts";

/** A record older than this has no observer behind it any more. */
const STALE_AFTER_MS = 15_000;
/**
 * A subagent takes the notice only when its lead has left it this long: the
 * lead runs no tools while it waits for a subagent, so it would hear too late.
 */
const SUBAGENT_AFTER_MS = 30_000;

export interface TakeLoadNoticeInput {
  coordRoot: string;
  /** The agent this hook runs for. */
  instanceId: string;
  /** The session that agent belongs to. Equal to `instanceId` at top level. */
  sessionId: string;
  nowMs?: number;
}

export function agentLoadPath(coordRoot: string): string {
  return join(coordRoot, ".harnery", "supervisor", "agent-load.json");
}

export function loadReceiptsDir(coordRoot: string): string {
  return join(coordRoot, ".harnery", "supervisor", "load-receipts");
}

/** The text to show now, or "". Taking it records that it was shown. */
export function takeLoadNotice(input: TakeLoadNoticeInput): string {
  let record: unknown;
  try {
    record = JSON.parse(readFileSync(agentLoadPath(input.coordRoot), "utf8"));
  } catch {
    return "";
  }
  if (
    !isObject(record) ||
    record.schema_version !== AGENT_LOAD_SCHEMA_VERSION ||
    !Array.isArray(record.sessions)
  )
    return "";
  const nowMs = input.nowMs ?? Date.now();
  const age = nowMs - Date.parse(String(record.published_at));
  if (!(age <= STALE_AFTER_MS && age >= -STALE_AFTER_MS)) return "";

  const entry = (id: string) => {
    const found = (record.sessions as unknown[]).find(
      (session) => isObject(session) && session.instance_id === id,
    );
    return isAgentLoadSession(found) ? found : undefined;
  };
  const own = entry(input.instanceId);
  const session = own ?? entry(input.sessionId);
  const notice = session?.notice;
  if (!notice) return "";
  if (!own && nowMs - Date.parse(notice.issued_at) < SUBAGENT_AFTER_MS) return "";
  if (!/^[\w-]{1,80}$/.test(notice.id)) return "";
  // Creating the receipt decides which of several hooks shows the notice.
  const directory = loadReceiptsDir(input.coordRoot);
  try {
    mkdirSync(directory, { recursive: true, mode: stateDirMode() });
    const receipt = openSync(join(directory, notice.id), "wx", stateFileMode());
    try {
      writeSync(receipt, new Date(nowMs).toISOString());
    } finally {
      closeSync(receipt);
    }
  } catch {
    return "";
  }
  return own ? notice.text : notice.subagent_text;
}
