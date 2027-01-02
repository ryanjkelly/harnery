// Machine-wide admission control for heavy jobs (browser QA matrices,
// production builds): a crash-safe FIFO slot queue with no daemon and no
// distributed-lock pretensions. State is plain files on one machine.
//
// Layout, per resource under a caller-supplied base directory:
//
//   <dir>/<resource>/tickets/<epoch_ms-13pad>-<pid>-<rand>.json   waiters
//   <dir>/<resource>/held/<same filename>.json                    holders
//
// Lexical filename order is enqueue order in BOTH directories. Admission is
// an atomic rename tickets/ → held/. A waiter may rename only when the live
// held count is under capacity AND its ticket is among the first
// (capacity − heldCount) live tickets, taking the smallest capacity among its
// own and those of the tickets in front. After renaming it re-lists held/: if
// live holders exceed capacity and its file is not among the capacity
// lexically-oldest, it renames itself back and rejoins the queue — the
// transient over-admission race self-corrects. Any participant prunes entries
// whose process is gone (dead PID, or a PID now used by another process). The
// TTL covers only entries whose process cannot be verified, so a job that
// queued for hours still keeps its slot for its whole run. Release unlinks the
// held file; process death leaves a dead-PID file for the next participant to
// prune.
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
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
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
  type HoldReason,
  type HoldSeam,
  type HoldState,
} from "./admission-hold.ts";
import { coordEnv } from "./env.ts";
import { processMayBeAlive } from "./process-alive.ts";
import { processDefunct, processRun, startToken } from "./process-identity.ts";
import { replaceFile } from "./replace-file.ts";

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
}

export interface AdmissionHandle {
  /** The held entry's filename (diagnostics). */
  entry: string;
  /** Milliseconds spent waiting in the queue. */
  waitedMs: number;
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

/** `label (agent-Name, pid N)`, naming the agent when the ticket records one. */
export function describeAdmissionHolder(holder: AdmissionEntry): string {
  const who = holder.agent ? `agent-${holder.agent}, ` : "";
  return `${holder.label || "(no label)"} (${who}pid ${holder.pid})`;
}

const DEFAULT_POLL_MS = 500;
const DEFAULT_TTL_MS = 6 * 60 * 60 * 1000;
const DEFAULT_TIMEOUT_MS = 20 * 60 * 1000;
/** An unparseable entry younger than this is left alone (it may be mid-write
 * by a non-atomic writer); older, it is torn garbage and gets pruned. */
const UNPARSEABLE_GRACE_MS = 60 * 1000;
/** How long to keep trying to hand back a slot taken in a race. */
const RETURN_WAIT_MS = 2_000;

/** Delete a queue entry. Windows can refuse for a moment while a peer reads it. */
function removeEntry(path: string): void {
  const deadline = performance.now() + RETURN_WAIT_MS;
  while (true) {
    try {
      unlinkSync(path);
      return;
    } catch (error) {
      // Anything but a busy file means a peer already pruned it.
      if (!isBusyFileError(error) || performance.now() >= deadline) return;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
    }
  }
}

function ticketsDir(config: AdmissionConfig): string {
  return join(config.dir, config.resource, "tickets");
}

function heldDir(config: AdmissionConfig): string {
  return join(config.dir, config.resource, "held");
}

function ensureDirs(config: AdmissionConfig): void {
  mkdirSync(ticketsDir(config), { recursive: true });
  mkdirSync(heldDir(config), { recursive: true });
}

function writeEntry(dir: string, name: string, entry: AdmissionEntry): void {
  const tmp = join(dir, `.${name}.${randomUUID().slice(0, 8)}.tmp`);
  writeFileSync(tmp, `${JSON.stringify(entry, null, 2)}\n`);
  replaceFile(tmp, join(dir, name));
}

/** Windows refuses these for a moment while another process has the file open. */
function isBusyFileError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return code === "EPERM" || code === "EACCES" || code === "EBUSY";
}

/** Move a ticket between directories. False when it is busy or gone; the caller looks again. */
function moveEntry(from: string, to: string): boolean {
  try {
    renameSync(from, to);
    return true;
  } catch (error) {
    if (isBusyFileError(error) || (error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

interface LiveEntry {
  name: string;
  entry: AdmissionEntry;
}

/** List live entries in lexical (= enqueue) order, pruning dead-PID, expired,
 * and torn files as a side effect. Every participant prunes, so a crashed
 * holder's slot frees as soon as anyone else looks. */
type PruneReason = Extract<AdmissionHistoryOutcome, "abandoned" | "expired">;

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
  } catch {
    return [];
  }
  const now = Date.now();
  const live: LiveEntry[] = [];
  for (const name of names) {
    const path = join(dir, name);
    let entry: AdmissionEntry | undefined;
    try {
      const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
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
    } catch (error) {
      // Only content that cannot be parsed is garbage. A file that cannot be
      // read right now is being moved or replaced by its owner.
      if (!(error instanceof SyntaxError)) continue;
    }
    if (!entry) {
      // Torn or foreign file: prune once it is clearly not mid-write. The
      // enqueue timestamp is the filename prefix, so age is known without
      // content.
      const stamp = Number.parseInt(name.slice(0, 13), 10);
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
    const run = processMayBeAlive(entry.pid) ? processRun(entry.pid, entry.start) : "different";
    const dead = run === "different" || processDefunct(entry.pid);
    if (dead || (run !== "same" && (Number.isNaN(age) || age > ttlMs))) {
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

function historyDirFor(config: Pick<AdmissionConfig, "dir" | "historyDir">): string | null {
  return config.historyDir !== undefined
    ? config.historyDir
    : resolveAdmissionHistoryDir(config.dir);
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
    listLive(join(dir, resource, "held"), ttlMs)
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
  };
  const start = startToken(process.pid);
  if (start) myEntry.start = start;
  let waitedBehind: string[] | undefined;
  const settings = options.hold;
  const gate =
    settings?.memory || settings?.cpu ? new AdmissionHold(settings, options.holdSeam) : undefined;
  const heldBack = (): Partial<AdmissionHistoryRecord> => ({
    ...(gate && gate.heldMs.memory >= 1
      ? { pressure_wait_ms: Math.round(gate.heldMs.memory) }
      : {}),
    ...(gate && gate.heldMs.cpu >= 1 ? { cpu_wait_ms: Math.round(gate.heldMs.cpu) } : {}),
  });
  const myName = `${String(Date.now()).padStart(13, "0")}-${process.pid}-${randomUUID().slice(0, 8)}.json`;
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
  try {
    while (true) {
      if (options.signal?.aborted) {
        recordUnadmitted("cancelled");
        throw new AdmissionAbortedError(config.resource);
      }
      const liveHeld = listLive(held, ttlMs, onPrune);
      const liveTickets = listLive(tickets, ttlMs, onPrune);
      const myIndex = liveTickets.findIndex((ticket) => ticket.name === myName);
      if (myIndex === -1) {
        // Pruned by a peer (should not happen while we are alive) or lost to
        // a race; re-enqueue at the back rather than failing the caller.
        writeEntry(tickets, myName, myEntry);
        await sleep(pollMs, options.signal);
        continue;
      }
      const free = config.capacity - liveHeld.length;
      // Callers can allow different capacities. Starting beside a ticket in
      // front means overtaking it unless its own capacity leaves room as well.
      const shared = liveTickets
        .slice(0, myIndex)
        .reduce((least, { entry }) => Math.min(least, entry.capacity ?? least), config.capacity);
      let admit = myIndex < shared - liveHeld.length;
      let hold: HoldState | undefined;
      let nextLookMs = pollMs;
      if (gate) {
        if (free <= 0) {
          gate.notBlocked();
        } else if (myIndex === 0) {
          // One job at a time leaves the front, so the next one's reading can
          // take this one into account.
          const check = await gate.check(() => startedAges(config.dir, ttlMs));
          if (options.signal?.aborted) continue;
          admit = check.start;
          hold = check.hold;
          if (!check.start) nextLookMs = Math.min(check.pollMs, config.pollMs ?? check.pollMs);
          if (check.gaveUp) options.onHoldLimit?.(check.gaveUp);
        } else if (!gate.exhausted()) {
          gate.blockedBehindFront();
          admit = false;
        }
      }
      if (admit) {
        if (!moveEntry(join(tickets, myName), join(held, myName))) {
          await sleep(pollMs, options.signal);
          continue;
        }
        // Verify: the rename can transiently over-admit when a slot freed
        // between two waiters' listings. Lexical order (= enqueue order)
        // decides who stays; the loser rejoins the queue with its original
        // priority because the filename keeps its enqueue timestamp.
        const heldNow = listLive(held, ttlMs, onPrune);
        if (heldNow.length > config.capacity) {
          const keepers = new Set(
            heldNow.slice(0, config.capacity).map((holderEntry) => holderEntry.name),
          );
          if (!keepers.has(myName)) {
            const back = performance.now() + RETURN_WAIT_MS;
            while (!moveEntry(join(held, myName), join(tickets, myName))) {
              if (performance.now() > back) break;
              await sleep(20);
            }
            await sleep(pollMs, options.signal);
            continue;
          }
        }
        const acquiredAt = new Date();
        delete myEntry.hold;
        writeEntry(held, myName, { ...myEntry, acquired_at: acquiredAt.toISOString() });
        const waitedMs = acquiredAt.getTime() - startedWaiting;
        let released = false;
        return {
          entry: myName,
          waitedMs,
          release: (result?: AdmissionReleaseResult) => {
            if (released) return;
            released = true;
            removeEntry(join(held, myName));
            const endedAt = new Date();
            appendAdmissionHistory(historyDir, {
              v: ADMISSION_HISTORY_SCHEMA_VERSION,
              resource: config.resource,
              label: myEntry.label,
              pid: myEntry.pid,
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
      }
      const holders = liveHeld.map((holderEntry) => holderEntry.entry);
      const queued = myIndex > 0 || free <= 0;
      if ((queued && waitedBehind === undefined) || hold?.reason !== myEntry.hold?.reason) {
        // Persist who this ticket waits behind, so the record survives even
        // if this process dies in the queue and a peer prunes the ticket.
        if (queued) waitedBehind ??= holders.map((holder) => holder.label);
        if (waitedBehind) myEntry.waited_behind = waitedBehind;
        if (hold) myEntry.hold = { reason: hold.reason, since: new Date().toISOString() };
        else delete myEntry.hold;
        writeEntry(tickets, myName, myEntry);
      }
      // A high reading still being confirmed is not worth a message: it lasts
      // a few seconds and often ends in a start.
      if (queued || hold) {
        options.onWait?.({
          position: myIndex + 1,
          holders,
          ahead: liveTickets.slice(0, myIndex).map((ticket) => ticket.entry),
          ...(hold ? { hold } : {}),
        });
      }
      if (
        !(free > 0 && myIndex === 0) &&
        performance.now() - waitClock >= timeoutMs + (gate?.blockedMs ?? 0)
      ) {
        recordUnadmitted("timeout");
        throw new AdmissionTimeoutError(config.resource, timeoutMs, holders);
      }
      await sleep(nextLookMs, options.signal);
    }
  } finally {
    // On any non-admitted exit (timeout, caller abort via throw), leave no
    // ticket behind. A successful acquire has already moved the file out.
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
    holders: listLive(heldDir(full), ttlMs, onPrune).map((holderEntry) => holderEntry.entry),
    waiters: listLive(ticketsDir(full), ttlMs, onPrune).map((ticket) => ticket.entry),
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
