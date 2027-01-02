// Durable job records: a small on-disk representation of "a job that outlives
// the client that launched it". A supervisor process owns the record; a client
// only reads it. A bridge drop, a closed terminal, or a killed client
// therefore interrupts the *view* of the job, never the job itself.
//
// Layout, under a caller-supplied base directory:
//
//   <base>/jobs/<job_id>/job.json      immutable description (argv, cwd, resource)
//   <base>/jobs/<job_id>/status.json   mutable state, rewritten atomically
//   <base>/jobs/<job_id>/job.log       merged child stdout + stderr, or only the
//                                      supervisor's notes when output is split
//   <base>/jobs/<job_id>/stdout.log    split output: the child's exact stdout
//   <base>/jobs/<job_id>/stderr.log    split output: the child's exact stderr
//   <base>/jobs/<job_id>/cancel.json   written by a client to ask for a stop
//
// Classification is fail-closed, mirroring qa-status: liveness is proven by the
// PID, never assumed from the status document. A non-terminal state whose PID
// is dead classifies as "dead", never as "running".
//
// Toolkit tier: this module must not import src/core (layering check).

import { randomUUID } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import type { CpuHoldConfig, MemoryHoldConfig } from "./admission-hold.ts";
import { processMayBeAlive } from "./process-alive.ts";
import { processDefunct, processRun } from "./process-identity.ts";
import { replaceFile } from "./replace-file.ts";

export const DURABLE_JOB_SCHEMA_VERSION = 1;

/** How often the supervisor rewrites status.json while a job runs. */
export const DURABLE_JOB_HEARTBEAT_MS = 15_000;

/** A running job whose heartbeat is older than this earns a staleness warning,
 * but stays "running" while its PID is alive. */
export const DURABLE_JOB_HEARTBEAT_STALE_MS = 120_000;

export const DURABLE_JOB_DOCUMENT_FILENAME = "job.json";
export const DURABLE_JOB_STATUS_FILENAME = "status.json";
export const DURABLE_JOB_LOG_FILENAME = "job.log";
export const DURABLE_JOB_STDOUT_FILENAME = "stdout.log";
export const DURABLE_JOB_STDERR_FILENAME = "stderr.log";
const DURABLE_JOB_CANCEL_FILENAME = "cancel.json";

/** A supervisor takes about a second to write its first status. Until then the
 * record names a launcher that may already be gone. */
export const DURABLE_JOB_LAUNCH_GRACE_MS = 30_000;

/** Split-output records older than this are removed once their job has ended. */
const DURABLE_JOB_KEEP_MS = 7 * 24 * 60 * 60 * 1000;

const JOBS_DIRNAME = "jobs";

/** States a supervisor writes. "completed" is the only terminal one. */
export type DurableJobState = "launching" | "queued" | "running" | "completed";

/** States a reader can observe. "dead" is derived, never written. */
export type DurableJobObservedState = DurableJobState | "dead";

const WRITTEN_STATES = new Set<string>(["launching", "queued", "running", "completed"]);

export interface DurableJobDocument {
  schema_version: number;
  job_id: string;
  /** Admission resource the job queues on. */
  resource: string;
  /** Concurrent holders allowed on that resource. */
  capacity: number;
  /** Human-readable description shown in listings. */
  label: string;
  /** Argument vector of the wrapped command; argv[0] is the executable. */
  argv: string[];
  /** Directory the wrapped command runs in. */
  cwd: string;
  created_at: string;
  /** Agent session that launched the job, resolved at launch time. */
  owner?: { instance_id: string; agent?: string };
  /**
   * Load limits checked at the front of the queue, as the foreground run does.
   * The client resolves them from the resource's project config at launch.
   */
  defer_on_pressure?: MemoryHoldConfig;
  defer_on_cpu?: CpuHoldConfig;
  /** `split` keeps stdout and stderr in separate files that an attached client replays. */
  output?: "split";
  /** Zone for the times in waiting messages, from the client's project. */
  time_zone?: string;
}

export interface DurableJobStatus {
  schema_version: number;
  job_id: string;
  /** PID of the supervisor, not of the wrapped command. */
  pid: number;
  state: DurableJobState;
  started_at: string;
  updated_at: string;
  /** Start token of that PID, so a reused PID cannot keep a dead job alive. */
  pid_start?: string;
  /** The wrapped command while it runs, for a cancel after the supervisor died. */
  child?: { pid: number; start?: string };
  /** Present while the supervisor waits for an admission slot. */
  queue?: DurableJobQueue;
  exit_code?: number | null;
  signal?: string | null;
  /** Why the job ended, when it was not the command's own doing. */
  ended_by?: DurableJobEnd;
}

export interface DurableJobQueue {
  resource: string;
  waiting_since: string;
  /** What the job waits for, in a sentence a client can show. */
  message?: string;
}

/**
 * - `cancelled`: a client asked for it, or Ctrl-C.
 * - `queue-timeout`: no slot freed in time; the command never ran.
 * - `spawn-error`: the command could not be started.
 */
export type DurableJobEnd = "cancelled" | "queue-timeout" | "spawn-error";

export interface DurableJobReport {
  state: DurableJobObservedState;
  /** The job reached "completed"; exit_code and signal are final. */
  terminal: boolean;
  job_id: string | null;
  pid: number | null;
  resource: string | null;
  label: string | null;
  argv: string[] | null;
  exit_code: number | null;
  signal: string | null;
  created_at: string | null;
  started_at: string | null;
  updated_at: string | null;
  /** now minus status.updated_at; null without a parseable heartbeat. */
  heartbeat_age_ms: number | null;
  queue?: DurableJobQueue;
  child?: { pid: number; start?: string };
  ended_by?: DurableJobEnd;
  job_dir: string;
  log_path: string;
  warnings: string[];
}

export interface DurableJobDeps {
  /** PID liveness probe (injectable for tests). Default: signal 0 plus the start token. */
  pidAlive?: (pid: number, start?: string) => boolean;
  /** Evaluation instant in epoch milliseconds. Default: Date.now(). */
  now?: () => number;
}

export type DurableJobClassification =
  | { ok: true; report: DurableJobReport }
  | { ok: false; error: string };

export interface DurableJobListEntry {
  job_id: string;
  job_dir: string;
  created_at: string | null;
  document: DurableJobDocument | null;
  report: DurableJobReport | null;
  /** Set when the directory exists but its status document is unusable. */
  error?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Directory holding every job record under a base directory. */
export function jobsRoot(base: string): string {
  return join(resolve(base), JOBS_DIRNAME);
}

/** Directory of one job record. Does not create it. */
export function jobDirFor(base: string, jobId: string): string {
  return join(jobsRoot(base), jobId);
}

/** Create (idempotently) the directory for one job and return its path. Only
 * its owner can read it, because the record keeps the command and its output. */
export function createJobDir(base: string, jobId: string): string {
  const dir = jobDirFor(base, jobId);
  mkdirSync(dir, { recursive: true });
  chmodSync(dir, 0o700);
  return dir;
}

/** Ask a job's supervisor to stop it. The supervisor polls for the request. */
export function requestJobCancel(jobDir: string, by: string): void {
  writeAtomic(
    join(resolve(jobDir), DURABLE_JOB_CANCEL_FILENAME),
    `${JSON.stringify({ requested_at: new Date().toISOString(), by }, null, 2)}\n`,
  );
}

export function jobCancelRequested(jobDir: string): boolean {
  return existsSync(join(resolve(jobDir), DURABLE_JOB_CANCEL_FILENAME));
}

/**
 * Remove ended split-output records past their keep time. Their output already
 * went to the client, and nothing else clears them on a machine that rarely
 * reboots. Merged-log jobs are kept: the record may be the only copy.
 */
export function pruneJobs(base: string, now: number = Date.now()): void {
  for (const { job_dir, document, report } of listJobs(base)) {
    const ended = Date.parse(report?.updated_at ?? "");
    if (document?.output !== "split" || !report?.terminal) continue;
    if (!(now - ended > DURABLE_JOB_KEEP_MS)) continue;
    try {
      rmSync(job_dir, { recursive: true, force: true });
    } catch {
      // in use or already gone; the next launch tries again
    }
  }
}

export function jobLogPath(jobDir: string): string {
  return join(resolve(jobDir), DURABLE_JOB_LOG_FILENAME);
}

function writeAtomic(path: string, body: string): void {
  const tmp = `${path}.${randomUUID().slice(0, 8)}.tmp`;
  writeFileSync(tmp, body);
  replaceFile(tmp, path);
}

/** Write the immutable job description. */
export function writeJobDocument(jobDir: string, document: DurableJobDocument): void {
  writeAtomic(
    join(resolve(jobDir), DURABLE_JOB_DOCUMENT_FILENAME),
    `${JSON.stringify(document, null, 2)}\n`,
  );
}

/** Replace the status document atomically, so a reader never sees a torn file. */
export function writeJobStatus(jobDir: string, status: DurableJobStatus): void {
  writeAtomic(
    join(resolve(jobDir), DURABLE_JOB_STATUS_FILENAME),
    `${JSON.stringify(status, null, 2)}\n`,
  );
}

function readJson(path: string): unknown {
  return JSON.parse(readFileSync(path, "utf8"));
}

/** Read the job description, or null when it is missing or unusable. */
export function readJobDocument(jobDir: string): DurableJobDocument | null {
  const path = join(resolve(jobDir), DURABLE_JOB_DOCUMENT_FILENAME);
  let parsed: unknown;
  try {
    parsed = readJson(path);
  } catch {
    return null;
  }
  if (!isRecord(parsed)) return null;
  if (typeof parsed.job_id !== "string") return null;
  return {
    schema_version:
      typeof parsed.schema_version === "number"
        ? parsed.schema_version
        : DURABLE_JOB_SCHEMA_VERSION,
    job_id: parsed.job_id,
    resource: typeof parsed.resource === "string" ? parsed.resource : "",
    capacity: typeof parsed.capacity === "number" ? parsed.capacity : 1,
    label: typeof parsed.label === "string" ? parsed.label : "",
    argv: Array.isArray(parsed.argv)
      ? parsed.argv.filter((a): a is string => typeof a === "string")
      : [],
    cwd: typeof parsed.cwd === "string" ? parsed.cwd : "",
    created_at: typeof parsed.created_at === "string" ? parsed.created_at : "",
    ...readDeferOnPressure(parsed.defer_on_pressure),
    ...readDeferOnCpu(parsed.defer_on_cpu),
    ...(parsed.output === "split" ? { output: "split" as const } : {}),
    ...(typeof parsed.time_zone === "string" ? { time_zone: parsed.time_zone } : {}),
    ...readOwner(parsed.owner),
  };
}

function readOwner(value: unknown): Pick<DurableJobDocument, "owner"> {
  if (!isRecord(value) || typeof value.instance_id !== "string") return {};
  return {
    owner: {
      instance_id: value.instance_id,
      ...(typeof value.agent === "string" ? { agent: value.agent } : {}),
    },
  };
}

function readDeferOnPressure(value: unknown): Pick<DurableJobDocument, "defer_on_pressure"> {
  if (!isRecord(value)) return {};
  const threshold = value.psi_full_avg10;
  const maxWait = value.max_wait_seconds;
  return typeof threshold === "number" && typeof maxWait === "number" && maxWait > 0
    ? { defer_on_pressure: { psi_full_avg10: threshold, max_wait_seconds: maxWait } }
    : {};
}

function readDeferOnCpu(value: unknown): Pick<DurableJobDocument, "defer_on_cpu"> {
  if (!isRecord(value)) return {};
  const { runnable_per_cpu, max_wait_seconds } = value;
  if (typeof runnable_per_cpu !== "number" || typeof max_wait_seconds !== "number") return {};
  const optional = (key: "release_per_cpu" | "sustained_seconds" | "settle_seconds") =>
    typeof value[key] === "number" ? { [key]: value[key] } : {};
  return {
    defer_on_cpu: {
      runnable_per_cpu,
      max_wait_seconds,
      ...optional("release_per_cpu"),
      ...optional("sustained_seconds"),
      ...optional("settle_seconds"),
    },
  };
}

function readChild(value: unknown): Pick<DurableJobStatus, "child"> {
  if (!isRecord(value) || typeof value.pid !== "number") return {};
  return {
    child: {
      pid: value.pid,
      ...(typeof value.start === "string" ? { start: value.start } : {}),
    },
  };
}

function readEnd(value: unknown): Pick<DurableJobStatus, "ended_by"> {
  return value === "cancelled" || value === "queue-timeout" || value === "spawn-error"
    ? { ended_by: value }
    : {};
}

/** Read the status document, or null when it is missing or unusable. */
export function readJobStatus(jobDir: string): DurableJobStatus | null {
  const path = join(resolve(jobDir), DURABLE_JOB_STATUS_FILENAME);
  let parsed: unknown;
  try {
    parsed = readJson(path);
  } catch {
    return null;
  }
  if (!isRecord(parsed)) return null;
  if (typeof parsed.job_id !== "string") return null;
  if (typeof parsed.state !== "string" || !WRITTEN_STATES.has(parsed.state)) return null;
  const queue = parsed.queue;
  return {
    schema_version:
      typeof parsed.schema_version === "number"
        ? parsed.schema_version
        : DURABLE_JOB_SCHEMA_VERSION,
    job_id: parsed.job_id,
    pid: typeof parsed.pid === "number" ? parsed.pid : 0,
    state: parsed.state as DurableJobState,
    started_at: typeof parsed.started_at === "string" ? parsed.started_at : "",
    updated_at: typeof parsed.updated_at === "string" ? parsed.updated_at : "",
    ...(isRecord(queue) &&
    typeof queue.resource === "string" &&
    typeof queue.waiting_since === "string"
      ? {
          queue: {
            resource: queue.resource,
            waiting_since: queue.waiting_since,
            ...(typeof queue.message === "string" ? { message: queue.message } : {}),
          },
        }
      : {}),
    ...(typeof parsed.pid_start === "string" ? { pid_start: parsed.pid_start } : {}),
    ...readChild(parsed.child),
    ...readEnd(parsed.ended_by),
    ...(typeof parsed.exit_code === "number" || parsed.exit_code === null
      ? { exit_code: parsed.exit_code as number | null }
      : {}),
    ...(typeof parsed.signal === "string" || parsed.signal === null
      ? { signal: parsed.signal as string | null }
      : {}),
  };
}

/** Whether the run that recorded this pid and start token still exists. */
export function recordedProcessAlive(pid: number, start?: string): boolean {
  return processMayBeAlive(pid) && processRun(pid, start) !== "different" && !processDefunct(pid);
}

/**
 * Classify one job directory, fail-closed. "completed" is terminal and carries
 * the wrapped command's exit code. Any other written state is trusted only
 * while the supervisor PID is alive; otherwise the job is "dead" — the record
 * outlived the process that owned it.
 */
export function classifyJob(jobDir: string, deps: DurableJobDeps = {}): DurableJobClassification {
  const first = classifyOnce(jobDir, deps);
  // A supervisor can write its last record and exit between the read and the
  // liveness check, which looks like a death. The record then has the answer.
  return first.ok && first.report.state === "dead" ? classifyOnce(jobDir, deps) : first;
}

function classifyOnce(jobDir: string, deps: DurableJobDeps): DurableJobClassification {
  const isAlive = deps.pidAlive ?? recordedProcessAlive;
  const nowMs = deps.now ? deps.now() : Date.now();
  const abs = resolve(jobDir);
  if (!existsSync(abs)) return { ok: false, error: `no such job directory: ${abs}` };

  const statusPath = join(abs, DURABLE_JOB_STATUS_FILENAME);
  if (!existsSync(statusPath)) {
    return {
      ok: false,
      error: `${abs} carries no ${DURABLE_JOB_STATUS_FILENAME}: not a job directory`,
    };
  }
  const status = readJobStatus(abs);
  if (!status) {
    return { ok: false, error: `${statusPath} is not a readable job status document` };
  }
  const document = readJobDocument(abs);

  let heartbeatAgeMs: number | null = null;
  const updatedMs = Date.parse(status.updated_at);
  if (!Number.isNaN(updatedMs)) heartbeatAgeMs = Math.max(0, nowMs - updatedMs);

  const base = {
    job_id: status.job_id,
    pid: status.pid > 0 ? status.pid : null,
    resource: document?.resource ?? null,
    label: document?.label ?? null,
    argv: document?.argv ?? null,
    created_at: document?.created_at ?? null,
    started_at: status.started_at || null,
    updated_at: status.updated_at || null,
    heartbeat_age_ms: heartbeatAgeMs,
    job_dir: abs,
    log_path: jobLogPath(abs),
    ...(status.child ? { child: status.child } : {}),
  };

  if (status.state === "completed") {
    return {
      ok: true,
      report: {
        ...base,
        state: "completed",
        terminal: true,
        exit_code: status.exit_code ?? null,
        signal: status.signal ?? null,
        ...(status.ended_by ? { ended_by: status.ended_by } : {}),
        warnings: [],
      },
    };
  }

  const starting =
    status.state === "launching" &&
    heartbeatAgeMs !== null &&
    heartbeatAgeMs < DURABLE_JOB_LAUNCH_GRACE_MS;
  if (!starting && !(status.pid > 0 && isAlive(status.pid, status.pid_start))) {
    return {
      ok: true,
      report: {
        ...base,
        state: "dead",
        terminal: false,
        exit_code: null,
        signal: null,
        ...(status.queue ? { queue: status.queue } : {}),
        warnings: [],
      },
    };
  }

  const warnings: string[] = [];
  if (
    status.state === "running" &&
    heartbeatAgeMs !== null &&
    heartbeatAgeMs > DURABLE_JOB_HEARTBEAT_STALE_MS
  ) {
    warnings.push(
      `heartbeat stale: last update ${Math.round(heartbeatAgeMs / 1000)}s ago ` +
        `(threshold ${DURABLE_JOB_HEARTBEAT_STALE_MS / 1000}s), but pid ${status.pid} is alive`,
    );
  }
  return {
    ok: true,
    report: {
      ...base,
      state: status.state,
      terminal: false,
      exit_code: null,
      signal: null,
      ...(status.queue ? { queue: status.queue } : {}),
      warnings,
    },
  };
}

/**
 * Every job record under a base directory, newest first. Ordering keys on the
 * description's created_at, falling back to the status document's started_at,
 * then to the directory name, so a record missing its description still lists.
 */
export function listJobs(base: string, deps: DurableJobDeps = {}): DurableJobListEntry[] {
  const root = jobsRoot(base);
  let names: string[];
  try {
    names = readdirSync(root, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name);
  } catch {
    return [];
  }
  const entries: { entry: DurableJobListEntry; sortKey: number }[] = [];
  for (const name of names) {
    const dir = join(root, name);
    const document = readJobDocument(dir);
    const classified = classifyJob(dir, deps);
    const createdAt =
      document?.created_at || (classified.ok ? classified.report.started_at : null) || null;
    const parsed = createdAt !== null ? Date.parse(createdAt) : Number.NaN;
    entries.push({
      entry: {
        job_id: document?.job_id ?? name,
        job_dir: dir,
        created_at: createdAt,
        document,
        report: classified.ok ? classified.report : null,
        ...(classified.ok ? {} : { error: classified.error }),
      },
      sortKey: Number.isNaN(parsed) ? 0 : parsed,
    });
  }
  entries.sort((a, b) => {
    if (b.sortKey !== a.sortKey) return b.sortKey - a.sortKey;
    return b.entry.job_id.localeCompare(a.entry.job_id);
  });
  return entries.map((item) => item.entry);
}

/** Describe a job's outcome as a process exit code: the wrapped command's own
 * code, 1 when it died on a signal, 4 when the record is dead. */
export function jobExitCode(report: DurableJobReport): number {
  if (report.state === "dead") return 4;
  if (!report.terminal) return 5;
  if (report.signal !== null) return 1;
  return report.exit_code ?? 1;
}

/**
 * The exit code an attached client returns: what the command itself would
 * have given its caller, and a fixed code where it never got that far.
 */
export function attachedExitCode(
  report: DurableJobReport,
  signals: Record<string, number>,
): number {
  if (!report.terminal) return 6;
  if (report.ended_by === "cancelled") return 130;
  if (report.ended_by === "queue-timeout") return 4;
  if (report.signal !== null) return 128 + (signals[report.signal] ?? 0);
  return report.exit_code ?? 1;
}

/** Format a duration the way the status commands do. */
export function formatJobAge(ms: number): string {
  const totalSeconds = Math.max(0, Math.round(ms / 1000));
  if (totalSeconds < 60) return `${totalSeconds}s`;
  const minutes = Math.floor(totalSeconds / 60);
  if (minutes < 60) return `${minutes}m ${totalSeconds % 60}s`;
  const hours = Math.floor(minutes / 60);
  return `${hours}h ${minutes % 60}m`;
}
