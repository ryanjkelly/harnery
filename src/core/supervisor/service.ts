import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { hostname } from "node:os";
import { resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import { collectCoordinationHealthSnapshot } from "../agents/health.ts";
import { readLiveCoordinationRows } from "../agents/state/live-coordination-view.ts";
import { processStartToken } from "../agents/state/proc-start.ts";
import {
  acquireServiceLease,
  requestServiceStop,
  type ServiceLiveness,
  type ServiceProcessDependencies,
  type ServiceStopFields,
  serviceLeaseOwner,
  serviceStartRefusal,
} from "../agents/state/service-process.ts";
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
import { resolveBinName } from "../config.ts";
import { pressureHistoryFromSupervisor } from "../diagnostics/advice.ts";
import { assessPressure } from "../diagnostics/pressure.ts";
import { janitorLiveDisplayV3 } from "../events/v3/live-feed.ts";
import { installedHarneryBuild } from "../events/v3/runtime-build.ts";
import type { ResourceSamplerState } from "../resources/contract.ts";
import { createProcessorLoadSampler } from "../resources/processor-load.ts";
import { sampleResources, sessionOwnersFromRows } from "../resources/sampler.ts";
import { requestResourceServiceStop } from "../resources/service.ts";
import { readResourceServiceStatus } from "../resources/service-status.ts";
import { resourcePaths } from "../resources/storage.ts";
import { writePrivateJsonAtomic } from "../storage/atomic-json.ts";
import { closeProcessLoggers, legacyLogFields, processLogger } from "../storage/logger.ts";
import { stateDirMode } from "../storage/modes.ts";
import { collectSupervisorActivitySnapshot } from "./activity.ts";
import { createAgentLoadCycle } from "./agent-load-cycle.ts";
import {
  SUPERVISOR_PRESSURE_SCHEMA_VERSION,
  SUPERVISOR_SNAPSHOT_SCHEMA_VERSION,
  SUPERVISOR_STATUS_SCHEMA_VERSION,
  type SupervisorPressureRecord,
  type SupervisorServiceStatusRecord,
  type SupervisorSnapshot,
  type SupervisorStatus,
} from "./contract.ts";
import { explainSupervisorFinding } from "./explanations.ts";
import { updateSupervisorFindings } from "./findings.ts";
import { updateSupervisorHistory } from "./history.ts";
import { projectHookHealth } from "./hook-health.ts";
import { writeSupervisorHookHealth } from "./hook-health-storage.ts";
import { collectHookHealth } from "./hooks.ts";
import {
  type LedgerControlStateFindingInputV1,
  type LedgerControlStateObservationV1,
  observeLedgerControlState,
} from "./ledger-state.ts";
import { SupervisorLogCollector } from "./log-feed.ts";
import { collectServiceHealth } from "./services.ts";
import { readSupervisorStatus } from "./status.ts";
import {
  readSupervisorFindings,
  readSupervisorHistory,
  readSupervisorPressure,
  supervisorPaths,
} from "./storage.ts";
import { buildSupervisorTimeline } from "./timeline.ts";

export const SUPERVISOR_DEFAULT_INTERVAL_MS = 2_000;
export const SUPERVISOR_DEFAULT_IDLE_EXIT_MS = 2 * 60_000;
const SUPERVISOR_MIN_INTERVAL_MS = 500;
const SUPERVISOR_MAX_INTERVAL_MS = 60_000;
const SUPERVISOR_MIN_IDLE_EXIT_MS = 5_000;
const SUPERVISOR_MAX_IDLE_EXIT_MS = 24 * 60 * 60_000;
const LIVE_DISPLAY_SWEEP_INTERVAL_MS = 5 * 60_000;

export interface RunSupervisorInput {
  coordRoot: string;
  intervalMs?: number;
  idleExitMs?: number;
  keepAlive?: boolean;
  maxCycles?: number;
  now?: () => Date;
  wait?: (milliseconds: number) => Promise<void>;
  /** Detects a change to the installed code; the default checks every 30 s. */
  codeWatch?: CodeChangeWatch;
  /** Refuse to start while a stop request is in place, and never clear one. */
  honorStop?: boolean;
  /** Test hook: runs between the startup stop check and taking the lease. */
  beforeLease?: () => void;
  /**
   * Starts the replacement after a code change, once this daemon has released
   * its lease. The detached daemon entrypoint passes the real launcher; left
   * out, the daemon only exits.
   */
  relaunch?: () => Promise<unknown>;
}

export type EnsureSupervisorResult =
  | { state: "running" | "started" | "replaced"; status: SupervisorStatus }
  | { state: "unavailable"; status: SupervisorStatus; error: string };

export interface EnsureSupervisorDependencies {
  readStatus: (coordRoot: string) => SupervisorStatus;
  start: (coordRoot: string, options: SpawnSupervisorOptions) => Promise<SupervisorStatus>;
  currentCode: () => CodeIdentityRecord;
  wait: (milliseconds: number) => Promise<void>;
  /** How long a launcher waits for a stale supervisor to hand over. */
  replacementTimeoutMs: number;
}

export interface SpawnSupervisorOptions {
  intervalMs?: number;
  idleExitMs?: number;
  keepAlive?: boolean;
  /**
   * Refuse to run while a stop request is in place instead of clearing it.
   * Automatic replacements use this; an explicit start clears the request.
   */
  honorStop?: boolean;
}

const REPLACEMENT_TIMEOUT_MS = 10_000;

export async function spawnSupervisor(
  coordRootRaw: string,
  options: SpawnSupervisorOptions = {},
): Promise<SupervisorStatus> {
  const coordRoot = resolve(coordRootRaw);
  const current = readSupervisorStatus(coordRoot);
  if (current.liveness !== "stopped") throw startRefusal(current.record?.pid, current.liveness);
  const paths = supervisorPaths(coordRoot);
  const lease = serviceLeaseOwner(paths.lease);
  if (lease.liveness !== "stopped") throw startRefusal(lease.lease?.pid, lease.liveness);
  await stopLegacyResourceObserver(coordRoot);
  const intervalMs = normalizeInterval(options.intervalMs);
  const idleExitMs = normalizeIdleExit(options.idleExitMs);
  mkdirSync(paths.root, { recursive: true, mode: stateDirMode() });
  const cliPath = fileURLToPath(
    new URL(import.meta.url.endsWith(".ts") ? "../../cli.ts" : "../../cli.js", import.meta.url),
  );
  if (!existsSync(cliPath)) throw new Error(`cannot find harn entrypoint at ${cliPath}`);
  let spawnError: Error | undefined;
  const child = spawn(
    process.execPath,
    [
      cliPath,
      "supervisor",
      "daemon",
      "--root",
      coordRoot,
      "--interval-ms",
      String(intervalMs),
      "--idle-exit-ms",
      String(idleExitMs),
      ...(options.keepAlive ? ["--keep-alive"] : []),
      ...(options.honorStop ? ["--honor-stop"] : []),
    ],
    {
      cwd: coordRoot,
      detached: true,
      windowsHide: true,
      stdio: ["ignore", "ignore", "ignore"],
      env: {
        ...process.env,
        HARNERY_COORD_ROOT_OVERRIDE: coordRoot,
        HARNERY_OUTPUT_SESSION_TEE: "0",
      },
    },
  );
  child.once("error", (error) => {
    spawnError = error;
  });
  child.unref();
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    await delay(50);
    if (spawnError) throw spawnError;
    const status = readSupervisorStatus(coordRoot);
    if (status.running && status.record?.pid === child.pid) return status;
    if (child.exitCode !== null) break;
  }
  throw new Error(`local supervisor failed to start; inspect ${paths.service}`);
}

/**
 * Start the supervisor unless one is running. A running local supervisor that
 * recorded older code than this installation is replaced (ADR 0232) with the
 * same interval, idle exit, and keep-alive settings. The replacement goes
 * through a request of its own, so a `supervisor stop` issued before or
 * during the handover always wins; the launcher never writes or removes the
 * stop request. A supervisor from before code identities is left running
 * until it exits on its own.
 */
export async function ensureSupervisorRunning(
  coordRoot: string,
  overrides: Partial<EnsureSupervisorDependencies> = {},
): Promise<EnsureSupervisorResult> {
  const dependencies: EnsureSupervisorDependencies = {
    readStatus: (root) => readSupervisorStatus(root),
    start: (root, options) => spawnSupervisor(root, options),
    currentCode: currentCodeIdentity,
    wait: delay,
    replacementTimeoutMs: REPLACEMENT_TIMEOUT_MS,
    ...overrides,
  };
  const stopPath = supervisorPaths(coordRoot).stop;
  const status = dependencies.readStatus(coordRoot);
  let replacing: SupervisorServiceStatusRecord | undefined;
  if (status.running) {
    const record = status.record;
    const local = record?.host === hostname();
    // No recorded identity (a supervisor from before them), the same code, an
    // unknown identity, or another host: leave it running.
    if (
      !record ||
      !local ||
      !codeIdentityReplacementNeeded(record.code, dependencies.currentCode())
    ) {
      return { state: "running", status };
    }
    // A pending stop request means it is already on its way out; on Windows
    // the stop sends no signal, so it may still be running for a cycle.
    if (existsSync(stopPath)) return { state: "running", status };
    // It finishes its cycle, exits, and relaunches itself; the launcher only
    // waits for the successor.
    const deadline = Date.now() + dependencies.replacementTimeoutMs;
    writeReplacementRequest(supervisorReplacePath(coordRoot), record.nonce);
    let after = dependencies.readStatus(coordRoot);
    while (
      after.liveness !== "stopped" &&
      after.record?.nonce === record.nonce &&
      Date.now() < deadline
    ) {
      await dependencies.wait(100);
      after = dependencies.readStatus(coordRoot);
    }
    if (after.liveness !== "stopped") {
      return {
        state: after.running && after.record?.nonce !== record.nonce ? "replaced" : "running",
        status: after,
      };
    }
    // It exited without a successor appearing; start one below, unless a
    // stop request arrived at any point up to now.
    if (existsSync(stopPath)) return stoppedByRequest(after);
    replacing = record;
  } else if (existsSync(stopPath)) {
    // An explicitly stopped supervisor stays stopped until an explicit start.
    return stoppedSupervisor(status);
  }
  try {
    // Every automatic start honors a stop request; only `supervisor start`
    // clears one.
    const started = await dependencies.start(
      coordRoot,
      replacing
        ? {
            intervalMs: replacing.interval_ms,
            idleExitMs: replacing.idle_exit_ms,
            keepAlive: replacing.keep_alive,
            honorStop: true,
          }
        : { honorStop: true },
    );
    return { state: replacing ? "replaced" : "started", status: started };
  } catch (error) {
    const after = dependencies.readStatus(coordRoot);
    if (existsSync(stopPath)) {
      return replacing ? stoppedByRequest(after) : stoppedSupervisor(after);
    }
    if (replacing && after.running) return { state: "replaced", status: after };
    return {
      state: "unavailable",
      status: after,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

function stoppedSupervisor(status: SupervisorStatus): EnsureSupervisorResult {
  return {
    state: "unavailable",
    status,
    error: `local supervisor was stopped by a stop request; run \`${resolveBinName()} supervisor start\` to start it again`,
  };
}

function stoppedByRequest(status: SupervisorStatus): EnsureSupervisorResult {
  return {
    state: "unavailable",
    status,
    error: "local supervisor was stopped by a stop request during its replacement",
  };
}

/** Where a launcher asks a stale supervisor to hand over. */
export function supervisorReplacePath(coordRoot: string): string {
  return resolve(supervisorPaths(coordRoot).root, "replace.json");
}

/**
 * The relaunch the detached daemon entrypoint uses after a code change or a
 * replacement request: start a supervisor from the newly installed code with
 * the same settings, unless something else already started one or a stop
 * request arrived.
 */
export async function relaunchSupervisor(
  coordRoot: string,
  options: { intervalMs?: number; idleExitMs?: number; keepAlive?: boolean } = {},
): Promise<void> {
  if (readSupervisorStatus(coordRoot).liveness !== "stopped") return;
  if (existsSync(supervisorPaths(coordRoot).stop)) return;
  await spawnSupervisor(coordRoot, { ...options, honorStop: true });
}

export type SupervisorStopResult = SupervisorStatus & ServiceStopFields;

/** Windows has no graceful SIGTERM, so the durable request alone stops it there. */
export function requestSupervisorStop(
  coordRootRaw: string,
  dependencies: ServiceProcessDependencies = {},
): SupervisorStopResult {
  const coordRoot = resolve(coordRootRaw);
  const legacyPaths = resourcePaths(coordRoot);
  if (existsSync(legacyPaths.service) || existsSync(legacyPaths.lease))
    requestResourceServiceStop(coordRoot, dependencies);
  const read = () => readSupervisorStatus(coordRoot, Date.now(), dependencies);
  return requestServiceStop(read(), read, supervisorPaths(coordRoot).stop, dependencies, {
    signal: process.platform !== "win32",
  });
}

export async function runSupervisor(
  input: RunSupervisorInput,
): Promise<SupervisorServiceStatusRecord> {
  const coordRoot = resolve(input.coordRoot);
  const current = readSupervisorStatus(coordRoot);
  if (current.liveness !== "stopped") throw startRefusal(current.record?.pid, current.liveness);
  const paths = supervisorPaths(coordRoot);
  const intervalMs = normalizeInterval(input.intervalMs);
  const idleExitMs = normalizeIdleExit(input.idleExitMs);
  const keepAlive = input.keepAlive ?? false;
  const now = input.now ?? (() => new Date());
  const wait = input.wait ?? delay;
  const pendingStopError = () =>
    new Error("local supervisor has a pending stop request; not starting");
  // An automatic start never deletes or overrides a stop request: it checks
  // before and again after taking the lease, and the loop honors one that
  // lands later. Only an explicit start clears the request.
  if (input.honorStop && existsSync(paths.stop)) throw pendingStopError();
  input.beforeLease?.();
  const lease = acquireServiceLease(paths.lease, startRefusal);
  if (input.honorStop) {
    if (existsSync(paths.stop)) {
      lease.release();
      throw pendingStopError();
    }
  } else rmSync(paths.stop, { force: true });
  const replacePath = supervisorReplacePath(coordRoot);
  // Any request left behind targets an earlier generation.
  clearReplacementRequest(replacePath);
  const codeWatch = input.codeWatch ?? watchCodeIdentity();
  let codeChanged = false;
  const codeChangeConfirmed = (): boolean => {
    if (codeChanged) return true;
    const change = codeWatch.poll();
    if (!change) return false;
    codeChanged = true;
    log(coordRoot, "supervisor.code_changed", {
      message: codeChangeMessage(change),
      from_code: change.from,
      to_code: change.to,
    });
    return true;
  };
  let replacementRequested = false;
  // Leave the loop for newer code: this supervisor saw the change, or a
  // launcher asked it to hand over.
  const handoverDue = (): boolean => {
    if (codeChangeConfirmed()) return true;
    if (!replacementRequested && replacementRequestedFor(replacePath, status.nonce)) {
      replacementRequested = true;
      log(coordRoot, "supervisor.replacement_requested", {
        message: "replacement requested by a launcher on newer code; exiting for restart",
      });
    }
    return replacementRequested;
  };
  const startedAt = now().toISOString();
  const startToken = processStartToken(process.pid);
  const status: SupervisorServiceStatusRecord = {
    schema_version: SUPERVISOR_STATUS_SCHEMA_VERSION,
    pid: process.pid,
    ...(startToken ? { start_token: startToken } : {}),
    running_build: installedHarneryBuild(),
    host: hostname(),
    nonce: lease.nonce,
    state: "starting",
    started_at: startedAt,
    heartbeat_at: startedAt,
    interval_ms: intervalMs,
    keep_alive: keepAlive,
    idle_exit_ms: idleExitMs,
    cycle_count: 0,
    code: codeWatch.initial,
  };
  let stopping = false;
  let previousResource: ResourceSamplerState | undefined;
  let history = readSupervisorHistory(coordRoot);
  let findings = readSupervisorFindings(coordRoot);
  let coordination = collectCoordinationHealthSnapshot(coordRoot, now());
  // The observer is the only reader that sees consecutive samples, so it is the
  // only writer of the pressure assessment. Trend needs recent samples and a
  // restart deliberately starts with none, which reports an unknown trend
  // rather than a guessed one.
  // The control state is now a cheap witnessed read in both states, so the
  // observer can watch it every cycle. A single non-active sample is a normal
  // boundary between two appends; the finding needs two, so keep a short run.
  const ledgerObservations: LedgerControlStateObservationV1[] = [];
  const priorPressure = readSupervisorPressure(coordRoot);
  let pressureHysteresis = priorPressure?.assessment.hysteresis ?? null;
  const observerGeneration = `${process.pid}:${startedAt}`;
  const logs = new SupervisorLogCollector(coordRoot);
  const sampleProcessorLoad = createProcessorLoadSampler();
  const agentLoad = createAgentLoadCycle(coordRoot);
  let liveRows: ReturnType<typeof readLiveCoordinationRows> = [];
  const loggedLoadNotices = new Set<string>();
  // Live-display rows expire within the hour, but nothing else deletes their
  // generation files. Left alone the directory grows without bound and every
  // dashboard read pays for the residue, so the supervisor sweeps it.
  let lastLiveDisplaySweepMs = 0;
  const writeStatus = () => {
    status.heartbeat_at = now().toISOString();
    writePrivateJsonAtomic(paths.service, status);
  };
  const requestStop = () => {
    stopping = true;
    status.state = "stopping";
    writeStatus();
  };
  process.on("SIGINT", requestStop);
  process.on("SIGTERM", requestStop);
  status.state = "running";
  writeStatus();
  log(coordRoot, "supervisor.started", {
    pid: process.pid,
    interval_ms: intervalMs,
    idle_exit_ms: idleExitMs,
    keep_alive: keepAlive,
  });
  try {
    while (!stopping && !existsSync(paths.stop) && !handoverDue()) {
      const cycleStarted = performance.now();
      try {
        const cycleNow = now();
        if (cycleNow.getTime() - lastLiveDisplaySweepMs >= LIVE_DISPLAY_SWEEP_INTERVAL_MS) {
          lastLiveDisplaySweepMs = cycleNow.getTime();
          try {
            const swept = janitorLiveDisplayV3(coordRoot, now);
            if (swept.removed > 0) log(coordRoot, "supervisor.live_display_swept", { ...swept });
          } catch (error) {
            log(coordRoot, "supervisor.live_display_sweep_error", {}, error);
          }
        }
        const serviceHealth = collectServiceHealth(coordRoot, status);
        // One read of the live rows serves process ownership and load by agent.
        // A blocked ledger route reads as no rows for a moment, so the last
        // answer stands until the next one.
        const rows = readLiveCoordinationRows(coordRoot);
        if (rows.length > 0) liveRows = rows;
        // Read before the sampler walks the process table and adds its own work.
        const processorLoad = await sampleProcessorLoad(now().getTime());
        const resource = sampleResources(coordRoot, previousResource, {
          backgroundHost: true,
          sessionOwners: sessionOwnersFromRows(rows),
          services: [
            { pid: process.pid, id: "supervisor" },
            ...serviceHealth.consumers.map((consumer) => ({
              pid: consumer.pid,
              id: consumer.id,
            })),
          ],
        });
        previousResource = resource.state;
        resource.snapshot.machine.cpu_runnable_per_processor =
          processorLoad?.runnable_per_processor ?? null;
        writePrivateJsonAtomic(resourcePaths(coordRoot).snapshot, resource.snapshot);
        const logFeed = await logs.collect(cycleNow);
        writePrivateJsonAtomic(paths.log_feed, logFeed);
        const hookHealth = projectHookHealth(logFeed, cycleNow);
        writeSupervisorHookHealth(coordRoot, hookHealth);
        const activity = collectSupervisorActivitySnapshot(coordRoot, cycleNow);
        writePrivateJsonAtomic(paths.activity, activity);
        const hooks = collectHookHealth(resource.snapshot);
        const historyResult = updateSupervisorHistory(history, resource.snapshot);
        history = historyResult.history;
        if (historyResult.changed) writePrivateJsonAtomic(paths.history, history);
        if (historyResult.changed)
          coordination = collectCoordinationHealthSnapshot(coordRoot, cycleNow);
        writePrivateJsonAtomic(paths.coordination_health, coordination);
        const ledgerControl = observeLedgerControlState(coordRoot, cycleNow);
        const ledgerControlState: LedgerControlStateFindingInputV1 = {
          current: ledgerControl.observation,
          previous: [...ledgerObservations].reverse(),
          capability: ledgerControl.capability,
        };
        ledgerObservations.push(ledgerControl.observation);
        if (ledgerObservations.length > LEDGER_OBSERVATION_LIMIT) ledgerObservations.shift();
        const priorActiveFindingIds = new Set(findings?.active.map((finding) => finding.id) ?? []);
        const priorTransitionKeys = new Set(
          findings?.transitions.map((finding) => `${finding.id}:${finding.state}`) ?? [],
        );
        findings = updateSupervisorFindings({
          previous: findings,
          resource: resource.snapshot,
          services: serviceHealth.services,
          hooks,
          history,
          logFeed,
          hookHealth,
          coordination,
          activity,
          ledgerControlState,
          now: cycleNow,
        });
        writePrivateJsonAtomic(paths.findings, findings);
        const assessment = assessPressure({
          snapshot: resource.snapshot,
          history: pressureHistoryFromSupervisor(history.points),
          findings: findings.active,
          findings_capability: { source_kind: "supervisor-findings", state: "supported" },
          prior: pressureHysteresis,
          observer_generation: observerGeneration,
          // Read the clock after sampling. `cycleNow` predates the snapshot, so
          // using it here dates the sample in the future and publishes a
          // negative age that the status reader rejects as malformed.
          now_ms: now().getTime(),
        });
        writePrivateJsonAtomic(paths.pressure, {
          schema_version: SUPERVISOR_PRESSURE_SCHEMA_VERSION,
          published_at: cycleNow.toISOString(),
          observer_generation: observerGeneration,
          assessment,
          prior_hysteresis: pressureHysteresis,
        } satisfies SupervisorPressureRecord);
        const priorPressureState = pressureHysteresis?.state ?? null;
        if (assessment.state !== priorPressureState) {
          // The sample log carries only cycle timings, so without this record
          // a past elevated episode cannot be explained after it clears.
          log(coordRoot, "supervisor.pressure_transition", {
            from_state: priorPressureState ?? "none",
            to_state: assessment.state,
            scope: assessment.scope,
            limiting_resource: assessment.limiting_resource,
            recommended_action: assessment.recommended_action,
            reasons: assessment.reasons.map((reason) => `${reason.code}: ${reason.summary}`),
          });
        }
        pressureHysteresis = assessment.hysteresis;
        try {
          const record = agentLoad({
            rows: liveRows,
            processes: resource.process_table ?? null,
            load: processorLoad,
            nowMs: now().getTime(),
          });
          for (const session of record.sessions) {
            const notice = session.notice;
            if (!notice || loggedLoadNotices.has(notice.id)) continue;
            if (loggedLoadNotices.size >= LOGGED_LOAD_NOTICE_LIMIT) loggedLoadNotices.clear();
            loggedLoadNotices.add(notice.id);
            log(coordRoot, "supervisor.load_notice", {
              kind: notice.kind,
              agent: session.name ?? "unnamed",
              heavy_jobs: session.heavy_jobs.length,
              runnable_per_processor: processorLoad?.runnable_per_processor ?? -1,
            });
          }
        } catch (error) {
          log(coordRoot, "supervisor.agent_load_error", {}, error);
        }
        mkdirSync(paths.timelines, { recursive: true, mode: stateDirMode() });
        mkdirSync(paths.explanations, { recursive: true, mode: stateDirMode() });
        const projectionUpdates = [
          ...findings.active.filter((finding) => !priorActiveFindingIds.has(finding.id)),
          ...findings.transitions.filter(
            (finding) => !priorTransitionKeys.has(`${finding.id}:${finding.state}`),
          ),
        ];
        for (const finding of projectionUpdates) {
          const relatedSources = coordination.recent_events.filter((source) => {
            const delta = Math.abs(
              Date.parse(source.observed_at) - Date.parse(finding.observed_at),
            );
            return Number.isFinite(delta) && delta <= 5 * 60_000;
          });
          writePrivateJsonAtomic(
            resolve(paths.timelines, `${finding.id}.json`),
            buildSupervisorTimeline(finding, relatedSources),
          );
          writePrivateJsonAtomic(
            resolve(paths.explanations, `${finding.id}.json`),
            explainSupervisorFinding(finding),
          );
        }
        const retainedFindingIds = new Set([
          ...findings.active.map((finding) => finding.id),
          ...findings.transitions.map((finding) => finding.id),
        ]);
        pruneProjectionDirectory(paths.timelines, retainedFindingIds);
        pruneProjectionDirectory(paths.explanations, retainedFindingIds);
        const attributedAgentCount = resource.snapshot.groups.filter(
          (group) => group.kind === "agent",
        ).length;
        const idle = serviceHealth.consumers.length === 0 && attributedAgentCount === 0;
        if (!keepAlive && idle) status.idle_since ??= now().toISOString();
        else status.idle_since = undefined;
        const snapshot: SupervisorSnapshot = {
          schema_version: SUPERVISOR_SNAPSHOT_SCHEMA_VERSION,
          sampled_at: resource.snapshot.sampled_at,
          sequence: status.cycle_count + 1,
          collector_duration_ms: round1(performance.now() - cycleStarted),
          resource_sample_duration_ms: resource.snapshot.sample_duration_ms,
          services: serviceHealth.services,
          hooks,
          active_finding_count: findings.active.length,
          history_point_count: history.points.length,
          log_record_count: logFeed.total_records,
          live_consumer_count: serviceHealth.consumers.length,
          attributed_agent_count: attributedAgentCount,
        };
        writePrivateJsonAtomic(paths.snapshot, snapshot);
        status.cycle_count += 1;
        status.last_cycle_at = snapshot.sampled_at;
        status.last_cycle_duration_ms = snapshot.collector_duration_ms;
        status.last_error_code = undefined;
        log(coordRoot, "supervisor.sample", {
          cycle_count: status.cycle_count,
          duration_ms: snapshot.collector_duration_ms,
          resource_cpu_ms: resource.snapshot.collector_cpu_ms,
          visible_processes: resource.snapshot.visible_process_count,
          services: serviceHealth.services.length,
          hooks: hooks.length,
          findings: findings.active.length,
          log_records: logFeed.total_records,
          hook_health_records: hookHealth.source_record_count,
        });
        if (
          !keepAlive &&
          status.idle_since &&
          now().getTime() - Date.parse(status.idle_since) >= idleExitMs
        ) {
          log(coordRoot, "supervisor.idle_exit", { idle_exit_ms: idleExitMs });
          break;
        }
      } catch (error) {
        status.last_error_code = supervisorErrorCode(error);
        status.state = "error";
        log(coordRoot, "supervisor.sample_error", { reason_code: status.last_error_code }, error);
      }
      if (status.state === "error") status.state = "running";
      writeStatus();
      if (input.maxCycles !== undefined && status.cycle_count >= input.maxCycles) break;
      const remaining = Math.max(0, intervalMs - (performance.now() - cycleStarted));
      if (!stopping && !existsSync(paths.stop)) await wait(remaining);
    }
  } finally {
    process.off("SIGINT", requestStop);
    process.off("SIGTERM", requestStop);
    status.state = "stopped";
    status.stopped_at = now().toISOString();
    status.idle_since = undefined;
    // A stop request (durable file or signal) is someone else's decision and
    // never relaunches; a launcher that replaces a stale supervisor starts the
    // new one itself.
    const relaunching =
      (codeChanged || replacementRequested) && !stopping && !existsSync(paths.stop);
    if (relaunching) status.exit_reason = codeChanged ? "code_changed" : "replacement_requested";
    clearReplacementRequest(replacePath);
    writeStatus();
    log(coordRoot, "supervisor.stopped", {
      cycle_count: status.cycle_count,
      ...(status.exit_reason ? { exit_reason: status.exit_reason } : {}),
    });
    lease.release();
    if (relaunching && input.relaunch) {
      try {
        await input.relaunch();
      } catch (error) {
        log(coordRoot, "supervisor.relaunch_error", {}, error);
      }
    }
    await closeProcessLoggers();
  }
  return status;
}

const LEDGER_OBSERVATION_LIMIT = 8;
const LOGGED_LOAD_NOTICE_LIMIT = 500;

function pruneProjectionDirectory(
  directory: string,
  retainedFindingIds: ReadonlySet<string>,
): void {
  for (const file of readdirSync(directory)) {
    if (!file.endsWith(".json")) continue;
    const findingId = file.slice(0, -5);
    if (!retainedFindingIds.has(findingId)) rmSync(resolve(directory, file), { force: true });
  }
}

function startRefusal(pid: number | undefined, liveness: ServiceLiveness): Error {
  return serviceStartRefusal(
    "local supervisor",
    `${resolveBinName()} supervisor stop`,
    pid,
    liveness,
  );
}

async function stopLegacyResourceObserver(coordRoot: string): Promise<void> {
  const legacy = readResourceServiceStatus(coordRoot);
  if (legacy.liveness === "stopped") return;
  requestResourceServiceStop(coordRoot);
  const deadline = Date.now() + 2_000;
  while (readResourceServiceStatus(coordRoot).liveness !== "stopped" && Date.now() < deadline)
    await delay(50);
  if (readResourceServiceStatus(coordRoot).liveness !== "stopped")
    throw new Error(
      "legacy resource observer has not stopped after its durable stop request; its process identity may be unknown",
    );
}

function log(
  coordRoot: string,
  event: string,
  fields: Record<string, unknown>,
  error?: unknown,
): void {
  try {
    const logger = processLogger(coordRoot, "supervisor");
    if (error) logger.error(event, legacyLogFields(fields), error);
    else logger.info(event, legacyLogFields(fields));
  } catch {
    // Observability must never break the supervisor loop.
  }
}

function supervisorErrorCode(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  if (/procfs|\/proc\//i.test(message)) return "procfs_read_failed";
  if (/permission|EACCES|EPERM/i.test(message)) return "permission_denied";
  if (/log/i.test(message)) return "log_collection_failed";
  return "collection_failed";
}

function normalizeInterval(value: number | undefined): number {
  const interval = value ?? SUPERVISOR_DEFAULT_INTERVAL_MS;
  if (
    !Number.isFinite(interval) ||
    interval < SUPERVISOR_MIN_INTERVAL_MS ||
    interval > SUPERVISOR_MAX_INTERVAL_MS
  ) {
    throw new Error(
      `supervisor interval must be ${SUPERVISOR_MIN_INTERVAL_MS}-${SUPERVISOR_MAX_INTERVAL_MS} ms`,
    );
  }
  return Math.round(interval);
}

function normalizeIdleExit(value: number | undefined): number {
  const idle = value ?? SUPERVISOR_DEFAULT_IDLE_EXIT_MS;
  if (
    !Number.isFinite(idle) ||
    idle < SUPERVISOR_MIN_IDLE_EXIT_MS ||
    idle > SUPERVISOR_MAX_IDLE_EXIT_MS
  ) {
    throw new Error(
      `supervisor idle exit must be ${SUPERVISOR_MIN_IDLE_EXIT_MS}-${SUPERVISOR_MAX_IDLE_EXIT_MS} ms`,
    );
  }
  return Math.round(idle);
}

function delay(milliseconds: number): Promise<void> {
  return new Promise((resolveDelay) => setTimeout(resolveDelay, milliseconds));
}

function round1(value: number): number {
  return Math.round(value * 10) / 10;
}
