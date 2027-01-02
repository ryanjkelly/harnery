// Machine-wide admission control for heavy jobs (browser QA matrices,
// production builds): a crash-safe FIFO slot queue with no daemon and no
// distributed-lock pretensions. State is plain files on one machine.
//
// Layout, per resource under a caller-supplied base directory:
//
//   <dir>/<resource>/tickets/<epoch_ms-13pad>-<pid>-<rand>.json   waiters
//   <dir>/<resource>/held/<same filename>.json                    holders
//
// Held files carry 0000000000000- in front of the ticket's name. Lexical filename
// order is enqueue order in both directories. A waiter may take a slot only when
// the live holders leave room under the smallest capacity among its own, the
// holders' and those of the tickets in front, and its ticket is among the first
// of that room. That last look and the write into held/ happen under a short
// lock (admission-lock.ts), so two waiters never take the same slot, and nobody
// ever gives up a slot its job already runs in.
//
// Older copies of this module share the directory without the lock: they
// rename a ticket into held/ and then keep the slot only if their name is among
// the first `capacity` names there. The prefix makes them yield to a holder
// written here. A copy that had already settled keeps its slot and this one
// steps back, before its job starts.
//
// Any participant prunes entries whose process is gone (dead PID, or a PID now
// used by another process). A holder's entry also names the command it runs, and
// counts as live while either of the two lives. The TTL covers only entries
// whose process cannot be verified, so a job that queued for hours still keeps
// its slot for its whole run. Release unlinks the held file; process death
// leaves a dead-PID file for the next participant to prune. A live holder puts
// its entry back if something else removes it.
//
// A caller may also ask for a load check (admission-hold.ts). Only the ticket
// at the front of the queue makes it, and it keeps its place while it waits.
//
// Every ticket that ends (released, timed out, or pruned after its process
// died) appends one record to the admission history (admission-history.ts).
//
// Toolkit tier: this module must not import src/core (layering check).

import { randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ADMISSION_HISTORY_SCHEMA_VERSION,
  type AdmissionHistoryOutcome,
  type AdmissionHistoryRecord,
  type AdmissionReleaseResult,
  appendAdmissionHistory,
  resolveAdmissionHistoryDir,
} from "./admission-history.ts";
import {
  AdmissionHold,
  type AdmissionHoldSettings,
  cpuRestMs,
  type HoldReason,
  type HoldSeam,
  type HoldState,
} from "./admission-hold.ts";
import { tryAdmissionLock } from "./admission-lock.ts";
import { readJobStatus } from "./durable-job.ts";
import { coordEnv } from "./env.ts";
import { processMayBeAlive } from "./process-alive.ts";
import { processDefunct, processRun, startToken } from "./process-identity.ts";
import { removeTempFile, replaceFile } from "./replace-file.ts";

export type { AdmissionReleaseResult } from "./admission-history.ts";
export {
  type AdmissionHoldSettings,
  type CpuHoldConfig,
  type HoldState,
  type MemoryHoldConfig,
  memoryPressureFullAvg10,
} from "./admission-hold.ts";

export interface AdmissionConfig {
  /** Base directory holding one subdirectory per resource. */
  dir: string;
  /** Resource name, e.g. "browser-qa" or "build". */
  resource: string;
  /** Maximum concurrent holders. */
  capacity: number;
  /** Poll interval while waiting (default 500ms). */
  pollMs?: number;
  /** Entries older than this are pruned when their process cannot be verified (default 6h). */
  ttlMs?: number;
  /**
   * Directory for the slot-use history. Omitted: resolved from the queue
   * directory (see resolveAdmissionHistoryDir). null: record nothing.
   */
  historyDir?: string | null;
}

export interface AdmissionEntry {
  pid: number;
  label: string;
  created_at: string;
  /** Set on holders once admitted. */
  acquired_at?: string;
  /** Working directory of the queueing process. */
  cwd?: string;
  /** Capacity the queueing process asked for. */
  capacity?: number;
  /** Set on holders that had to wait: the holder labels they first waited behind. */
  waited_behind?: string[];
  /** Coordination instance of the agent session that queued, when the caller knows it. */
  instance_id?: string;
  /** Display name of that session, when the caller knows it. */
  agent?: string;
  /**
   * Start token of the queueing process (process-identity.ts). A dead
   * process's pid can be reused by an unrelated one, which would otherwise
   * keep its ticket alive.
   */
  start?: string;
  /** Set on a waiting ticket at the front of the queue while load holds it back. */
  hold?: { reason: HoldReason; since: string };
  /** The command a holder runs. The slot stays taken while it lives, even without the holder. */
  child?: AdmissionChild;
  /** Directory of the durable job this entry belongs to. */
  job_dir?: string;
  /** Derived when listed, never written: the holder is gone and its command still runs. */
  unsupervised?: boolean;
}

export interface AdmissionChild {
  pid: number;
  /** Start token of that process, where it can be read. */
  start?: string;
}

export interface AdmissionWaitInfo {
  /** 1-based position in the ticket queue. */
  position: number;
  holders: AdmissionEntry[];
  /** Tickets queued in front of this one, oldest first. */
  ahead: AdmissionEntry[];
  /** Set while this ticket is at the front and the machine's load holds it back. */
  hold?: HoldState;
}

export interface AdmissionAcquireOptions {
  /** Human-readable holder description shown in status listings. */
  label: string;
  /**
   * Maximum wait for a slot before AdmissionTimeoutError (default 20 minutes).
   * Time lost to a load hold is not counted, so a hold never ends in a timeout.
   */
  timeoutMs?: number;
  /** Progress callback, invoked at most once per poll while waiting. */
  onWait?: (info: AdmissionWaitInfo) => void;
  /** Load limits to check at the front of the queue. Omitted: a free slot is enough. */
  hold?: AdmissionHoldSettings;
  /** Called when the job starts although the load is still over a limit. */
  onHoldLimit?: (state: HoldState) => void;
  /** Leaves the queue and throws AdmissionAbortedError. */
  signal?: AbortSignal;
  /** Load readings and clock; tests inject them. */
  holdSeam?: Partial<HoldSeam>;
  /**
   * The agent session queueing, resolved by the caller (this module has no
   * view of coordination state). Recorded on the ticket so status listings
   * can name who holds a slot.
   */
  owner?: { instance_id: string; agent?: string };
  /** Directory of the durable job that queues, recorded so its files are kept. */
  jobDir?: string;
}

export interface AdmissionHandle {
  /** The held entry's filename (diagnostics). */
  entry: string;
  /** Milliseconds spent waiting in the queue. */
  waitedMs: number;
  /**
   * Record the command that runs in the slot, so the slot stays taken if this
   * process dies first. Never throws: a write that fails is tried again.
   */
  setChild: (child: AdmissionChild) => void;
  /**
   * Give the slot back and record the slot use in the history. Safe to call
   * more than once; only the first call records.
   */
  release: (result?: AdmissionReleaseResult) => void;
}

export class AdmissionTimeoutError extends Error {
  readonly holders: AdmissionEntry[];
  constructor(resource: string, timeoutMs: number, holders: AdmissionEntry[]) {
    const labels = holders.map((holder) => describeAdmissionHolder(holder)).join(", ");
    const seconds =
      timeoutMs < 10_000 ? (timeoutMs / 1000).toFixed(1) : String(Math.round(timeoutMs / 1000));
    super(
      `no ${resource} slot became free within ${seconds}s; ` +
        `current holder(s): ${labels || "none (queue contention)"}`,
    );
    this.name = "AdmissionTimeoutError";
    this.holders = holders;
  }
}

/** The caller's abort signal ended the wait; no slot was taken. */
export class AdmissionAbortedError extends Error {
  constructor(resource: string) {
    super(`stopped waiting for a ${resource} slot`);
    this.name = "AdmissionAbortedError";
  }
}

/** `label (agent-Name, pid N)`, naming the agent when the entry records one. */
export function describeAdmissionHolder(holder: AdmissionEntry): string {
  const who = holder.agent ? `agent-${holder.agent}, ` : "";
  const pid =
    holder.unsupervised && holder.child
      ? `pid ${holder.child.pid}, its supervisor is gone`
      : `pid ${holder.pid}`;
  return `${holder.label || "(no label)"} (${who}${pid})`;
}

const DEFAULT_POLL_MS = 500;
const DEFAULT_TTL_MS = 6 * 60 * 60 * 1000;
const DEFAULT_TIMEOUT_MS = 20 * 60 * 1000;
/** An unparseable entry younger than this is left alone (it may be mid-write
 * by a non-atomic writer); older, it is torn garbage and gets pruned. */
const UNPARSEABLE_GRACE_MS = 60 * 1000;
/** How long to retry a file another process has open. */
const BUSY_FILE_MS = 2_000;
/** How long until an entry that could not be deleted is tried again. */
const REMOVE_RETRY_MS = 1_000;
/** Sorts a held entry before any name an older copy can write. */
const HELD_PREFIX = "0000000000000-";
/** How often a holder checks that its entry is still there and complete. */
const HOLDER_CHECK_MS = 5_000;
/** How long an emptied queue admits nobody, so that live holders can restore their entries. */
const QUIET_MS = 2 * HOLDER_CHECK_MS;
/** How long to compete for the lock before looking at the queue again. */
const LOCK_WAIT_MS = 1_000;
const LOCK_POLL_MS = 10;
/** An older copy decides within milliseconds of its rename whether it keeps the slot. */
const OLDER_COPY_MS = 1_000;
const REST_FILENAME = "load-rest.json";

/** Entries that could not be deleted yet, each with the timer that tries again. */
const undeleted = new Map<string, ReturnType<typeof setTimeout>>();

/**
 * Delete a queue entry. Windows can refuse for a moment while a peer reads it.
 * One that stays would keep its place for as long as this process lives, so a
 * refusal is tried again until it works or the entry is written anew.
 */
function removeEntry(path: string, waitMs = BUSY_FILE_MS): void {
  clearTimeout(undeleted.get(path));
  undeleted.delete(path);
  const deadline = performance.now() + waitMs;
  while (true) {
    try {
      unlinkSync(path);
      return;
    } catch (error) {
      // A peer already pruned it.
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      if (isBusyFileError(error) && performance.now() < deadline) {
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
        continue;
      }
      const retry = setTimeout(() => removeEntry(path, 0), REMOVE_RETRY_MS);
      retry.unref();
      undeleted.set(path, retry);
      return;
    }
  }
}

function ticketsDir(config: AdmissionConfig): string {
  return join(config.dir, config.resource, "tickets");
}

function heldDir(config: AdmissionConfig): string {
  return join(config.dir, config.resource, "held");
}

/** True when one of the directories was missing. */
function ensureDirs(config: AdmissionConfig): boolean {
  const made = [ticketsDir(config), heldDir(config)].map((dir) =>
    mkdirSync(dir, { recursive: true }),
  );
  return made.some((path) => path !== undefined);
}

function writeEntry(dir: string, name: string, entry: AdmissionEntry): void {
  clearTimeout(undeleted.get(join(dir, name)));
  undeleted.delete(join(dir, name));
  writeWhole(dir, name, entry);
}

function writeWhole(dir: string, name: string, value: unknown): void {
  const tmp = join(dir, `.${name}.${randomUUID().slice(0, 8)}.tmp`);
  try {
    writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`);
  } catch (error) {
    // A full disk leaves a part of the file behind.
    removeTempFile(tmp);
    throw error;
  }
  replaceFile(tmp, join(dir, name));
}

/** Windows refuses these for a moment while another process has the file open. */
function isBusyFileError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return code === "EPERM" || code === "EACCES" || code === "EBUSY";
}

/** The entry's text, null when it is gone, or "busy" when it stays unreadable. */
function readEntryFile(path: string): { text: string } | "busy" | null {
  const deadline = performance.now() + BUSY_FILE_MS / 10;
  while (true) {
    try {
      return { text: readFileSync(path, "utf8") };
    } catch (error) {
      if (!isBusyFileError(error)) return null;
      if (performance.now() >= deadline) return "busy";
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
    }
  }
}

/** When the entry was queued, in epoch milliseconds, from its file name. */
function nameStamp(name: string): number {
  const ticket = name.startsWith(HELD_PREFIX) ? name.slice(HELD_PREFIX.length) : name;
  return Number.parseInt(ticket.slice(0, 13), 10);
}

interface LiveEntry {
  name: string;
  entry: AdmissionEntry;
}

type PruneReason = Extract<AdmissionHistoryOutcome, "abandoned" | "expired">;

/** List live entries in lexical (= enqueue) order, pruning dead-PID, expired,
 * and torn files as a side effect. Every participant prunes, so a crashed
 * holder's slot frees as soon as anyone else looks. Throws when the directory
 * is there but cannot be listed: that is not the same as empty. */
function listLive(
  dir: string,
  ttlMs: number,
  onPrune?: (entry: AdmissionEntry, reason: PruneReason) => void,
): LiveEntry[] {
  let names: string[];
  try {
    names = readdirSync(dir)
      .filter((name) => name.endsWith(".json"))
      .sort();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  const now = Date.now();
  const live: LiveEntry[] = [];
  for (const name of names) {
    const path = join(dir, name);
    let entry: AdmissionEntry | undefined;
    const file = readEntryFile(path);
    if (file === null) continue;
    if (file === "busy") {
      // Somebody has it open, so it is somebody's. Overlooking a holder would
      // start a second job beside it.
      const stamp = nameStamp(name);
      if (now - stamp > ttlMs) continue;
      const created_at = new Date(Number.isNaN(stamp) ? now : stamp).toISOString();
      live.push({ name, entry: { pid: 0, label: "(unreadable entry)", created_at } });
      continue;
    }
    try {
      const parsed: unknown = JSON.parse(file.text);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        const record = parsed as Record<string, unknown>;
        if (typeof record.pid === "number" && typeof record.created_at === "string") {
          entry = {
            pid: record.pid,
            label: typeof record.label === "string" ? record.label : "",
            created_at: record.created_at,
            ...(typeof record.acquired_at === "string" ? { acquired_at: record.acquired_at } : {}),
            ...(typeof record.cwd === "string" ? { cwd: record.cwd } : {}),
            ...(typeof record.capacity === "number" ? { capacity: record.capacity } : {}),
            ...(typeof record.start === "string" ? { start: record.start } : {}),
            ...(typeof record.instance_id === "string" ? { instance_id: record.instance_id } : {}),
            ...(typeof record.agent === "string" ? { agent: record.agent } : {}),
            ...readHold(record.hold),
            ...readChild(record.child),
            ...(typeof record.job_dir === "string" ? { job_dir: record.job_dir } : {}),
            ...(Array.isArray(record.waited_behind)
              ? {
                  waited_behind: record.waited_behind.filter(
                    (label): label is string => typeof label === "string",
                  ),
                }
              : {}),
          };
        }
      }
    } catch {
      // not JSON: handled as torn below
    }
    if (!entry) {
      // Torn or foreign file: prune once it is clearly not mid-write. The
      // enqueue timestamp is the filename prefix, so age is known without
      // content.
      const stamp = nameStamp(name);
      if (!Number.isFinite(stamp) || now - stamp > UNPARSEABLE_GRACE_MS) {
        try {
          unlinkSync(path);
        } catch {
          // a peer pruned it first
        }
      }
      continue;
    }
    const age = now - Date.parse(entry.created_at);
    const run = runOf(entry);
    // Only for a held entry: a ticket has no command, and one that could not be
    // deleted would count its job a second time.
    if (run === "gone" && entry.acquired_at && !entry.child && entry.job_dir) {
      // The supervisor may have died before it could add its command here. The
      // job's own record names it as well.
      const child = readJobStatus(entry.job_dir)?.child;
      if (child) entry.child = child;
    }
    const childRun = entry.child ? runOf(entry.child) : "gone";
    const dead = run === "gone" && childRun === "gone";
    const verified = run === "same" || childRun === "same";
    if (run === "gone" && !dead) entry.unsupervised = true;
    if (dead || (!verified && (Number.isNaN(age) || age > ttlMs))) {
      let pruned = false;
      try {
        unlinkSync(path);
        pruned = true;
      } catch {
        // a peer pruned it first, and records it
      }
      if (pruned) onPrune?.(entry, dead ? "abandoned" : "expired");
      continue;
    }
    live.push({ name, entry });
  }
  return live;
}

/** Whether the process that wrote this pid and start token is still there. */
function runOf(recorded: AdmissionChild): "same" | "unknown" | "gone" {
  if (!processMayBeAlive(recorded.pid) || processDefunct(recorded.pid)) return "gone";
  const run = processRun(recorded.pid, recorded.start);
  return run === "different" ? "gone" : run;
}

/** True only when the live process on the entry's pid is provably another one. */
export function holderPidReused(
  entry: Pick<AdmissionEntry, "pid"> & Partial<AdmissionEntry>,
): boolean {
  return processRun(entry.pid, entry.start) === "different";
}

function readHold(value: unknown): Pick<AdmissionEntry, "hold"> {
  if (!value || typeof value !== "object") return {};
  const { reason, since } = value as Record<string, unknown>;
  return (reason === "memory" || reason === "cpu") && typeof since === "string"
    ? { hold: { reason, since } }
    : {};
}

function readChild(value: unknown): Pick<AdmissionEntry, "child"> {
  if (!value || typeof value !== "object") return {};
  const { pid, start } = value as Record<string, unknown>;
  return typeof pid === "number"
    ? { child: { pid, ...(typeof start === "string" ? { start } : {}) } }
    : {};
}

/** The live entries, or none when the directory cannot be listed. For reports and estimates. */
function listReadable(...args: Parameters<typeof listLive>): LiveEntry[] {
  try {
    return listLive(...args);
  } catch {
    return [];
  }
}

/** Note that a processor hold on this resource reached its maximum. */
function startRest(config: AdmissionConfig): void {
  try {
    const value = { gave_up_at: new Date().toISOString() };
    writeWhole(join(config.dir, config.resource), REST_FILENAME, value);
  } catch {
    // the next job holds again, which is only slower
  }
}

/** Whether a processor hold on this resource reached its maximum within `restMs`. */
function resting(config: AdmissionConfig, restMs: number): boolean {
  try {
    const path = join(config.dir, config.resource, REST_FILENAME);
    const { gave_up_at } = JSON.parse(readFileSync(path, "utf8")) as { gave_up_at?: string };
    const age = Date.now() - Date.parse(gave_up_at ?? "");
    return age >= 0 && age < restMs;
  } catch {
    return false;
  }
}

/** How many slots a job may count on, given everyone it shares the resource with. */
function sharedCapacity(own: number, others: LiveEntry[]): number {
  return others.reduce((least, { entry }) => Math.min(least, entry.capacity ?? least), own);
}

function historyDirFor(config: Pick<AdmissionConfig, "dir" | "historyDir">): string | null {
  return config.historyDir !== undefined
    ? config.historyDir
    : resolveAdmissionHistoryDir(config.dir);
}

/** The agent session an entry names, for its history record. */
function sessionOf(entry: AdmissionEntry): Pick<AdmissionEntry, "instance_id" | "agent"> {
  return {
    ...(entry.instance_id ? { instance_id: entry.instance_id } : {}),
    ...(entry.agent ? { agent: entry.agent } : {}),
  };
}

/** Record an entry a participant pruned because its process died or it expired. */
function recordPruned(
  historyDir: string | null,
  resource: string,
  entry: AdmissionEntry,
  reason: PruneReason,
): void {
  if (!historyDir) return;
  const now = Date.now();
  const enqueuedMs = Date.parse(entry.created_at);
  const acquiredMs = entry.acquired_at ? Date.parse(entry.acquired_at) : Number.NaN;
  appendAdmissionHistory(historyDir, {
    v: ADMISSION_HISTORY_SCHEMA_VERSION,
    resource,
    label: entry.label,
    pid: entry.pid,
    ...sessionOf(entry),
    ...(entry.cwd ? { cwd: entry.cwd } : {}),
    ...(entry.capacity !== undefined ? { capacity: entry.capacity } : {}),
    outcome: reason,
    enqueued_at: entry.created_at,
    ...(entry.acquired_at ? { acquired_at: entry.acquired_at } : {}),
    ended_at: new Date(now).toISOString(),
    wait_ms: Number.isNaN(enqueuedMs)
      ? 0
      : Math.max(0, (Number.isNaN(acquiredMs) ? now : acquiredMs) - enqueuedMs),
    ...(Number.isNaN(acquiredMs) ? {} : { hold_ms: Math.max(0, now - acquiredMs) }),
    ...(entry.waited_behind?.length ? { waited_behind: entry.waited_behind } : {}),
  });
}

/** Wait, returning early when the signal aborts. */
function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolvePromise) => {
    if (signal?.aborted) return resolvePromise();
    const done = (): void => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolvePromise();
    };
    const timer = setTimeout(done, ms);
    signal?.addEventListener("abort", done);
  });
}

/** How long ago every job holding a slot on this machine started, in milliseconds. */
function startedAges(dir: string, ttlMs: number): number[] {
  const now = Date.now();
  return listAdmissionResources(dir).flatMap((resource) =>
    listReadable(join(dir, resource, "held"), ttlMs)
      .map(({ entry }) => now - Date.parse(entry.acquired_at ?? entry.created_at))
      .filter((age) => !Number.isNaN(age)),
  );
}

/**
 * Join the FIFO queue for one resource and resolve once a slot is held.
 * Throws AdmissionTimeoutError (with the holders snapshot) when no slot
 * frees within the timeout — the caller decides whether that is fatal.
 */
export async function acquireAdmission(
  config: AdmissionConfig,
  options: AdmissionAcquireOptions,
): Promise<AdmissionHandle> {
  if (!Number.isInteger(config.capacity) || config.capacity < 1) {
    throw new Error(`admission capacity must be a positive integer, got ${config.capacity}`);
  }
  // A queue that was used before has a directory for held entries. If it is
  // gone, somebody removed it, and live holders have yet to restore theirs.
  const emptied =
    existsSync(join(config.dir, config.resource, "lock")) && !existsSync(heldDir(config));
  ensureDirs(config);
  const pollMs = config.pollMs ?? DEFAULT_POLL_MS;
  const ttlMs = config.ttlMs ?? DEFAULT_TTL_MS;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const tickets = ticketsDir(config);
  const held = heldDir(config);

  const historyDir = historyDirFor(config);
  const onPrune = (entry: AdmissionEntry, reason: PruneReason): void =>
    recordPruned(historyDir, config.resource, entry, reason);
  const myEntry: AdmissionEntry = {
    pid: process.pid,
    label: options.label,
    created_at: new Date().toISOString(),
    cwd: process.cwd(),
    capacity: config.capacity,
    ...(options.owner ? { instance_id: options.owner.instance_id } : {}),
    ...(options.owner?.agent ? { agent: options.owner.agent } : {}),
    ...(options.jobDir ? { job_dir: options.jobDir } : {}),
  };
  const start = startToken(process.pid);
  if (start) myEntry.start = start;
  let waitedBehind: string[] | undefined;
  const settings = options.hold;
  const gate =
    settings?.memory || settings?.cpu ? new AdmissionHold(settings, options.holdSeam) : undefined;
  const restMs = settings?.cpu ? cpuRestMs(settings.cpu) : 0;
  const heldBack = (): Partial<AdmissionHistoryRecord> => ({
    ...(gate && gate.heldMs.memory >= 1
      ? { pressure_wait_ms: Math.round(gate.heldMs.memory) }
      : {}),
    ...(gate && gate.heldMs.cpu >= 1 ? { cpu_wait_ms: Math.round(gate.heldMs.cpu) } : {}),
  });
  // Behind every waiting ticket, also when the clock was set back since.
  const newest = listReadable(tickets, ttlMs, onPrune).at(-1)?.name ?? "";
  const stamp = Math.max(Date.now(), (nameStamp(newest) || 0) + 1);
  const myName = `${String(stamp).padStart(13, "0")}-${process.pid}-${randomUUID().slice(0, 8)}.json`;
  const heldName = `${HELD_PREFIX}${myName}`;
  writeEntry(tickets, myName, myEntry);

  const startedWaiting = Date.now();
  // Not Date.now(): a host that resets its clock mid-wait would end it early.
  const waitClock = performance.now();
  /** Record a ticket that left the queue without a slot. */
  const recordUnadmitted = (outcome: "timeout" | "cancelled"): void => {
    const endedAt = new Date();
    appendAdmissionHistory(historyDir, {
      v: ADMISSION_HISTORY_SCHEMA_VERSION,
      resource: config.resource,
      label: myEntry.label,
      pid: myEntry.pid,
      ...sessionOf(myEntry),
      ...(myEntry.cwd ? { cwd: myEntry.cwd } : {}),
      capacity: config.capacity,
      outcome,
      enqueued_at: myEntry.created_at,
      ended_at: endedAt.toISOString(),
      wait_ms: endedAt.getTime() - startedWaiting,
      ...(waitedBehind?.length ? { waited_behind: waitedBehind } : {}),
      ...heldBack(),
    });
  };
  const late = (): boolean => performance.now() - waitClock >= timeoutMs + (gate?.blockedMs ?? 0);
  /** Every path that looks again passes here, so none can wait for ever. */
  const lookAgain = async (ms: number, holders: LiveEntry[], cause?: unknown): Promise<void> => {
    if (late()) {
      recordUnadmitted("timeout");
      if (cause) throw cause;
      const entries = holders.map((holder) => holder.entry);
      throw new AdmissionTimeoutError(config.resource, timeoutMs, entries);
    }
    await sleep(ms, options.signal);
  };

  /** Without an entry of this job's own, left by a try that could not delete it. */
  const heldByOthers = (): LiveEntry[] =>
    listLive(held, ttlMs, onPrune).filter(({ name }) => name !== heldName);

  /** Take the slot if it is still free. Undefined when it is not, or the lock is busy. */
  const takeSlot = async (): Promise<Date | undefined> => {
    const lockDir = join(config.dir, config.resource, "lock");
    const giveUp = performance.now() + LOCK_WAIT_MS;
    let unlock = tryAdmissionLock(lockDir);
    while (!unlock) {
      if (performance.now() >= giveUp || options.signal?.aborted) return undefined;
      await sleep(LOCK_POLL_MS + Math.random() * LOCK_POLL_MS, options.signal);
      unlock = tryAdmissionLock(lockDir);
    }
    try {
      const ahead = listLive(tickets, ttlMs, onPrune);
      const myIndex = ahead.findIndex((ticket) => ticket.name === myName);
      ahead.length = Math.max(0, myIndex);
      const holders = heldByOthers();
      const room = sharedCapacity(config.capacity, [...ahead, ...holders]);
      if (myIndex === -1 || myIndex >= room - holders.length) return undefined;
      const acquiredAt = new Date();
      const { hold: _hold, ...entry } = myEntry;
      writeEntry(held, heldName, { ...entry, acquired_at: acquiredAt.toISOString() });
      // Only an older copy can have got in since the look above. If it sees
      // this entry it leaves; if it had settled before, this job has to wait.
      const settled = performance.now() + OLDER_COPY_MS;
      while (true) {
        const others = heldByOthers();
        if (others.length < room) break;
        if (others.every((other) => other.entry.acquired_at) || performance.now() >= settled) {
          removeEntry(join(held, heldName));
          return undefined;
        }
        await sleep(20);
      }
      delete myEntry.hold;
      myEntry.acquired_at = acquiredAt.toISOString();
      removeEntry(join(tickets, myName));
      return acquiredAt;
    } catch (error) {
      removeEntry(join(held, heldName));
      throw error;
    } finally {
      unlock();
    }
  };

  /** The slot is ours: look after the entry until it is released. */
  const hold = (acquiredAt: Date): AdmissionHandle => {
    const waitedMs = acquiredAt.getTime() - startedWaiting;
    let released = false;
    let written = true;
    const keep = (): void => {
      if (released || (written && existsSync(join(held, heldName)))) return;
      try {
        ensureDirs(config);
        writeEntry(held, heldName, myEntry);
        written = true;
      } catch {
        // no space or no directory; the timer tries again
      }
    };
    const keeper = setInterval(keep, HOLDER_CHECK_MS);
    keeper.unref();
    return {
      entry: heldName,
      waitedMs,
      setChild: (child) => {
        myEntry.child = child;
        written = false;
        keep();
      },
      release: (result?: AdmissionReleaseResult) => {
        if (released) return;
        released = true;
        clearInterval(keeper);
        removeEntry(join(held, heldName));
        const endedAt = new Date();
        appendAdmissionHistory(historyDir, {
          v: ADMISSION_HISTORY_SCHEMA_VERSION,
          resource: config.resource,
          label: myEntry.label,
          pid: myEntry.pid,
          ...sessionOf(myEntry),
          ...(myEntry.cwd ? { cwd: myEntry.cwd } : {}),
          capacity: config.capacity,
          outcome: "released",
          enqueued_at: myEntry.created_at,
          acquired_at: acquiredAt.toISOString(),
          ended_at: endedAt.toISOString(),
          wait_ms: waitedMs,
          hold_ms: endedAt.getTime() - acquiredAt.getTime(),
          ...(waitedBehind?.length ? { waited_behind: waitedBehind } : {}),
          ...heldBack(),
          ...(result?.exitCode !== undefined ? { exit_code: result.exitCode } : {}),
          ...(result?.signal !== undefined ? { signal: result.signal } : {}),
        });
      },
    };
  };

  let quietUntil = emptied ? performance.now() + QUIET_MS : 0;
  let holdersBefore: LiveEntry[] = [];
  try {
    while (true) {
      if (options.signal?.aborted) {
        recordUnadmitted("cancelled");
        throw new AdmissionAbortedError(config.resource);
      }
      let liveHeld: LiveEntry[];
      let liveTickets: LiveEntry[];
      try {
        // Somebody removed the queue's directories. Give live holders time to
        // put their entries back before believing that nobody holds a slot.
        if (ensureDirs(config)) quietUntil = performance.now() + QUIET_MS;
        liveHeld = heldByOthers();
        liveTickets = listLive(tickets, ttlMs, onPrune);
      } catch (error) {
        await lookAgain(pollMs, holdersBefore, error);
        continue;
      }
      holdersBefore = liveHeld;
      const myIndex = liveTickets.findIndex((ticket) => ticket.name === myName);
      if (myIndex === -1) {
        // Removed by something else. Its name keeps its place in line.
        let cause: unknown;
        try {
          writeEntry(tickets, myName, myEntry);
        } catch (error) {
          cause = error;
        }
        await lookAgain(pollMs, liveHeld, cause);
        continue;
      }
      // Callers can allow different capacities. Starting beside a holder or a
      // ticket in front needs room under that one's capacity as well.
      const ahead = liveTickets.slice(0, myIndex);
      const free = sharedCapacity(config.capacity, [...ahead, ...liveHeld]) - liveHeld.length;
      const quiet = performance.now() < quietUntil;
      let admit = myIndex < free && !quiet;
      let loadHold: HoldState | undefined;
      let nextLookMs = pollMs;
      if (gate) {
        if (free <= 0 || quiet) {
          gate.notBlocked();
        } else if (myIndex === 0) {
          // One job at a time leaves the front, so the next one's reading can
          // take this one into account.
          const check = await gate.check(
            () => startedAges(config.dir, ttlMs),
            restMs > 0 && resting(config, restMs),
          );
          if (options.signal?.aborted) continue;
          admit = check.start;
          loadHold = check.hold;
          if (!check.start) nextLookMs = Math.min(check.pollMs, config.pollMs ?? check.pollMs);
          if (check.cpuGaveUp && restMs > 0) startRest(config);
          if (check.gaveUp) options.onHoldLimit?.(check.gaveUp);
        } else if (!gate.exhausted()) {
          gate.blockedBehindFront();
          admit = false;
        } else {
          gate.notBlocked();
        }
      }
      if (admit) {
        let cause: unknown;
        try {
          const acquiredAt = await takeSlot();
          if (acquiredAt) return hold(acquiredAt);
        } catch (error) {
          cause = error;
        }
        await lookAgain(Math.min(pollMs, LOCK_WAIT_MS), liveHeld, cause);
        continue;
      }
      const holders = liveHeld.map((holderEntry) => holderEntry.entry);
      const queued = myIndex > 0 || free <= 0;
      if ((queued && waitedBehind === undefined) || loadHold?.reason !== myEntry.hold?.reason) {
        // Persist who this ticket waits behind, so the record survives even
        // if this process dies in the queue and a peer prunes the ticket.
        if (queued) waitedBehind ??= holders.map((holder) => holder.label);
        if (waitedBehind) myEntry.waited_behind = waitedBehind;
        if (loadHold) myEntry.hold = { reason: loadHold.reason, since: new Date().toISOString() };
        else delete myEntry.hold;
        try {
          writeEntry(tickets, myName, myEntry);
        } catch {
          // only the detail is lost; the ticket itself is checked every time
        }
      }
      // A high reading still being confirmed is not worth a message: it lasts
      // a few seconds and often ends in a start.
      if (queued || loadHold) {
        options.onWait?.({
          position: myIndex + 1,
          holders,
          ahead: ahead.map((ticket) => ticket.entry),
          ...(loadHold ? { hold: loadHold } : {}),
        });
      }
      // At the front with a slot free, only the load is in the way, and that
      // has a maximum of its own.
      if (free > 0 && myIndex === 0 && !quiet) {
        await sleep(nextLookMs, options.signal);
      } else {
        await lookAgain(nextLookMs, liveHeld);
      }
    }
  } finally {
    // On any exit without a slot, leave no ticket behind.
    removeEntry(join(tickets, myName));
  }
}

export interface AdmissionStatus {
  resource: string;
  capacity?: number;
  holders: AdmissionEntry[];
  waiters: AdmissionEntry[];
}

/** Snapshot the queue for one resource, pruning dead entries on the way. */
export function admissionStatus(
  config: Pick<AdmissionConfig, "dir" | "resource" | "ttlMs" | "historyDir">,
): AdmissionStatus {
  const ttlMs = config.ttlMs ?? DEFAULT_TTL_MS;
  const full: AdmissionConfig = { ...config, capacity: 1 };
  const historyDir = historyDirFor(config);
  const onPrune = (entry: AdmissionEntry, reason: PruneReason): void =>
    recordPruned(historyDir, config.resource, entry, reason);
  return {
    resource: config.resource,
    holders: listReadable(heldDir(full), ttlMs, onPrune).map((holderEntry) => holderEntry.entry),
    waiters: listReadable(ticketsDir(full), ttlMs, onPrune).map((ticket) => ticket.entry),
  };
}

/**
 * Base directory for admission queue state. The temp directory clears on
 * reboot, which is correct: stale queue state must not outlive the boot.
 * Override with HARNERY_ADMISSION_DIR. Host CLIs and harn commands must share
 * this helper so they join the same machine-wide queues.
 *
 * On POSIX the default is the literal /tmp, not os.tmpdir(): agent sandboxes
 * often set a private TMPDIR per session, and a queue under it would admit
 * every session on its own.
 */
export function admissionBaseDir(): string {
  return (
    coordEnv("ADMISSION_DIR") ??
    (process.platform === "win32" ? join(tmpdir(), "harnery-admission") : "/tmp/harnery-admission")
  );
}

/** Resources present under an admission base directory. */
export function listAdmissionResources(dir: string): string[] {
  try {
    return readdirSync(dir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort();
  } catch {
    return [];
  }
}
