/**
 * Who is told about processor load, and when (ADR 0320).
 *
 * A busy machine is good, so nothing here reacts to processor use. It reacts
 * to oversubscription: more runnable tasks than processors, for long enough to
 * matter. Even then only a session that runs at least two heavy jobs itself is
 * told, once per episode, and it is told when it is clear again. Everyone else
 * hears nothing, because there is nothing they should do differently.
 *
 * `advanceAgentLoad` is pure. The observer calls it once per cycle with the
 * load reading, the job trees and the delivery receipts, and publishes the
 * result. Hooks only read the published notices (`load-notice.ts`).
 */

import { createHash } from "node:crypto";
import type { JobTree } from "./job-trees.ts";

export const AGENT_LOAD_SCHEMA_VERSION = 2 as const;

export const AGENT_LOAD_POLICY = {
  /** A job is heavy at two processors, or half of a machine with fewer than four. */
  heavy_cpu_percent: 200,
  heavy_machine_share: 0.5,
  /**
   * Oversubscribed jobs each get less processor time, so the bar drops with
   * the load, but never to what one busy thread can reach.
   */
  heavy_min_cpu_percent: 125,
  /** Time above the bar before a job counts, so a short search or compile never does. */
  heavy_after_ms: 15_000,
  /** Credit a job can build up, which bridges the pause between two encodes in a loop. */
  heavy_credit_ms: 45_000,
  /** Cycles further apart than this missed samples, so every clock starts over. */
  max_step_ms: 10_000,
  /**
   * A detached process that became busy long after it started is a service
   * waking up, not a job its session is running.
   */
  detached_start_grace_ms: 120_000,
  /**
   * Runnable tasks per processor that count as oversubscribed, and as calm.
   * Measured on 16 processors with this 20-second view: one render that takes
   * every processor, beside ordinary small work, never stayed at 2.0 for more
   * than 4 seconds. Two such renders read 2.3 and stayed there for over a minute.
   */
  oversubscribed_per_processor: 2,
  calm_per_processor: 1.25,
  /** Every view for this long must be oversubscribed before anyone is told. */
  sustained_ms: 20_000,
  /** The session's own jobs must use at least this share of the processors. */
  min_own_share: 0.25,
  min_heavy_jobs: 2,
  /** Least time between two notices to one session. */
  repeat_after_ms: 10 * 60_000,
  /** Unbroken calm before a told session hears that the load has cleared. */
  all_clear_after_ms: 3 * 60_000,
  /** An all-clear nobody picked up in this time is no longer news. */
  all_clear_expires_ms: 10 * 60_000,
  /** What a session was told is forgotten after nobody observed it for this long. */
  forget_after_ms: 10 * 60_000,
  max_sessions: 64,
} as const;

/** One view of the load. Null upstream means the machine could not be read. */
export interface ProcessorLoad {
  /** Runnable tasks per processor, the middle reading of the last 20 seconds. */
  runnable_per_processor: number;
  processors: number;
  source: string;
}

export interface LoadNotice {
  id: string;
  kind: "notice" | "all-clear";
  issued_at: string;
  text: string;
  /** The same notice for a subagent of the session. */
  subagent_text: string;
}

export interface AgentLoadSession {
  /** The top-level session these jobs count for. */
  instance_id: string;
  name: string | null;
  heavy_jobs: { name: string; source: JobTree["source"]; since: string }[];
  notice: LoadNotice | null;
  /** Set once the session was told and until the matter is settled. */
  episode: LoadEpisode | null;
}

interface LoadEpisode {
  told_at: string;
  /** Heavy jobs the session had when it was told. */
  told_jobs: number;
  /** The load went calm after the session was told. New load opens a new episode. */
  settled: boolean;
}

interface JobCredit {
  ms: number;
  heavy: boolean;
}

interface LoadClocks {
  /** Every view since then was oversubscribed. */
  oversubscribed_since: string | null;
  /** That lasted long enough, and the load has not fallen to calm since. */
  oversubscribed: boolean;
  calm_since: string | null;
}

/** The published file. It also carries the state the next cycle needs. */
export interface AgentLoadRecord {
  schema_version: typeof AGENT_LOAD_SCHEMA_VERSION;
  published_at: string;
  processors: (ProcessorLoad & LoadClocks) | null;
  sessions: AgentLoadSession[];
  /** Receipts already counted, so each delivery is counted once. */
  seen_receipts: string[];
}

/**
 * Whether one session entry of the published file has the shape its readers
 * use. Each entry is judged alone, so a damaged one silences only itself.
 */
export function isAgentLoadSession(value: unknown): value is AgentLoadSession {
  if (!isObject(value) || typeof value.instance_id !== "string") return false;
  const { heavy_jobs: jobs, notice, episode } = value;
  return (
    (value.name === null || typeof value.name === "string") &&
    Array.isArray(jobs) &&
    jobs.every((job) => isObject(job) && typeof job.name === "string") &&
    (notice === null ||
      (isObject(notice) &&
        typeof notice.id === "string" &&
        (notice.kind === "notice" || notice.kind === "all-clear") &&
        isTime(notice.issued_at) &&
        typeof notice.text === "string" &&
        typeof notice.subagent_text === "string")) &&
    (episode === null ||
      (isObject(episode) &&
        isTime(episode.told_at) &&
        typeof episode.told_jobs === "number" &&
        typeof episode.settled === "boolean"))
  );
}

export function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isTime(value: unknown): value is string {
  return typeof value === "string" && Number.isFinite(Date.parse(value));
}

/** Left behind by the hook that showed a notice. */
export interface LoadReceipt {
  notice_id: string;
  delivered_at: string;
}

/** Kept in the observer's memory: a restart builds it up again from nothing. */
export type JobCredits = ReadonlyMap<string, JobCredit>;

export interface AdvanceAgentLoadInput {
  prior: AgentLoadRecord | null;
  credits: JobCredits;
  /** False on the first cycle after a start, when calm and load restart their clocks. */
  continuous: boolean;
  load: ProcessorLoad | null;
  trees: readonly JobTree[];
  /** Live top-level sessions and their names. Jobs of any other session are ignored. */
  sessions: ReadonlyMap<string, string | null>;
  receipts: readonly LoadReceipt[];
  /** The command that queues a job, when the project has a queue. */
  queue_command: string | null;
  /** IANA zone for the clock times in a notice. */
  time_zone: string;
  now_ms: number;
}

export interface AdvanceAgentLoadResult {
  record: AgentLoadRecord;
  credits: JobCredits;
}

export function advanceAgentLoad(input: AdvanceAgentLoadInput): AdvanceAgentLoadResult {
  const policy = AGENT_LOAD_POLICY;
  const now = new Date(input.now_ms).toISOString();
  const sincePriorMs = input.prior
    ? input.now_ms - Date.parse(input.prior.published_at)
    : Number.POSITIVE_INFINITY;
  const followsOn = input.continuous && sincePriorMs >= 0 && sincePriorMs <= policy.max_step_ms;
  const elapsedMs = followsOn ? sincePriorMs : 0;
  const clocks = advanceClocks(input, followsOn ? (input.prior?.processors ?? null) : null, now);
  // The lower bar only keeps an episode open. A notice always needs the full
  // load at the moment it is written.
  const sustained =
    clocks.oversubscribed &&
    (input.load?.runnable_per_processor ?? 0) >= policy.oversubscribed_per_processor;
  const calmMs = clocks.calm_since === null ? 0 : input.now_ms - Date.parse(clocks.calm_since);

  const { credits, heavy } = advanceCredits(input, elapsedMs);
  const heavyBySession = new Map<string, JobTree[]>();
  for (const tree of heavy) {
    const list = heavyBySession.get(tree.owner_id) ?? [];
    list.push(tree);
    heavyBySession.set(tree.owner_id, list);
  }

  // What the sessions run now, whether or not it earned the name heavy yet. A
  // restart or a gap empties the credits, and the work is still there.
  const working = new Set<string>();
  const used = new Map<string, number>();
  for (const tree of input.trees) {
    const total = (used.get(tree.owner_id) ?? 0) + (tree.cpu_percent ?? 0);
    used.set(tree.owner_id, total);
    if (tree.source === "admission" || total >= heavyBar(input.load)) working.add(tree.owner_id);
  }

  const remembered = input.prior && sincePriorMs < policy.forget_after_ms;
  const priorSessions = new Map(
    (remembered ? input.prior!.sessions : []).map((session) => [session.instance_id, session]),
  );
  const seen = new Set(input.prior?.seen_receipts ?? []);
  const fresh = input.receipts.filter((receipt) => !seen.has(receipt.notice_id));
  const sessions: AgentLoadSession[] = [];
  for (const id of new Set([...heavyBySession.keys(), ...priorSessions.keys()])) {
    if (!input.sessions.has(id)) continue;
    const jobs = heavyBySession.get(id) ?? [];
    const session = advanceSession({
      id,
      name: input.sessions.get(id) ?? null,
      jobs,
      working: working.has(id),
      prior: priorSessions.get(id),
      load: input.load,
      sustained,
      calmMs,
      receipt: fresh.filter((receipt) => receipt.notice_id.startsWith(`${sessionKey(id)}-`)).pop(),
      queueCommand: input.queue_command,
      timeZone: input.time_zone,
      nowMs: input.now_ms,
    });
    if (session.heavy_jobs.length > 0 || session.notice || session.episode) sessions.push(session);
  }
  sessions.sort((a, b) => a.instance_id.localeCompare(b.instance_id));
  return {
    credits,
    record: {
      schema_version: AGENT_LOAD_SCHEMA_VERSION,
      published_at: now,
      processors: input.load ? { ...input.load, ...clocks } : null,
      sessions: sessions.slice(0, policy.max_sessions),
      seen_receipts: input.receipts.map((receipt) => receipt.notice_id),
    },
  };
}

function advanceClocks(
  input: AdvanceAgentLoadInput,
  prior: LoadClocks | null,
  now: string,
): LoadClocks {
  const policy = AGENT_LOAD_POLICY;
  const level = input.load?.runnable_per_processor;
  if (level === undefined)
    return { oversubscribed_since: null, oversubscribed: false, calm_since: null };
  const since =
    level >= policy.oversubscribed_per_processor ? (prior?.oversubscribed_since ?? now) : null;
  return {
    oversubscribed_since: since,
    oversubscribed:
      (since !== null && input.now_ms - Date.parse(since) >= policy.sustained_ms) ||
      (prior?.oversubscribed === true && level >= policy.calm_per_processor),
    calm_since: level < policy.calm_per_processor ? (prior?.calm_since ?? now) : null,
  };
}

/**
 * Each job earns credit while it is above the bar and spends it below. It is
 * heavy from `heavy_after_ms` of credit until the credit is gone.
 */
function advanceCredits(
  input: AdvanceAgentLoadInput,
  elapsedMs: number,
): { credits: JobCredits; heavy: JobTree[] } {
  const policy = AGENT_LOAD_POLICY;
  const bar = heavyBar(input.load);
  const credits = new Map<string, JobCredit>();
  const heavy: JobTree[] = [];
  for (const tree of input.trees) {
    const prior = input.credits.get(tree.id) ?? { ms: 0, heavy: false };
    // Without a processor reading, holding a slot is the declaration itself.
    const above = tree.cpu_percent === null || tree.cpu_percent >= bar;
    const ms = clamp(prior.ms + (above ? elapsedMs : -elapsedMs), 0, policy.heavy_credit_ms);
    const ageMs = input.now_ms - tree.started_at_ms;
    const service = tree.detached && !prior.heavy && ageMs - ms > policy.detached_start_grace_ms;
    const isHeavy = !service && (prior.heavy ? ms > 0 : ms >= policy.heavy_after_ms);
    credits.set(tree.id, { ms, heavy: isHeavy });
    if (isHeavy) heavy.push(tree);
  }
  return { credits, heavy };
}

function heavyBar(load: ProcessorLoad | null): number {
  const policy = AGENT_LOAD_POLICY;
  const processors = load?.processors ?? 4;
  const full = Math.min(policy.heavy_cpu_percent, processors * 100 * policy.heavy_machine_share);
  const crowding = Math.max(1, load?.runnable_per_processor ?? 1);
  return Math.min(full, Math.max(policy.heavy_min_cpu_percent, full / crowding));
}

interface AdvanceSessionInput {
  id: string;
  name: string | null;
  jobs: readonly JobTree[];
  /** It holds a slot or uses a heavy job's worth of processors right now. */
  working: boolean;
  prior: AgentLoadSession | undefined;
  load: ProcessorLoad | null;
  sustained: boolean;
  calmMs: number;
  receipt: LoadReceipt | undefined;
  queueCommand: string | null;
  timeZone: string;
  nowMs: number;
}

function advanceSession(input: AdvanceSessionInput): AgentLoadSession {
  const policy = AGENT_LOAD_POLICY;
  const base = {
    instance_id: input.id,
    name: input.name,
    heavy_jobs: input.jobs.map((job) => ({
      name: job.name,
      source: job.source,
      since: new Date(job.started_at_ms).toISOString(),
    })),
  };
  let pending = input.prior?.notice ?? null;
  let episode = input.prior?.episode ?? null;

  // A hook showed the session its notice since the last cycle.
  if (input.receipt) {
    episode = input.receipt.notice_id.endsWith(KIND_SUFFIX["all-clear"])
      ? null
      : {
          told_at: input.receipt.delivered_at,
          told_jobs: input.prior?.heavy_jobs.length ?? input.jobs.length,
          settled: false,
        };
    if (pending?.id === input.receipt.notice_id) pending = null;
  }
  if (episode && input.calmMs >= policy.all_clear_after_ms) episode = { ...episode, settled: true };

  const causing =
    input.load !== null &&
    input.sustained &&
    input.jobs.length >= policy.min_heavy_jobs &&
    ownShare(input.jobs, input.load) >= policy.min_own_share;
  if (causing) {
    const cooledDown =
      !episode || input.nowMs - Date.parse(episode.told_at) >= policy.repeat_after_ms;
    const addedMore = !episode || episode.settled || input.jobs.length > episode.told_jobs;
    if (cooledDown && addedMore) {
      // Re-rendered every cycle until a hook shows it, so it never names a
      // job that has finished.
      const issuedAt =
        pending?.kind === "notice" ? pending.issued_at : new Date(input.nowMs).toISOString();
      return {
        ...base,
        episode,
        notice: {
          id: noticeId(input.id, "notice", issuedAt),
          kind: "notice",
          issued_at: issuedAt,
          text: noticeText("You have", input),
          subagent_text: noticeText("Your session has", input),
        },
      };
    }
    return { ...base, episode, notice: null };
  }

  // Everything below is the way out. A session that was never told hears
  // nothing, and neither does one whose own jobs are still running.
  if (
    !episode?.settled ||
    input.jobs.length > 0 ||
    input.working ||
    input.calmMs < policy.all_clear_after_ms
  )
    return { ...base, episode, notice: null };
  const issuedAt =
    pending?.kind === "all-clear" ? pending.issued_at : new Date(input.nowMs).toISOString();
  if (input.nowMs - Date.parse(issuedAt) > policy.all_clear_expires_ms)
    return { ...base, episode: null, notice: null };
  return {
    ...base,
    episode,
    notice: {
      id: noticeId(input.id, "all-clear", issuedAt),
      kind: "all-clear",
      issued_at: issuedAt,
      text: ALL_CLEAR_TEXT,
      subagent_text: ALL_CLEAR_TEXT,
    },
  };
}

/** Unreadable jobs count as the full share: holding two slots is enough evidence. */
function ownShare(jobs: readonly JobTree[], load: ProcessorLoad): number {
  let used = 0;
  for (const job of jobs) {
    if (job.cpu_percent === null) return 1;
    used += job.cpu_percent;
  }
  return used / (load.processors * 100);
}

const ALL_CLEAR_TEXT =
  "Processor load: the processors have been free for several minutes and your heavy jobs have finished. Start whatever you need next, heavy work included.";

function noticeText(
  subject: string,
  { jobs, load, queueCommand, timeZone }: AdvanceSessionInput,
): string {
  const since = clockTime(Math.min(...jobs.map((job) => job.started_at_ms)), timeZone);
  const queue = queueCommand
    ? ` Jobs started through \`${queueCommand}\` wait for their turn by themselves.`
    : "";
  return (
    `Processor load: ${subject} ${jobs.length} heavy jobs running: ${jobList(jobs)} (the first since ${since}). ` +
    `Together with everything else there are about ${load!.runnable_per_processor.toFixed(1)} tasks ready to run for each processor, so each job is slowing the others down. ` +
    `Let one finish before you start another render, video encode, build or test run.${queue} ` +
    "Nothing needs to be stopped, and reads, edits and small scripts are fine."
  );
}

/** `blender x2, ffmpeg`, most frequent first. */
function jobList(jobs: readonly JobTree[]): string {
  const counts = new Map<string, number>();
  for (const job of jobs) counts.set(job.name, (counts.get(job.name) ?? 0) + 1);
  const rows = [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  const shown = rows.slice(0, 5).map(([name, count]) => (count > 1 ? `${name} x${count}` : name));
  return rows.length > 5 ? `${shown.join(", ")} and ${rows.length - 5} more` : shown.join(", ");
}

function clockTime(ms: number, timeZone: string): string {
  return new Date(ms).toLocaleTimeString("en-US", {
    timeZone,
    hour: "numeric",
    minute: "2-digit",
    hour12: true,
  });
}

const KIND_SUFFIX = { notice: "-n", "all-clear": "-c" } as const;

/** Safe as a file name, and it names its session without showing the id. */
function noticeId(sessionId: string, kind: LoadNotice["kind"], issuedAt: string): string {
  return `${sessionKey(sessionId)}-${Date.parse(issuedAt).toString(36)}${KIND_SUFFIX[kind]}`;
}

function sessionKey(sessionId: string): string {
  return createHash("sha256").update(sessionId).digest("hex").slice(0, 16);
}

function clamp(value: number, low: number, high: number): number {
  return Number.isFinite(value) ? Math.min(high, Math.max(low, value)) : low;
}
