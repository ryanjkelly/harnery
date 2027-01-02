/**
 * One observer step for processor load by agent (ADR 0320): gather the live
 * sessions, the held slots and the process table, let `advanceAgentLoad`
 * decide, and publish the one file the hooks read.
 */

import { readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { admissionBaseDir } from "../../lib/admission.ts";
import { readAdmissionConfig, resolveBinName, resolveTimeZone } from "../config.ts";
import { agentLoadPath, loadReceiptsDir } from "../hooks/load-notice.ts";
import {
  AGENT_LOAD_SCHEMA_VERSION,
  type AgentLoadRecord,
  advanceAgentLoad,
  isAgentLoadSession,
  isObject,
  type JobCredits,
  type LoadReceipt,
  type ProcessorLoad,
} from "../resources/agent-load.ts";
import type { ResourceProcessSample } from "../resources/contract.ts";
import {
  collectJobTrees,
  type JobSession,
  readHeldSlots,
  readProcessSessionIds,
} from "../resources/job-trees.ts";
import { writePrivateJsonAtomic } from "../storage/atomic-json.ts";

/** Well past the time a delivered notice could still be in the published file. */
const RECEIPT_KEEP_MS = 30 * 60_000;

/** The fields of a live coordination row this step reads. */
export interface AgentLoadRow {
  instance_id: string;
  native_session_id?: string;
  session_id?: string;
  parent_instance_id?: string;
  kind?: string;
  name?: string;
  platform?: string;
}

export interface AgentLoadCycleInput {
  rows: readonly AgentLoadRow[];
  processes: readonly ResourceProcessSample[] | null;
  load: ProcessorLoad | null;
  nowMs: number;
}

export interface AgentLoadCycleDependencies {
  slotsDir: string;
  sessionIdsOf: (pid: number) => readonly string[];
}

export type AgentLoadCycle = (input: AgentLoadCycleInput) => AgentLoadRecord;

export function createAgentLoadCycle(
  coordRoot: string,
  overrides: Partial<AgentLoadCycleDependencies> = {},
): AgentLoadCycle {
  const slotsDir = overrides.slotsDir ?? admissionBaseDir();
  const sessionIdsOf = overrides.sessionIdsOf ?? ((pid: number) => readProcessSessionIds(pid));
  let prior = readAgentLoad(coordRoot);
  let credits: JobCredits = new Map();
  let continuous = false;
  let hadProcesses = false;
  return ({ rows, processes, load, nowMs }) => {
    const sessions = jobSessions(rows);
    // Where the process table is normally readable, a cycle without it cannot
    // tell what runs. It counts as a missed sample.
    const blind = processes === null && hadProcesses;
    hadProcesses ||= processes !== null;
    const result = advanceAgentLoad({
      prior,
      credits,
      continuous,
      load: blind ? null : load,
      trees: collectJobTrees({
        processes,
        slots: readHeldSlots(slotsDir),
        sessions,
        sessionIdsOf,
        now_ms: nowMs,
      }),
      sessions: new Map(
        sessions
          .filter((session) => session.lead_id === session.instance_id)
          .map((session) => [
            session.instance_id,
            rows.find((row) => row.instance_id === session.instance_id)?.name ?? null,
          ]),
      ),
      receipts: readReceipts(coordRoot, nowMs),
      queue_command: queueCommand(coordRoot),
      time_zone: resolveTimeZone(coordRoot),
      now_ms: nowMs,
    });
    writePrivateJsonAtomic(agentLoadPath(coordRoot), result.record);
    prior = result.record;
    credits = result.credits;
    continuous = true;
    return result.record;
  };
}

export function readAgentLoad(coordRoot: string): AgentLoadRecord | null {
  try {
    const record: unknown = JSON.parse(readFileSync(agentLoadPath(coordRoot), "utf8"));
    if (
      !isObject(record) ||
      record.schema_version !== AGENT_LOAD_SCHEMA_VERSION ||
      !Number.isFinite(Date.parse(String(record.published_at))) ||
      !Array.isArray(record.sessions) ||
      !Array.isArray(record.seen_receipts)
    )
      return null;
    return {
      ...(record as unknown as AgentLoadRecord),
      sessions: record.sessions.filter(isAgentLoadSession),
      seen_receipts: record.seen_receipts.filter((id) => typeof id === "string"),
    };
  } catch {
    return null;
  }
}

/** A subagent or workflow child counts for the top-level session above it. */
function jobSessions(rows: readonly AgentLoadRow[]): JobSession[] {
  const byId = new Map(rows.map((row) => [row.instance_id, row]));
  const leadOf = (row: AgentLoadRow): string | null => {
    let cursor = row;
    for (let hops = 0; hops < 16 && (cursor.kind ?? "session") !== "session"; hops++) {
      let above = cursor.parent_instance_id ? byId.get(cursor.parent_instance_id) : undefined;
      if (!above && cursor.session_id) {
        const { session_id } = cursor;
        const candidates = rows.filter(
          (other) => other.kind === "session" && other.session_id === session_id,
        );
        if (candidates.length > 1) return null;
        above = candidates[0];
      }
      if (!above || above === cursor) break;
      cursor = above;
    }
    return cursor.instance_id;
  };
  return rows.map((row) => ({
    instance_id: row.instance_id,
    ...(row.native_session_id ? { native_session_id: row.native_session_id } : {}),
    lead_id: leadOf(row),
    platform: row.platform ?? "unknown",
  }));
}

function readReceipts(coordRoot: string, nowMs: number): LoadReceipt[] {
  const directory = loadReceiptsDir(coordRoot);
  let names: string[];
  try {
    names = readdirSync(directory);
  } catch {
    return [];
  }
  const receipts: LoadReceipt[] = [];
  for (const name of names) {
    try {
      const deliveredAt = readFileSync(join(directory, name), "utf8").trim();
      const at = Date.parse(deliveredAt);
      // Created but not written yet. The next cycle reads it.
      if (!Number.isFinite(at)) continue;
      if (nowMs - at > RECEIPT_KEEP_MS) rmSync(join(directory, name), { force: true });
      else receipts.push({ notice_id: name, delivered_at: deliveredAt });
    } catch {
      // Removed during the read.
    }
  }
  return receipts.sort((a, b) => a.delivered_at.localeCompare(b.delivered_at));
}

function queueCommand(coordRoot: string): string | null {
  const resources = readAdmissionConfig(coordRoot)?.resources;
  return resources && Object.keys(resources).length > 0
    ? `${resolveBinName(coordRoot)} admission run`
    : null;
}
