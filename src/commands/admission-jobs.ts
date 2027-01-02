// The job half of `admission`: jobs that outlive the client that started them.
//
// The client mints a job record and launches a supervisor that no longer
// depends on it. The supervisor queues for the slot, runs the command, and
// writes the terminal record. A client that stays attached only copies the
// job's output files and waits for that record, so stopping the client stops
// nothing.

import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { closeSync, openSync, readSync, writeFileSync, writeSync } from "node:fs";
import { constants } from "node:os";
import { join, resolve } from "node:path";
import type { EmitContext } from "../commander.ts";
import {
  type AgentIdentity,
  agentLabel,
  resolveAgentIdentity,
} from "../core/agents/git-activity.ts";
import { resolveTimeZone } from "../core/config.ts";
import { findCoordRoot } from "../core/hooks/resolve/coord-root.ts";
import {
  AdmissionAbortedError,
  type AdmissionHandle,
  AdmissionTimeoutError,
  acquireAdmission,
  admissionBaseDir,
} from "../lib/admission.ts";
import type { AdmissionReleaseResult } from "../lib/admission-history.ts";
import { describeHoldLimit, WaitAnnouncer } from "../lib/admission-wait-message.ts";
import {
  attachedExitCode,
  classifyJob,
  createJobDir,
  DURABLE_JOB_HEARTBEAT_MS,
  DURABLE_JOB_LOG_FILENAME,
  DURABLE_JOB_SCHEMA_VERSION,
  DURABLE_JOB_STDERR_FILENAME,
  DURABLE_JOB_STDOUT_FILENAME,
  type DurableJobDocument,
  type DurableJobReport,
  type DurableJobStatus,
  jobCancelRequested,
  pruneJobs,
  readJobDocument,
  recordedProcessAlive,
  requestJobCancel,
  writeJobDocument,
  writeJobStatus,
} from "../lib/durable-job.ts";
import { coordEnv } from "../lib/env.ts";
import { LOG_FLAGS, launchSurvivor } from "../lib/job-launch.ts";
import { startToken } from "../lib/process-identity.ts";

/**
 * Resources this process tree already holds, set on every child that
 * `admission run` starts. A nested run on one of them runs directly.
 */
export const HELD_ENV = "HARNERY_ADMISSION_HELD";
const JOB_DIR_ENV = "HARNERY_JOB_DIR";

/** Time between a polite stop and a forced one. */
const STOP_GRACE_MS = 10_000;
const CANCEL_POLL_MS = 250;
/** How long `cancel` waits for the job to be gone. */
const CANCEL_WAIT_MS = 30_000;

export function heldResources(): string[] {
  return (coordEnv("ADMISSION_HELD") ?? "")
    .split(",")
    .map((name) => name.trim())
    .filter(Boolean);
}

/**
 * Root for durable job records. A sibling of the admission queue root rather
 * than a child of it, so job directories are never mistaken for admission
 * resources by anything listing that directory.
 */
export function jobsBaseDir(): string {
  return coordEnv("JOBS_DIR") ?? `${admissionBaseDir()}-jobs`;
}

/** The agent session running this command, when coordination can tell. */
export function callerIdentity(projectRoot?: string): AgentIdentity | undefined {
  try {
    const root = projectRoot ?? findCoordRoot();
    return (root ? resolveAgentIdentity(root) : null) ?? undefined;
  } catch {
    return undefined;
  }
}

export function describeError(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Hosts keep an exit code of their own, and an emitted error sets it to 1. */
export function setExit(emit: EmitContext, code: number): void {
  emit.setExitCode(code);
  process.exitCode = code;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolvePromise) => setTimeout(resolvePromise, ms));
}

function nowIso(): string {
  return new Date().toISOString();
}

// ---------------------------------------------------------------------------
// Launch
// ---------------------------------------------------------------------------

export type JobRequest = Pick<
  DurableJobDocument,
  "resource" | "capacity" | "label" | "argv" | "defer_on_pressure" | "defer_on_cpu" | "output"
> & { timeoutMinutes: number; projectRoot?: string };

export interface LaunchedJob {
  jobId: string;
  jobDir: string;
  pid: number;
}

/** Record a job and start its supervisor. Undefined after reporting why it could not. */
export async function launchJob(
  emit: EmitContext,
  { timeoutMinutes, projectRoot, ...request }: JobRequest,
): Promise<LaunchedJob | undefined> {
  const cliScript = process.argv[1];
  if (!cliScript) {
    emit.error({
      code: "admission_no_cli_script",
      message: "cannot resolve the host CLI script path to launch a job supervisor",
    });
    setExit(emit, 1);
    return undefined;
  }
  const jobId = randomUUID();
  const base = jobsBaseDir();
  let jobDir: string;
  try {
    pruneJobs(base);
    jobDir = createJobDir(base, jobId);
    const owner = callerIdentity(projectRoot);
    writeJobDocument(jobDir, {
      schema_version: DURABLE_JOB_SCHEMA_VERSION,
      job_id: jobId,
      ...request,
      cwd: process.cwd(),
      created_at: nowIso(),
      ...(owner ? { owner } : {}),
      time_zone: resolveTimeZone(projectRoot),
    });
    if (request.output === "split") {
      writeFileSync(join(jobDir, DURABLE_JOB_STDOUT_FILENAME), "");
      writeFileSync(join(jobDir, DURABLE_JOB_STDERR_FILENAME), "");
    }
    const startedAt = nowIso();
    writeJobStatus(jobDir, {
      schema_version: DURABLE_JOB_SCHEMA_VERSION,
      job_id: jobId,
      pid: process.pid,
      state: "launching",
      started_at: startedAt,
      updated_at: startedAt,
    });
  } catch (err: unknown) {
    emit.error({
      code: "admission_job_setup_failed",
      message: `cannot create a job record under ${base}: ${describeError(err)}`,
    });
    setExit(emit, 1);
    return undefined;
  }
  try {
    const supervisor = [process.execPath, cliScript, "admission", "supervise"];
    const pid = await launchSurvivor(
      [...supervisor, "--job-dir", jobDir, "--timeout", String(timeoutMinutes)],
      join(jobDir, DURABLE_JOB_LOG_FILENAME),
      `harnery-job-${jobId}`,
    );
    return { jobId, jobDir, pid };
  } catch (err: unknown) {
    emit.error({
      code: "admission_supervisor_spawn_failed",
      message: `cannot launch the job supervisor: ${describeError(err)}`,
    });
    setExit(emit, 1);
    return undefined;
  }
}

// ---------------------------------------------------------------------------
// Supervise
// ---------------------------------------------------------------------------

/** Signal a process group; false when nothing in it can be signalled any more. */
function signalGroup(pid: number, signal: NodeJS.Signals | 0): boolean {
  try {
    process.kill(-pid, signal);
    return true;
  } catch {
    return false;
  }
}

/**
 * Windows pids of everything a Git Bash process started. Its runtime replaces
 * processes as it starts programs, which breaks the parent links Windows keeps
 * and hides most of the tree from taskkill. Its own `ps` still knows them.
 */
function gitBashTree(pid: number, bash: string): number[] {
  const listing = spawnSync(bash, ["-c", "/usr/bin/ps -e"], {
    windowsHide: true,
    encoding: "utf8",
    timeout: 5_000,
  });
  const rows = (listing.stdout ?? "").split("\n").flatMap((line) => {
    const [, id, parent, group, windows] =
      /^[A-Z]?\s*(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s/.exec(line) ?? [];
    return id ? [{ id, parent, group, windows: Number(windows) }] : [];
  });
  const found = new Set(rows.filter((row) => row.windows === pid));
  // A Set visits members added while it is walked, so this follows the whole tree.
  for (const member of found) {
    for (const row of rows) {
      if (row.parent === member.id || row.group === member.group) found.add(row);
    }
  }
  return [...found].map((row) => row.windows);
}

/** Stop a command and everything it started: politely, then by force. */
async function stopTree(pid: number, executable: string): Promise<void> {
  if (process.platform === "win32") {
    // System32 has a bash.exe too, which starts a Linux guest.
    const bash = /[\\/]bash(\.exe)?$/i.test(executable) && !/system32/i.test(executable);
    const pids = new Set([pid, ...(bash ? gitBashTree(pid, executable) : [])]);
    // Windows has no polite request that a console program would receive.
    const targets = [...pids].flatMap((each) => ["/PID", String(each)]);
    spawnSync("taskkill", [...targets, "/T", "/F"], { windowsHide: true, stdio: "ignore" });
    return;
  }
  const deadline = performance.now() + STOP_GRACE_MS;
  signalGroup(pid, "SIGTERM");
  while (signalGroup(pid, 0)) {
    if (performance.now() >= deadline) {
      signalGroup(pid, "SIGKILL");
      return;
    }
    await sleep(50);
  }
}

export interface SuperviseOptions {
  jobDir: string;
  timeout?: string;
}

/**
 * Own one job record end to end: queue for the slot, run the command with its
 * output on disk, then write the terminal record. Exported for tests, which
 * drive it in-process against a temporary job directory.
 */
export async function superviseJob(emit: EmitContext, opts: SuperviseOptions): Promise<void> {
  const jobDir = resolve(opts.jobDir);
  const job = readJobDocument(jobDir);
  if (!job || job.argv.length === 0) {
    emit.error({
      code: "admission_job_document_unreadable",
      message: `${jobDir} carries no usable job document`,
    });
    setExit(emit, 1);
    return;
  }
  const minutes = Number(opts.timeout ?? 60);
  const startedAt = nowIso();
  const pidStart = startToken(process.pid);
  const base: DurableJobStatus = {
    schema_version: DURABLE_JOB_SCHEMA_VERSION,
    job_id: job.job_id,
    pid: process.pid,
    ...(pidStart ? { pid_start: pidStart } : {}),
    state: "queued",
    started_at: startedAt,
    updated_at: startedAt,
  };
  let status: DurableJobStatus = {
    ...base,
    queue: { resource: job.resource, waiting_since: startedAt },
  };
  const save = (next: DurableJobStatus): void => {
    status = { ...next, updated_at: nowIso() };
    writeJobStatus(jobDir, status);
  };
  save(status);

  let cancelled = false;
  let stopSignal: NodeJS.Signals | undefined;
  let child: ChildProcess | undefined;
  let stopping: Promise<void> | undefined;
  const queueAbort = new AbortController();
  const stop = (): void => {
    queueAbort.abort();
    if (child?.pid && child.exitCode === null && child.signalCode === null) {
      stopping ??= stopTree(child.pid, job.argv[0] as string);
    }
  };
  const onSignal = (signal: NodeJS.Signals): void => {
    stopSignal ??= signal;
    stop();
  };
  const signals: NodeJS.Signals[] = ["SIGTERM", "SIGINT", "SIGHUP"];
  for (const signal of signals) process.on(signal, onSignal);
  const cancelWatch = setInterval(() => {
    if (!cancelled && jobCancelRequested(jobDir)) {
      cancelled = true;
      stop();
    }
  }, CANCEL_POLL_MS);
  // The heartbeat is what lets a reader tell a wedged supervisor from a busy
  // one; a dead supervisor stops writing and the record classifies as dead.
  const heartbeat = setInterval(() => {
    try {
      save(status);
    } catch {
      // a full disk must not end the job; the next beat tries again
    }
  }, DURABLE_JOB_HEARTBEAT_MS);

  const finish = (end: Partial<DurableJobStatus>, exitCode: number): void => {
    clearInterval(heartbeat);
    save({
      ...base,
      state: "completed",
      exit_code: null,
      signal: null,
      ...end,
      ...(cancelled ? { ended_by: "cancelled" as const } : {}),
    });
    setExit(emit, exitCode);
  };

  let handle: AdmissionHandle | undefined;
  let outFd: number | undefined;
  let errFd: number | undefined;
  try {
    const say = (message: string): void => {
      emit.log(message, "info");
      const queue = { resource: job.resource, waiting_since: startedAt, message };
      save({ ...status, queue });
    };
    const announcer = new WaitAnnouncer(job.resource, job.time_zone ?? resolveTimeZone(), say);
    try {
      handle = await acquireAdmission(
        { dir: admissionBaseDir(), resource: job.resource, capacity: job.capacity },
        {
          label: job.label,
          ...(job.owner ? { owner: job.owner } : {}),
          timeoutMs: (Number.isFinite(minutes) && minutes > 0 ? minutes : 60) * 60_000,
          hold: {
            ...(job.defer_on_pressure ? { memory: job.defer_on_pressure } : {}),
            ...(job.defer_on_cpu ? { cpu: job.defer_on_cpu } : {}),
          },
          onWait: (info) => announcer.update(info),
          onHoldLimit: (hold) => say(describeHoldLimit(hold)),
          signal: queueAbort.signal,
        },
      );
    } catch (err: unknown) {
      if (err instanceof AdmissionAbortedError) {
        finish({ signal: stopSignal ?? null }, 1);
        return;
      }
      if (err instanceof AdmissionTimeoutError) {
        emit.error({ code: "admission_timeout", message: err.message });
        finish({ exit_code: 4, ended_by: "queue-timeout" }, 4);
        return;
      }
      finish({ exit_code: 1 }, 1);
      throw err;
    }

    const split = job.output === "split";
    const open = (name: string): number => openSync(join(jobDir, name), LOG_FLAGS);
    // On Windows the combined log has one handle, which is already our stdout.
    const ours = !split && process.platform === "win32";
    const out = ours ? 1 : open(split ? DURABLE_JOB_STDOUT_FILENAME : DURABLE_JOB_LOG_FILENAME);
    if (!ours) outFd = out;
    const err = split ? open(DURABLE_JOB_STDERR_FILENAME) : out;
    if (split) errFd = err;

    const [executable, ...childArgs] = job.argv;
    const result: AdmissionReleaseResult = {};
    let end: Partial<DurableJobStatus>;
    let exitCode: number;
    try {
      const outcome = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
        (resolvePromise, rejectPromise) => {
          const started = spawn(executable as string, childArgs, {
            windowsHide: true,
            // A process group of its own, so a cancel reaches everything it starts.
            detached: process.platform !== "win32",
            stdio: ["ignore", out, err],
            shell: false,
            env: {
              ...process.env,
              [HELD_ENV]: [...heldResources(), job.resource].join(","),
              [JOB_DIR_ENV]: jobDir,
            },
            ...(job.cwd ? { cwd: job.cwd } : {}),
          });
          child = started;
          started.on("error", rejectPromise);
          started.on("exit", (code, signal) => resolvePromise({ code, signal }));
          if (started.pid === undefined) return;
          const start = startToken(started.pid);
          save({
            ...base,
            state: "running",
            child: { pid: started.pid, ...(start ? { start } : {}) },
          });
          // A stop that arrived while the command was starting.
          if (queueAbort.signal.aborted) stop();
        },
      );
      await stopping;
      result.exitCode = outcome.code;
      result.signal = outcome.signal;
      end = { exit_code: outcome.code, signal: outcome.signal };
      exitCode = outcome.signal !== null ? 1 : (outcome.code ?? 1);
    } catch (error: unknown) {
      const message = `cannot run ${executable}: ${describeError(error)}`;
      emit.error({ code: "admission_spawn_error", message });
      if (errFd !== undefined) writeSync(errFd, `${message}\n`);
      result.exitCode = 1;
      end = { exit_code: 1, ended_by: "spawn-error" };
      exitCode = 1;
    }
    // Free the slot first: whoever reads the record may start the next job at once.
    handle.release(result);
    finish(end, exitCode);
  } finally {
    clearInterval(heartbeat);
    clearInterval(cancelWatch);
    for (const signal of signals) process.off(signal, onSignal);
    if (outFd !== undefined) closeSync(outFd);
    if (errFd !== undefined) closeSync(errFd);
    handle?.release();
  }
}

// ---------------------------------------------------------------------------
// Attach
// ---------------------------------------------------------------------------

/**
 * Harnery's own lines while attached. Written straight to stderr, never
 * through the host's output layer: stdout belongs to the job alone, and a
 * line has to be out before a signal handler exits.
 */
function note(message: string, level: "info" | "warn" = "info"): void {
  try {
    writeSync(2, `[${level}] ${message}\n`);
  } catch {
    // stderr is closed or full; the job does not depend on it
  }
}

/** Copies one growing file to an output stream, byte for byte. */
class OutputCopy {
  private readonly fd: number;
  private offset = 0;
  private closed = false;

  constructor(
    path: string,
    private readonly stream: NodeJS.WriteStream,
  ) {
    this.fd = openSync(path, "r");
  }

  /** The reader went away. The job carries on; only the copying ends. */
  readonly onError = (): void => {
    this.closed = true;
  };

  async drain(): Promise<void> {
    while (!this.closed) {
      const chunk = Buffer.allocUnsafe(64 * 1024);
      const size = readSync(this.fd, chunk, 0, chunk.length, this.offset);
      if (size === 0) return;
      this.offset += size;
      await new Promise<void>((resolvePromise) => {
        this.stream.write(chunk.subarray(0, size), (error) => {
          if (error) this.closed = true;
          resolvePromise();
        });
      });
    }
  }

  close(): void {
    closeSync(this.fd);
  }
}

function jobCommand(bin: string, action: "attach" | "cancel", jobDir: string): string {
  return `${bin} admission ${action} ${jobDir}`;
}

const EXIT_ON: Partial<Record<NodeJS.Signals, number>> = { SIGTERM: 143, SIGHUP: 129 };

/**
 * Show a job's output from its beginning, follow it to the end, and return
 * the exit code to pass on. With `ownsJob`, Ctrl-C cancels the job; without
 * it, Ctrl-C only ends the view.
 */
export async function followJob(
  jobDir: string,
  options: { ownsJob: boolean; bin: string },
): Promise<number> {
  const { bin } = options;
  const dir = resolve(jobDir);
  const copies = [
    new OutputCopy(join(dir, DURABLE_JOB_STDOUT_FILENAME), process.stdout),
    new OutputCopy(join(dir, DURABLE_JOB_STDERR_FILENAME), process.stderr),
  ] as const;
  const streams = [process.stdout, process.stderr] as const;
  copies.forEach((copy, index) => {
    streams[index]?.on("error", copy.onError);
  });

  let interrupted = false;
  const onInterrupt = (): void => {
    if (!options.ownsJob) {
      note(`The job carries on. Cancel it with: ${jobCommand(bin, "cancel", dir)}`);
      process.exit(130);
    }
    if (interrupted) process.exit(130);
    interrupted = true;
    requestJobCancel(dir, "ctrl-c");
    note("Cancelling the job. Press Ctrl-C again to leave without waiting for it to stop.");
  };
  const onStop = (signal: NodeJS.Signals): void => {
    note(
      `This client was stopped; the job carries on. Reconnect: ${jobCommand(bin, "attach", dir)}`,
    );
    process.exit(EXIT_ON[signal] ?? 1);
  };
  process.on("SIGINT", onInterrupt);
  process.on("SIGTERM", onStop);
  process.on("SIGHUP", onStop);

  const began = performance.now();
  let shown: string | undefined;
  let unreadableSince: number | undefined;
  try {
    while (true) {
      // The record is read before the files, so once it says the job has
      // ended, everything the job wrote is already there to be copied.
      const outcome = classifyJob(dir);
      for (const copy of copies) await copy.drain();
      if (!outcome.ok) {
        unreadableSince ??= performance.now();
        if (performance.now() - unreadableSince > 5_000) {
          note(outcome.error, "warn");
          return 6;
        }
      } else {
        unreadableSince = undefined;
        const report = outcome.report;
        if (report.terminal || report.state === "dead") {
          reportEnd(report, bin);
          return attachedExitCode(report, constants.signals);
        }
        const message = report.queue?.message;
        if (message !== undefined && message !== shown) {
          shown = message;
          note(message);
        }
      }
      await sleep(performance.now() - began < 3_000 ? 50 : 200);
    }
  } finally {
    process.off("SIGINT", onInterrupt);
    process.off("SIGTERM", onStop);
    process.off("SIGHUP", onStop);
    copies.forEach((copy, index) => {
      streams[index]?.off("error", copy.onError);
      copy.close();
    });
  }
}

function reportEnd(report: DurableJobReport, bin: string): void {
  if (report.state === "dead") {
    note(`The job's supervisor died before the job ended. Its notes: ${report.log_path}`, "warn");
  } else if (report.ended_by === "cancelled") {
    note("The job was cancelled.", "warn");
  } else if (report.ended_by === "queue-timeout") {
    note(
      `No ${report.resource} slot became free in time; the command never ran. ` +
        `See who holds it: ${bin} admission status --resource ${report.resource}`,
      "warn",
    );
  } else if (report.signal !== null) {
    note(`The command was terminated by signal ${report.signal}.`, "warn");
  }
}

/** Say how to get back to a job, before anything can interrupt the client. */
export function announceJob(jobDir: string, bin: string): void {
  note(
    `This job survives if this command is stopped. Reconnect: ${jobCommand(bin, "attach", jobDir)}`,
  );
  note(`Cancel it with Ctrl-C or: ${jobCommand(bin, "cancel", jobDir)}`);
}

// ---------------------------------------------------------------------------
// Cancel
// ---------------------------------------------------------------------------

/** Stop one job on request and report how that went as an exit code. */
export async function cancelJob(
  emit: EmitContext,
  jobDir: string,
  options: { force: boolean; caller?: AgentIdentity },
): Promise<number> {
  const dir = resolve(jobDir);
  let outcome = classifyJob(dir);
  const job = readJobDocument(dir);
  if (!outcome.ok || !job) {
    emit.error({
      code: "admission_job_unreadable",
      message: outcome.ok ? `${dir} carries no usable job document` : outcome.error,
    });
    return 1;
  }
  if (outcome.report.terminal) {
    emit.log("the job had already ended", "info");
    return 0;
  }
  const caller = options.caller ?? callerIdentity();
  if (job.owner && caller && caller.instance_id !== job.owner.instance_id && !options.force) {
    emit.error({
      code: "admission_job_not_yours",
      message: `this job belongs to ${agentLabel(job.owner)}`,
      hint: "ask that agent to cancel it, or pass --force when a person asked you to stop it",
    });
    return 1;
  }
  requestJobCancel(dir, caller ? agentLabel(caller) : "a person");
  const deadline = performance.now() + CANCEL_WAIT_MS;
  while (performance.now() < deadline) {
    outcome = classifyJob(dir);
    if (!outcome.ok || outcome.report.terminal) {
      emit.log(`cancelled: ${job.label}`, "info");
      return 0;
    }
    if (outcome.report.state === "dead") {
      // Nobody is left to read the request. Stop the command itself, but only
      // when its start time proves the pid is still the same process.
      const child = outcome.report.child;
      if (child?.start && recordedProcessAlive(child.pid, child.start)) {
        await stopTree(child.pid, job.argv[0] as string);
      }
      emit.log(`cancelled: ${job.label} (its supervisor had already died)`, "info");
      return 0;
    }
    await sleep(CANCEL_POLL_MS);
  }
  emit.log("the job was asked to stop but is still stopping", "warn");
  return 5;
}
