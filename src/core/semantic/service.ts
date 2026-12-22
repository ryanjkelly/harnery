import { spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import {
  appendFileSync,
  chmodSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  watch,
  writeFileSync,
} from "node:fs";
import { hostname } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { coordEnv } from "../../lib/env.ts";
import {
  isHeldFileLockError,
  isHeldFileLockFailure,
  type LockFileSeam,
} from "../../lib/held-lock.ts";
import { processAlive } from "../../lib/process-alive.ts";
import {
  type CodeChangeWatch,
  type CodeIdentityRecord,
  clearReplacementRequest,
  codeChangeMessage,
  codeIdentityReplacementNeeded,
  currentCodeIdentity,
  replacementRequestedFor,
  watchCodeIdentity,
  writeReplacementRequest,
} from "../code-identity.ts";
import {
  type ReadLedgerV3SinceResult,
  readEventV3ControlState,
  readLedgerV3Since,
} from "../events/v3/index.ts";
import { eventV3ActiveWatchPath } from "../events/v3/reader.ts";
import {
  closeProcessLoggers,
  encodeBoundedLogObjectArray,
  legacyLogFields,
  processLogger,
} from "../storage/logger.ts";
import { stateDirMode, stateFileMode } from "../storage/modes.ts";
import { ownScopePrefix } from "../storage/process-log.ts";
import type { SemanticHarness } from "./contract.ts";
import { runSemanticOnce, type SemanticOnceReport } from "./once.ts";
import { SEMANTIC_INVALID_RETRY_COOLDOWN_MS, semanticPendingPassDue } from "./scheduler.ts";
import {
  readSemanticServiceStatus,
  SEMANTIC_SERVICE_STATUS_SCHEMA_VERSION,
  type SemanticServiceErrorCode,
  type SemanticServiceStatus,
  type SemanticServiceStatusRecord,
} from "./service-status.ts";
import { semanticSoakReadings } from "./soak.ts";
import {
  listSemanticAgentDocuments,
  readSemanticManifest,
  semanticPaths,
  writeSemanticManifest,
} from "./storage.ts";
import {
  aggregateSemanticUsage,
  emptySemanticUsageAggregate,
  mergeSemanticUsageAggregates,
} from "./usage.ts";

export {
  readSemanticServiceStatus,
  SEMANTIC_SERVICE_STATUS_SCHEMA_VERSION,
  type SemanticServiceErrorCode,
  type SemanticServiceState,
  type SemanticServiceStatus,
  type SemanticServiceStatusRecord,
} from "./service-status.ts";

export const SEMANTIC_SERVICE_DEFAULT_DEBOUNCE_MS = 5_000;
export const SEMANTIC_SERVICE_DEFAULT_WAKE_MS = 1_000;
export const SEMANTIC_SERVICE_DEFAULT_HEARTBEAT_MS = 5_000;
// Ceiling for the wake timer while sweeps find nothing. The timer is only the fallback
// behind fs.watch on the active ledger, so backing it off delays nothing that writes an
// event; it stops an idle daemon from re-reading the manifest and agent documents once a
// second all night. Observed 2026-09-06: 142,637 sweeps in 70 h, 10,291 of them passes.
export const SEMANTIC_SERVICE_DEFAULT_IDLE_WAKE_MAX_MS = 30_000;
const FOREIGN_STATUS_STALE_MS = 2 * 60_000;
const MAX_FILE_BYTES = 512 * 1024;
const MAX_LOG_BYTES = 512 * 1024;
const REPEATED_ERROR_LOG_INTERVAL_MS = 60_000;
const SEMANTIC_READINGS_FIELD_MAX_BYTES = 4_096;
const SEMANTIC_READING_FIELDS = [
  "subject_id",
  "generated_at",
  "source_harness",
  "reader_harness",
  "configured_model",
  "resolved_model_id",
  "model_attestation",
  "origin",
  "phase",
  "phase_confidence",
  "expression_cue",
  "expression_confidence",
] as const;

interface SemanticServiceLease {
  pid: number;
  host: string;
  nonce: string;
  created_at: string;
}

export interface RunSemanticServiceDaemonInput {
  coordRoot: string;
  callsPerHour?: number;
  debounceMs?: number;
  wakeIntervalMs?: number;
  idleWakeMaxMs?: number;
  heartbeatIntervalMs?: number;
  maxSweeps?: number;
  now?: () => Date;
  readSince?: typeof readLedgerV3Since;
  runOnce?: (input: {
    coordRoot: string;
    callsPerHour?: number;
    debounceMs: number;
    shouldStop: () => boolean;
  }) => Promise<SemanticOnceReport>;
  waitForWake?: (milliseconds: number) => Promise<void>;
  /** Detects a change to the installed code; the default checks every 30 s. */
  codeWatch?: CodeChangeWatch;
  /** Refuse to start while a pause is in place, and never clear one. */
  keepPause?: boolean;
  /** Test hook: runs between the startup pause check and taking the lease. */
  beforeLease?: () => void;
  /**
   * Starts the replacement after a code change, once this daemon has released
   * its lease. The detached daemon entrypoint passes the real launcher; left
   * out, the daemon only exits.
   */
  relaunch?: () => Promise<unknown>;
}

export type EnsureSemanticServiceState =
  | "running"
  | "started"
  | "replaced"
  | "paused"
  | "inactive"
  | "unavailable";

export interface EnsureSemanticServiceResult {
  state: EnsureSemanticServiceState;
  status?: SemanticServiceStatus;
  error?: string;
}

export interface EnsureSemanticServiceDependencies {
  readStatus: (coordRoot: string) => SemanticServiceStatus;
  start: (
    coordRoot: string,
    options: SpawnSemanticServiceOptions,
  ) => Promise<SemanticServiceStatus>;
  isPaused: (coordRoot: string) => boolean;
  isActive: (coordRoot: string) => boolean;
  currentCode: () => CodeIdentityRecord;
  wait: (milliseconds: number) => Promise<void>;
  /** How long a launcher waits for a stale reader to hand over. */
  replacementTimeoutMs: number;
}

export interface SpawnSemanticServiceOptions {
  callsPerHour?: number;
  /**
   * Refuse to run when a pause is in place instead of clearing it. Automatic
   * starts use this; an explicit start resumes a paused reader.
   */
  keepPause?: boolean;
}

const REPLACEMENT_TIMEOUT_MS = 10_000;

export async function spawnSemanticService(
  coordRootRaw: string,
  options: SpawnSemanticServiceOptions = {},
): Promise<SemanticServiceStatus> {
  const coordRoot = resolve(coordRootRaw);
  const current = readSemanticServiceStatus(coordRoot);
  if (current.running) {
    throw new Error(`semantic service is already running under pid ${current.record?.pid}`);
  }
  const paths = semanticPaths(coordRoot);
  mkdirSync(paths.root, { recursive: true, mode: stateDirMode() });
  const sharedLogs = coordEnv("SHARED_LOGS") !== "0";
  const logFd = sharedLogs ? undefined : openSync(paths.log, "a", stateFileMode());
  if (logFd !== undefined) chmodSync(paths.log, stateFileMode());
  const harnBin = fileURLToPath(
    new URL(import.meta.url.endsWith(".ts") ? "../../cli.ts" : "../../cli.js", import.meta.url),
  );
  if (!existsSync(harnBin)) {
    if (logFd !== undefined) closeSync(logFd);
    throw new Error(`cannot find harn executable at ${harnBin}`);
  }
  const args = ["semantic", "service", "daemon", "--root", coordRoot];
  if (options.callsPerHour !== undefined) {
    args.push("--calls-per-hour", String(options.callsPerHour));
  }
  if (options.keepPause) args.push("--keep-pause");
  let spawnError: Error | undefined;
  // Without a scope of its own the daemon belongs to the service that launched
  // it, and systemd stops the daemon when that service stops.
  const argv = [...ownScopePrefix(), process.execPath, harnBin, ...args];
  const command = argv.shift() as string;
  const child = spawn(command, argv, {
    windowsHide: true,
    cwd: coordRoot,
    detached: true,
    stdio: logFd === undefined ? ["ignore", "ignore", "ignore"] : ["ignore", logFd, logFd],
    env: {
      ...process.env,
      HARNERY_COORD_ROOT_OVERRIDE: coordRoot,
      HARNERY_OUTPUT_SESSION_TEE: "0",
    },
  });
  child.once("error", (error) => {
    spawnError = error;
  });
  if (logFd !== undefined) closeSync(logFd);
  child.unref();
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    await delay(50);
    if (spawnError) throw spawnError;
    const status = readSemanticServiceStatus(coordRoot);
    if (status.running && status.record?.pid === child.pid) return status;
    if (child.exitCode !== null) break;
  }
  const diagnosticPath = sharedLogs
    ? join(coordRoot, ".harnery", "logs", "semantic-service", "active.jsonl")
    : paths.log;
  throw new Error(`semantic service failed to start; inspect ${diagnosticPath}`);
}

/**
 * Start semantic reading when V3 is active, unless an operator paused it.
 *
 * Dashboard hosts call this before launching their web process. A failed
 * semantic launch is reported as data instead of throwing so the read-only
 * dashboard remains available. A live daemon on this host that recorded
 * older code than this installation is replaced (ADR 0232): it is asked to
 * hand over after its current model call, never signalled, and a pause always
 * wins. A daemon from before code identities is left running until it exits
 * on its own. The launcher never writes or removes the pause file.
 */
export async function ensureSemanticServiceRunning(
  coordRootRaw: string,
  overrides: Partial<EnsureSemanticServiceDependencies> = {},
): Promise<EnsureSemanticServiceResult> {
  const coordRoot = resolve(coordRootRaw);
  const dependencies: EnsureSemanticServiceDependencies = {
    readStatus: readSemanticServiceStatus,
    start: spawnSemanticService,
    isPaused: (root) => existsSync(semanticPaths(root).stop),
    isActive: (root) => readEventV3ControlState(root).state === "active",
    currentCode: currentCodeIdentity,
    wait: delay,
    replacementTimeoutMs: REPLACEMENT_TIMEOUT_MS,
    ...overrides,
  };
  const status = dependencies.readStatus(coordRoot);
  let replacing: SemanticServiceStatusRecord | undefined;
  if (status.running) {
    const record = status.record;
    const local = record?.host === hostname();
    // No recorded identity (a reader from before them), the same code, an
    // unknown identity, or another host: leave it running.
    if (
      !record ||
      !local ||
      !codeIdentityReplacementNeeded(record.code, dependencies.currentCode())
    ) {
      return { state: "running", status };
    }
    // A reader the operator paused is already stopping; never replace it.
    if (dependencies.isPaused(coordRoot)) return { state: "paused", status };
    // The reader finishes its model call, exits, and relaunches itself, so
    // the launcher only waits for the successor.
    const deadline = Date.now() + dependencies.replacementTimeoutMs;
    writeReplacementRequest(semanticReplacePath(coordRoot), record.nonce);
    let after = dependencies.readStatus(coordRoot);
    while (after.running && after.record?.nonce === record.nonce && Date.now() < deadline) {
      await dependencies.wait(100);
      after = dependencies.readStatus(coordRoot);
    }
    if (after.running) {
      // A successor appeared, or the reader is still inside its model call
      // and relaunches itself when it ends.
      return {
        state: after.record?.nonce === record.nonce ? "running" : "replaced",
        status: after,
      };
    }
    // It exited without a successor appearing; start one below, unless a
    // pause landed at any point up to now (checked again below).
    replacing = record;
  }
  // Recheck right before starting: a pause may have landed meanwhile.
  if (dependencies.isPaused(coordRoot)) {
    return { state: "paused", status: dependencies.readStatus(coordRoot) };
  }
  if (!dependencies.isActive(coordRoot)) return { state: "inactive", status };
  try {
    return {
      state: replacing ? "replaced" : "started",
      status: await dependencies.start(coordRoot, {
        keepPause: true,
        ...(replacing?.calls_per_hour !== undefined
          ? { callsPerHour: replacing.calls_per_hour }
          : {}),
      }),
    };
  } catch (error) {
    const after = dependencies.readStatus(coordRoot);
    if (dependencies.isPaused(coordRoot)) return { state: "paused", status: after };
    // The stale reader relaunched itself first; that is the replacement.
    if (replacing && after.running) return { state: "replaced", status: after };
    return {
      state: "unavailable",
      status: after,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

/** Where a launcher asks a stale reader to hand over. */
export function semanticReplacePath(coordRoot: string): string {
  return join(semanticPaths(coordRoot).root, "replace.json");
}

/**
 * The relaunch the detached daemon entrypoint uses after a code change or a
 * replacement request: start a daemon from the newly installed code with the
 * same call ceiling, unless something else already started one. The new
 * daemon keeps any pause written in the meantime.
 */
export async function relaunchSemanticService(
  coordRoot: string,
  options: { callsPerHour?: number } = {},
): Promise<void> {
  if (readSemanticServiceStatus(coordRoot).running) return;
  if (existsSync(semanticPaths(coordRoot).stop)) return;
  await spawnSemanticService(coordRoot, { ...options, keepPause: true });
}

export function requestSemanticServiceStop(coordRootRaw: string): SemanticServiceStatus {
  const coordRoot = resolve(coordRootRaw);
  const status = readSemanticServiceStatus(coordRoot);
  mkdirSync(semanticPaths(coordRoot).root, { recursive: true, mode: stateDirMode() });
  writePrivateJsonAtomic(semanticPaths(coordRoot).stop, {
    requested_at: new Date().toISOString(),
    requested_by_pid: process.pid,
  });
  if (status.running && status.record?.host === hostname()) {
    try {
      process.kill(status.record.pid, "SIGTERM");
    } catch {
      // The durable stop request remains for a racing or restarted daemon.
    }
  }
  return readSemanticServiceStatus(coordRoot);
}

export async function runSemanticServiceDaemon(
  input: RunSemanticServiceDaemonInput,
): Promise<SemanticServiceStatusRecord> {
  const coordRoot = resolve(input.coordRoot);
  const paths = semanticPaths(coordRoot);
  const pausedError = () => new Error("semantic service is paused; not starting");
  // An automatic start never deletes or overrides a pause: it checks before
  // and again after taking the lease, and the loop honors one that lands
  // later. Only an explicit start clears the pause.
  if (input.keepPause && existsSync(paths.stop)) throw pausedError();
  input.beforeLease?.();
  const release = acquireSemanticServiceLease(coordRoot);
  if (input.keepPause) {
    if (existsSync(paths.stop)) {
      release();
      throw pausedError();
    }
  } else rmSync(paths.stop, { force: true });
  const replacePath = semanticReplacePath(coordRoot);
  // Any request left behind targets an earlier generation.
  clearReplacementRequest(replacePath);
  const now = input.now ?? (() => new Date());
  const debounceMs = Math.max(0, input.debounceMs ?? SEMANTIC_SERVICE_DEFAULT_DEBOUNCE_MS);
  const wakeIntervalMs = positiveInterval(
    input.wakeIntervalMs ?? SEMANTIC_SERVICE_DEFAULT_WAKE_MS,
    "wake interval",
  );
  const heartbeatIntervalMs = positiveInterval(
    input.heartbeatIntervalMs ?? SEMANTIC_SERVICE_DEFAULT_HEARTBEAT_MS,
    "heartbeat interval",
  );
  const idleWakeMaxMs = Math.max(
    wakeIntervalMs,
    positiveInterval(
      input.idleWakeMaxMs ?? SEMANTIC_SERVICE_DEFAULT_IDLE_WAKE_MAX_MS,
      "idle wake ceiling",
    ),
  );
  const readSince = input.readSince ?? readLedgerV3Since;
  const codeWatch = input.codeWatch ?? watchCodeIdentity();
  let codeChanged = false;
  const codeChangeConfirmed = (): boolean => {
    if (codeChanged) return true;
    const change = codeWatch.poll();
    if (!change) return false;
    codeChanged = true;
    appendSemanticServiceDiagnostic(coordRoot, {
      event: "code_changed",
      message: codeChangeMessage(change),
      from_code: change.from,
      to_code: change.to,
    });
    return true;
  };
  let replacementRequested = false;
  // Leave the loop, after the current model call, for newer code: either this
  // daemon saw the change or a launcher asked it to hand over.
  const handoverDue = (): boolean => {
    if (codeChangeConfirmed()) return true;
    if (!replacementRequested && replacementRequestedFor(replacePath, status.nonce)) {
      replacementRequested = true;
      appendSemanticServiceDiagnostic(coordRoot, {
        event: "replacement_requested",
        message: "replacement requested by a launcher on newer code; exiting for restart",
      });
    }
    return replacementRequested;
  };
  const runOnce =
    input.runOnce ??
    (async (options) =>
      await runSemanticOnce({
        coordRoot: options.coordRoot,
        callsPerHour: options.callsPerHour,
        debounceMs: options.debounceMs,
        yieldAfterReading: true,
        shouldStop: options.shouldStop,
      }));
  const startedAt = now().toISOString();
  const status: SemanticServiceStatusRecord = {
    schema_version: SEMANTIC_SERVICE_STATUS_SCHEMA_VERSION,
    pid: process.pid,
    host: hostname(),
    nonce: randomUUID(),
    state: "starting",
    started_at: startedAt,
    heartbeat_at: startedAt,
    ...(input.callsPerHour !== undefined ? { calls_per_hour: input.callsPerHour } : {}),
    sweep_count: 0,
    pass_count: 0,
    model_calls: 0,
    cache_hits: 0,
    process_usage: emptySemanticUsageAggregate(),
    code: codeWatch.initial,
  };
  let stopRequested = false;
  let dirtySince: number | undefined;
  let idleSweeps = 0;
  let wakeEarly: (() => void) | undefined;
  let lastLoggedErrorCode: string | undefined;
  let lastLoggedErrorAt = Number.NEGATIVE_INFINITY;
  const writeStatus = (): void => {
    status.heartbeat_at = now().toISOString();
    writePrivateJsonAtomic(paths.service, status);
  };
  const requestStop = (): void => {
    stopRequested = true;
    status.state = "stopping";
    writeStatus();
    // A backed-off wait must not hold a stop request for up to the idle ceiling.
    wakeEarly?.();
  };
  process.on("SIGINT", requestStop);
  process.on("SIGTERM", requestStop);
  status.state = "running";
  writeStatus();
  appendSemanticServiceDiagnostic(coordRoot, { event: "service_started" });
  const heartbeat = setInterval(() => {
    try {
      writeStatus();
    } catch {
      // A later sweep or status read will expose the stopped or stale process.
    }
  }, heartbeatIntervalMs);
  try {
    while (!stopRequested && !existsSync(paths.stop) && !handoverDue()) {
      const sweepAt = now();
      status.sweep_count += 1;
      let sawWork = false;
      try {
        const before = safeManifest(coordRoot);
        let read = readSince(coordRoot, before?.cursor, { authority: "active" });
        if (read.reset_required) {
          read = readSince(coordRoot, undefined, { authority: "active" });
        }
        requireCompleteLedger(read);
        if (read.events.length > 0) sawWork = true;
        if (read.events.length > 0 || !before?.cursor) {
          dirtySince ??= sweepAt.getTime();
        }
        const hasPendingPassDue = before
          ? semanticPendingPassDue({
              pending: before.pending,
              callHistory: before.call_history,
              nowMs: sweepAt.getTime(),
              debounceMs,
              callsPerHour: before.budget?.limit ?? input.callsPerHour,
            })
          : false;
        const hasRetryDue = listSemanticAgentDocuments(coordRoot).some(
          (document) =>
            (document.reader_outcome === "deferred" &&
              Date.parse(document.receipt.eligible_after) <= sweepAt.getTime()) ||
            (document.reader_outcome === "unavailable" &&
              Date.parse(document.generated_at) + SEMANTIC_INVALID_RETRY_COOLDOWN_MS <=
                sweepAt.getTime()),
        );
        if (
          hasPendingPassDue ||
          hasRetryDue ||
          (dirtySince !== undefined && sweepAt.getTime() - dirtySince >= debounceMs)
        ) {
          const report = await runOnce({
            coordRoot,
            ...(input.callsPerHour !== undefined ? { callsPerHour: input.callsPerHour } : {}),
            debounceMs,
            // A code change ends the pass after the current model call, the
            // same graceful point an operator stop uses.
            shouldStop: () => stopRequested || existsSync(paths.stop) || handoverDue(),
          });
          status.pass_count += 1;
          sawWork = true;
          status.model_calls += report.model_calls;
          status.cache_hits += report.cache_hits;
          status.process_usage = mergeSemanticUsageAggregates(
            status.process_usage ?? emptySemanticUsageAggregate(),
            aggregateSemanticUsage(report.outcomes),
          );
          status.last_pass_at = report.completed_at;
          status.last_error_code = undefined;
          lastLoggedErrorCode = undefined;
          const after = safeManifest(coordRoot);
          if (after && read.cursor) {
            after.cursor = read.cursor;
            writeSemanticManifest(coordRoot, after);
          }
          dirtySince = undefined;
          const logEntry = {
            event: "pass",
            evidence_count: report.evidence_count,
            evidence_by_harness: report.evidence_by_harness,
            model_calls: report.model_calls,
            cache_hits: report.cache_hits,
            accepted: report.outcomes.filter((outcome) => outcome.action === "accepted").length,
            unavailable: report.outcomes.filter((outcome) => outcome.action === "unavailable")
              .length,
            invalid: report.outcomes.filter((outcome) => outcome.action === "invalid").length,
            deferred: report.outcomes.filter((outcome) => outcome.action === "deferred").length,
            harness_metrics: semanticHarnessMetrics(report),
            usage: aggregateSemanticUsage(report.outcomes),
            ...(report.quality
              ? {
                  // Shared log fields have a 4 KiB limit. Preserve the counters
                  // even on an exceptionally large manual cache replay.
                  quality: {
                    ...report.quality,
                    explanation_ms: report.quality.explanation_ms.slice(0, 128),
                  },
                }
              : {}),
            semantic_readings: semanticSoakReadings(coordRoot, report.outcomes),
          };
          if (
            report.model_calls > 0 ||
            report.cache_hits > 0 ||
            logEntry.unavailable > 0 ||
            report.quality?.failures_observed ||
            report.quality?.failures_explained ||
            report.quality?.failures_recovered
          ) {
            appendSemanticServiceDiagnostic(coordRoot, logEntry);
          }
        }
      } catch (error) {
        status.last_error_code = serviceErrorCode(error);
        if (
          status.last_error_code !== lastLoggedErrorCode ||
          sweepAt.getTime() - lastLoggedErrorAt >= REPEATED_ERROR_LOG_INTERVAL_MS
        ) {
          appendSemanticServiceDiagnostic(coordRoot, {
            event: "sweep_error",
            reason_code: status.last_error_code,
          });
          lastLoggedErrorCode = status.last_error_code;
          lastLoggedErrorAt = sweepAt.getTime();
        }
      }
      status.last_sweep_at = now().toISOString();
      writeStatus();
      idleSweeps = sawWork ? 0 : idleSweeps + 1;
      if (input.maxSweeps !== undefined && status.sweep_count >= input.maxSweeps) break;
      if (!stopRequested && !existsSync(paths.stop)) {
        // Double the fallback timer per idle sweep, up to the ceiling; any sweep that
        // sees events or runs a pass snaps it back to the configured interval.
        const waitMs = Math.min(idleWakeMaxMs, wakeIntervalMs * 2 ** Math.min(idleSweeps, 20));
        if (input.waitForWake) await input.waitForWake(waitMs);
        else {
          await waitForLedgerWake(eventV3ActiveWatchPath(coordRoot), waitMs, (wake) => {
            wakeEarly = wake;
          });
          wakeEarly = undefined;
        }
      }
    }
  } finally {
    clearInterval(heartbeat);
    process.off("SIGINT", requestStop);
    process.off("SIGTERM", requestStop);
    status.state = "stopped";
    status.stopped_at = now().toISOString();
    // A stop (the durable request or a signal) never relaunches. Otherwise the
    // daemon relaunches when it saw the code change itself, or when a
    // launcher asked it to hand over to newer code.
    const relaunching =
      !stopRequested && !existsSync(paths.stop) && (codeChanged || replacementRequested);
    if (relaunching) status.exit_reason = codeChanged ? "code_changed" : "replacement_requested";
    clearReplacementRequest(replacePath);
    writeStatus();
    appendSemanticServiceDiagnostic(coordRoot, {
      event: "service_stopped",
      sweeps: status.sweep_count,
      passes: status.pass_count,
      model_calls: status.model_calls,
      usage: status.process_usage,
      ...(status.exit_reason ? { exit_reason: status.exit_reason } : {}),
    });
    release();
    if (relaunching && input.relaunch) {
      try {
        await input.relaunch();
      } catch (error) {
        appendSemanticServiceDiagnostic(coordRoot, {
          event: "relaunch_error",
          message: error instanceof Error ? error.message.slice(0, 300) : String(error),
        });
      }
    }
    await closeProcessLoggers();
  }
  return status;
}

export function acquireSemanticServiceLease(
  coordRootRaw: string,
  seam: LockFileSeam = semanticLeaseFileSeam,
): () => void {
  const path = semanticPaths(coordRootRaw).lease;
  mkdirSync(dirname(path), { recursive: true, mode: stateDirMode() });
  const owner: SemanticServiceLease = {
    pid: process.pid,
    host: hostname(),
    nonce: randomUUID(),
    created_at: new Date().toISOString(),
  };
  const acquire = (): boolean => {
    try {
      seam.createExclusive(path, `${JSON.stringify(owner)}\n`, stateFileMode());
      return true;
    } catch (error) {
      if (!isHeldFileLockFailure(error, seam)) throw error;
      return false;
    }
  };
  if (!acquire()) {
    const existing = readLease(path);
    if (existing && leaseOwnerIsLive(existing)) {
      throw new Error(`semantic service is already running under pid ${existing.pid}`);
    }
    try {
      unlinkSync(path);
    } catch (error) {
      // The holder finished deleting the lease first, or Windows is still deleting it.
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "ENOENT" && !isHeldFileLockError(code, seam.platform)) throw error;
    }
    if (!acquire()) throw new Error("semantic service lease raced with another process");
  }
  return () => {
    try {
      const existing = readLease(path);
      if (existing?.nonce === owner.nonce) unlinkSync(path);
    } catch {
      // A later explicit start can recover a stale private lease.
    }
  };
}

/** The lease file create: a failed write closes the file and leaves it in place. */
const semanticLeaseFileSeam: LockFileSeam = {
  createExclusive: (path, contents, mode) => {
    const fd = openSync(path, "wx", mode);
    try {
      writeFileSync(fd, contents, "utf8");
    } finally {
      closeSync(fd);
    }
  },
  platform: process.platform,
};

interface SemanticHarnessPassMetrics {
  evidence_count: number;
  model_calls: number;
  cache_hits: number;
  accepted: number;
  unavailable: number;
  invalid: number;
  deferred: number;
  duration_ms: number[];
  input_bytes: number[];
  output_bytes: number[];
}

function semanticHarnessMetrics(
  report: SemanticOnceReport,
): Record<SemanticHarness, SemanticHarnessPassMetrics> {
  const metrics: Record<SemanticHarness, SemanticHarnessPassMetrics> = {
    "claude-code": emptyHarnessMetrics(report.evidence_by_harness["claude-code"]),
    codex: emptyHarnessMetrics(report.evidence_by_harness.codex),
    cursor: emptyHarnessMetrics(report.evidence_by_harness.cursor),
    antigravity: emptyHarnessMetrics(report.evidence_by_harness.antigravity),
  };
  for (const outcome of report.outcomes) {
    const harness = metrics[outcome.reader_harness ?? outcome.source_harness];
    if (outcome.model_call) harness.model_calls += 1;
    if (outcome.action === "cached") harness.cache_hits += 1;
    if (outcome.action === "accepted") harness.accepted += 1;
    if (outcome.action === "unavailable") harness.unavailable += 1;
    if (outcome.action === "invalid") harness.invalid += 1;
    if (outcome.action === "deferred") harness.deferred += 1;
    if (outcome.duration_ms !== undefined) harness.duration_ms.push(outcome.duration_ms);
    if (outcome.input_bytes !== undefined) harness.input_bytes.push(outcome.input_bytes);
    if (outcome.output_bytes !== undefined) harness.output_bytes.push(outcome.output_bytes);
  }
  return metrics;
}

function emptyHarnessMetrics(evidenceCount: number): SemanticHarnessPassMetrics {
  return {
    evidence_count: evidenceCount,
    model_calls: 0,
    cache_hits: 0,
    accepted: 0,
    unavailable: 0,
    invalid: 0,
    deferred: 0,
    duration_ms: [],
    input_bytes: [],
    output_bytes: [],
  };
}

function requireCompleteLedger(read: ReadLedgerV3SinceResult): void {
  if (!read.complete || read.diagnostics.length > 0) throw new Error("ledger_unavailable");
}

function serviceErrorCode(error: unknown): SemanticServiceErrorCode {
  return error instanceof Error && error.message === "ledger_unavailable"
    ? "ledger_unavailable"
    : "semantic_pass_failed";
}

function safeManifest(coordRoot: string) {
  try {
    return readSemanticManifest(coordRoot);
  } catch {
    return undefined;
  }
}

function readLease(path: string): SemanticServiceLease | undefined {
  try {
    const value = JSON.parse(readFileSync(path, "utf8")) as Partial<SemanticServiceLease>;
    if (
      !Number.isSafeInteger(value.pid) ||
      (value.pid ?? 0) < 1 ||
      typeof value.host !== "string" ||
      typeof value.nonce !== "string" ||
      !validTimestamp(value.created_at)
    ) {
      return undefined;
    }
    return value as SemanticServiceLease;
  } catch {
    return undefined;
  }
}

function leaseOwnerIsLive(lease: SemanticServiceLease): boolean {
  if (lease.host !== hostname()) {
    const age = Date.now() - Date.parse(lease.created_at);
    return Number.isFinite(age) && age < FOREIGN_STATUS_STALE_MS;
  }
  return processAlive(lease.pid);
}

async function waitForLedgerWake(
  path: string,
  milliseconds: number,
  onWait?: (wake: () => void) => void,
): Promise<void> {
  await new Promise<void>((done) => {
    let settled = false;
    let watcher: ReturnType<typeof watch> | undefined;
    const finish = (): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      watcher?.close();
      done();
    };
    const timer = setTimeout(finish, milliseconds);
    try {
      watcher = watch(path, { persistent: false }, finish);
    } catch {
      // The timer is the polling fallback when the active file does not exist yet.
    }
    onWait?.(finish);
  });
}

export function appendSemanticServiceDiagnostic(
  coordRoot: string,
  entry: Record<string, unknown>,
): "shared" | "legacy" {
  const prepared = prepareSemanticServiceDiagnostic(entry);
  if (coordEnv("SHARED_LOGS") !== "0") {
    try {
      const logger = processLogger(coordRoot, "semantic-service");
      if (prepared.event.includes("error")) {
        logger.error(prepared.event, legacyLogFields(prepared.fields));
      } else logger.info(prepared.event, legacyLogFields(prepared.fields));
      return "shared";
    } catch {
      // Bootstrap failures retain the bounded legacy writer as the process fallback.
    }
  }
  appendSemanticServiceLegacyLog(coordRoot, prepared.legacyEntry);
  return "legacy";
}

function prepareSemanticServiceDiagnostic(entry: Record<string, unknown>): {
  event: string;
  fields: Record<string, unknown>;
  legacyEntry: Record<string, unknown>;
} {
  const event = typeof entry.event === "string" ? entry.event : "service_event";
  const fields = { ...entry };
  delete fields.event;
  const legacyEntry: Record<string, unknown> = { ...entry, event };
  const semanticReadings = fields.semantic_readings;
  if (semanticReadings === undefined) return { event, fields, legacyEntry };
  if (!Array.isArray(semanticReadings)) throw new Error("semantic_readings must be an array");
  const bounded = encodeBoundedLogObjectArray(semanticReadings, {
    max_bytes: SEMANTIC_READINGS_FIELD_MAX_BYTES,
    allowed_fields: SEMANTIC_READING_FIELDS,
  });
  fields.semantic_readings = bounded.json;
  fields.semantic_readings_count = bounded.included;
  legacyEntry.semantic_readings = JSON.parse(bounded.json) as unknown[];
  legacyEntry.semantic_readings_count = bounded.included;
  if (bounded.truncated) {
    fields.semantic_readings_truncated = true;
    fields.semantic_readings_omitted = bounded.omitted;
    legacyEntry.semantic_readings_truncated = true;
    legacyEntry.semantic_readings_omitted = bounded.omitted;
  }
  return { event, fields, legacyEntry };
}

function appendSemanticServiceLegacyLog(coordRoot: string, entry: Record<string, unknown>): void {
  const path = semanticPaths(coordRoot).log;
  mkdirSync(dirname(path), { recursive: true, mode: stateDirMode() });
  appendFileSync(
    path,
    `${JSON.stringify({ schema_version: 1, ts: new Date().toISOString(), ...entry })}\n`,
    { encoding: "utf8", mode: stateFileMode() },
  );
  chmodSync(path, stateFileMode());
  if (statSync(path).size <= MAX_LOG_BYTES) return;
  const buffer = readFileSync(path);
  const tail = buffer.subarray(Math.max(0, buffer.length - Math.floor(MAX_LOG_BYTES / 2)));
  const newline = tail.indexOf(10);
  const body = newline >= 0 ? tail.subarray(newline + 1) : tail;
  const temporary = `${path}.tmp-${process.pid}-${randomBytes(4).toString("hex")}`;
  writeFileSync(temporary, body, { flag: "wx", mode: stateFileMode() });
  renameSync(temporary, path);
}

function writePrivateJsonAtomic(path: string, value: unknown): void {
  const body = `${JSON.stringify(value, null, 2)}\n`;
  if (Buffer.byteLength(body) > MAX_FILE_BYTES) {
    throw new Error(`semantic service file exceeds ${MAX_FILE_BYTES} bytes`);
  }
  mkdirSync(dirname(path), { recursive: true, mode: stateDirMode() });
  chmodSync(dirname(path), stateDirMode());
  const temporary = `${path}.tmp-${process.pid}-${randomBytes(4).toString("hex")}`;
  writeFileSync(temporary, body, { encoding: "utf8", flag: "wx", mode: stateFileMode() });
  renameSync(temporary, path);
  chmodSync(path, stateFileMode());
}

function validTimestamp(value: unknown): value is string {
  return typeof value === "string" && Number.isFinite(Date.parse(value));
}

function positiveInterval(value: number, label: string): number {
  if (!Number.isFinite(value) || value < 1) throw new Error(`${label} must be positive`);
  return Math.floor(value);
}

function delay(milliseconds: number): Promise<void> {
  return new Promise((done) => setTimeout(done, milliseconds));
}
