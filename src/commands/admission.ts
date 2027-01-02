// `admission`: inspect the machine-wide admission queues, or run an arbitrary
// command while holding a slot on a named resource. The queue mechanics live
// in src/lib/admission.ts; this command owns flag parsing, human/JSON
// rendering, and exit-code propagation for the wrapped child process. Jobs
// that outlive their client (`--durable`, `--detach`) are in admission-jobs.ts.

import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { type Command, Option } from "commander";
import type { EmitContext } from "../commander.ts";
import { readAdmissionConfig, resolveBinName, resolveTimeZone } from "../core/config.ts";
import {
  type AdmissionChild,
  type AdmissionEntry,
  type AdmissionStatus,
  AdmissionTimeoutError,
  acquireAdmission,
  admissionBaseDir,
  admissionStatus,
  describeAdmissionHolder,
  listAdmissionResources,
} from "../lib/admission.ts";
import {
  type AdmissionHistoryGroup,
  type AdmissionHistoryRecord,
  type AdmissionReleaseResult,
  readAdmissionHistory,
  resolveAdmissionHistoryDir,
  summarizeAdmissionHistory,
} from "../lib/admission-history.ts";
import { describeHoldLimit, WaitAnnouncer } from "../lib/admission-wait-message.ts";
import {
  classifyJob,
  DURABLE_JOB_LOG_FILENAME,
  DURABLE_JOB_STDOUT_FILENAME,
  type DurableJobReport,
  formatJobAge,
  jobExitCode,
  listJobs,
} from "../lib/durable-job.ts";
import { parseDurationMs } from "../lib/duration.ts";
import { coordEnv } from "../lib/env.ts";
import { startToken } from "../lib/process-identity.ts";
import {
  announceJob,
  callerIdentity,
  cancelJob,
  describeError,
  followJob,
  HELD_ENV,
  heldResources,
  jobsBaseDir,
  launchJob,
  setExit,
  superviseJob,
} from "./admission-jobs.ts";

interface AdmissionStatusOpts {
  resource?: string;
  json?: boolean;
}

interface AdmissionRunOpts {
  resource: string;
  capacity?: string;
  timeout?: string;
  label?: string;
  projectRoot?: string;
  detach?: boolean;
  durable?: boolean;
  json?: boolean;
}

interface AdmissionSuperviseOpts {
  jobDir: string;
  timeout?: string;
}

interface AdmissionWaitOpts {
  timeout?: string;
  json?: boolean;
}

interface AdmissionHistoryOpts {
  resource?: string;
  since?: string;
  label?: string;
  list?: boolean;
  limit?: string;
  json?: boolean;
}

interface AdmissionJobsOpts {
  json?: boolean;
  limit?: string;
}

const LABEL_MAX_CHARS = 80;
const WAIT_POLL_MS = 2_000;
const DEFAULT_WAIT_TIMEOUT_MINUTES = 120;
const DEFAULT_JOBS_LIMIT = 20;
const DEFAULT_WAIT_MINUTES = 60;
/** A durable job costs nobody anything while it queues, so it can wait half a day. */
const DURABLE_WAIT_MINUTES = 720;

/** Run a command with inherited stdio and report how it ended. Never throws. */
async function runChild(
  emit: EmitContext,
  commandArgs: string[],
  env: NodeJS.ProcessEnv,
  onStart?: (command: AdmissionChild) => void,
): Promise<AdmissionReleaseResult> {
  const [executable, ...childArgs] = commandArgs;
  try {
    const outcome = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
      (resolvePromise, rejectPromise) => {
        const child = spawn(executable as string, childArgs, {
          windowsHide: true,
          stdio: "inherit",
          shell: false,
          env,
        });
        const { pid } = child;
        child.on("error", (error) => {
          if (pid === undefined) rejectPromise(error);
        });
        child.on("exit", (code, signal) => resolvePromise({ code, signal }));
        if (pid === undefined || !onStart) return;
        const start = startToken(pid);
        onStart({ pid, ...(start ? { start } : {}) });
      },
    );
    if (outcome.signal !== null) {
      emit.error({
        code: "admission_child_signal",
        message: `${executable} was terminated by signal ${outcome.signal}`,
      });
    }
    return { exitCode: outcome.code, signal: outcome.signal };
  } catch (err: unknown) {
    emit.error({
      code: "admission_spawn_error",
      message: `cannot run ${executable}: ${describeError(err)}`,
    });
    return { exitCode: 1 };
  }
}

/** Parse "30m", "24h", or "7d" into milliseconds; undefined means invalid. */
function parseLookback(raw: string): number | undefined {
  return parseDurationMs(raw) ?? undefined;
}

function formatSingleLineLabel(raw: string | undefined): string {
  const flat = (raw ?? "").replace(/\s+/g, " ").trim();
  return flat || "(no label)";
}

function describeHistoryGroup(group: AdmissionHistoryGroup): string {
  const outcomes = Object.entries(group.outcomes)
    .filter(([outcome]) => outcome !== "released")
    .map(([outcome, count]) => `${count} ${outcome}`);
  const hold =
    group.hold_ms !== null
      ? `held p50 ${formatJobAge(group.hold_ms.p50)}, p90 ${formatJobAge(group.hold_ms.p90)}`
      : "no completed holds";
  return (
    `  ${formatSingleLineLabel(group.label)}: ${group.count} run(s), ${group.queued} queued; ` +
    `waited p50 ${formatJobAge(group.wait_ms.p50)}, p90 ${formatJobAge(group.wait_ms.p90)}, ` +
    `max ${formatJobAge(group.wait_ms.max)}, total ${formatJobAge(group.wait_ms.total)}; ${hold}` +
    (outcomes.length > 0 ? `; ${outcomes.join(", ")}` : "")
  );
}

function describeHistoryRecord(record: AdmissionHistoryRecord): string {
  const bits = [
    record.outcome,
    `waited ${formatJobAge(record.wait_ms)}`,
    ...(record.hold_ms !== undefined ? [`held ${formatJobAge(record.hold_ms)}`] : []),
    ...(record.exit_code !== undefined && record.exit_code !== null
      ? [`exit ${record.exit_code}`]
      : []),
    ...(record.signal ? [`signal ${record.signal}`] : []),
  ];
  const behind = record.waited_behind?.length
    ? ` (behind: ${record.waited_behind.map((b) => formatSingleLineLabel(b)).join(", ")})`
    : "";
  const who = record.agent ? ` (agent-${formatSingleLineLabel(record.agent)})` : "";
  return `  ${record.ended_at} ${record.resource} ${formatSingleLineLabel(record.label)}${who}: ${bits.join(", ")}${behind}`;
}

/** Parse an integer flag with a bounded range; undefined means invalid. */
function parseBoundedInt(
  raw: string | undefined,
  fallback: number,
  min: number,
  max: number,
): number | undefined {
  if (raw === undefined) return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < min || value > max) return undefined;
  return value;
}

function describeEntry(entry: AdmissionEntry): string {
  const since = entry.acquired_at ?? entry.created_at;
  return `${describeAdmissionHolder(entry)} since ${since}`;
}

function logResourceStatus(emit: EmitContext, status: AdmissionStatus): void {
  emit.log(
    `${status.resource}: ${status.holders.length} holder(s), ${status.waiters.length} waiter(s)`,
    "info",
  );
  for (const holder of status.holders) emit.log(`  holding: ${describeEntry(holder)}`, "info");
  for (const waiter of status.waiters) {
    const held =
      waiter.hold?.reason === "cpu"
        ? ", next in line, held back by processor load"
        : waiter.hold
          ? ", next in line, held back by memory pressure"
          : "";
    emit.log(`  waiting: ${describeEntry(waiter)}${held}`, "info");
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolvePromise) => setTimeout(resolvePromise, ms));
}

/** One-line job summary shared by `jobs`, `wait`, and `status`. */
function describeJobReport(report: DurableJobReport, nowMs: number): string {
  const label = report.label || "(no label)";
  const resource = report.resource ?? "(no resource)";
  const bits: string[] = [`${report.state}`, `resource ${resource}`];
  if (report.terminal) {
    bits.push(
      report.signal !== null
        ? `killed by ${report.signal}`
        : `exit ${report.exit_code ?? "unknown"}`,
    );
  } else if (report.state === "unsupervised") {
    bits.push(
      `supervisor pid ${report.pid ?? "unknown"} is gone`,
      `command pid ${report.child?.pid ?? "unknown"} still runs and keeps its slot`,
    );
  } else if (report.state === "dead") {
    bits.push(`pid ${report.pid ?? "unknown"} not running`);
  } else {
    bits.push(`pid ${report.pid ?? "unknown"}`);
  }
  if (report.heartbeat_age_ms !== null) {
    bits.push(`heartbeat ${formatJobAge(report.heartbeat_age_ms)} ago`);
  }
  const startedMs = report.started_at !== null ? Date.parse(report.started_at) : Number.NaN;
  if (!Number.isNaN(startedMs)) bits.push(`age ${formatJobAge(nowMs - startedMs)}`);
  return `job ${report.job_id ?? "(no id)"}: ${bits.join(", ")} — ${label}`;
}

export function registerAdmissionCommand(program: Command, emit: EmitContext): void {
  // The name this CLI was started as; a project's setting can name another one.
  const bin = (projectRoot?: string): string => program.name() || resolveBinName(projectRoot);
  const admission = program
    .command("admission")
    .description(
      "Machine-wide admission control for heavy jobs: inspect the per-resource " +
        "slot queues, run a command while holding a slot, or run it as a " +
        "durable job that survives losing its client.",
    )
    .enablePositionalOptions();

  // ------------------------------------------------------------------ status
  admission
    .command("status")
    .description(
      "Show holders and waiters per admission resource, plus any detached jobs " +
        "still in flight. Queues prune dead-PID, expired, and torn entries as a " +
        "side effect of being listed.",
    )
    .option("--resource <name>", "Show one resource instead of all of them.")
    .option("--json", "Emit { resources: [...], jobs: [...] } as JSON.")
    .addHelpText("after", "\nExit codes: 0 always (reporting only) · 1 usage error.")
    .action((opts: AdmissionStatusOpts) => {
      const dir = admissionBaseDir();
      const resources = opts.resource !== undefined ? [opts.resource] : listAdmissionResources(dir);
      const statuses = resources.map((resource) => admissionStatus({ dir, resource }));
      const nowMs = Date.now();
      const liveJobs = listJobs(jobsBaseDir())
        .map((entry) => entry.report)
        .filter((report): report is DurableJobReport => report !== null && !report.terminal)
        .filter(
          (report) =>
            report.state !== "dead" &&
            (opts.resource === undefined || report.resource === opts.resource),
        );
      if (opts.json) {
        emit.data({
          resources: statuses.map((status) => ({
            resource: status.resource,
            holders: status.holders,
            waiters: status.waiters,
          })),
          jobs: liveJobs,
        });
        return;
      }
      const active = statuses.filter(
        (status) => status.holders.length > 0 || status.waiters.length > 0,
      );
      if (active.length === 0 && liveJobs.length === 0) {
        emit.log(
          opts.resource !== undefined
            ? `no admission activity on ${opts.resource}`
            : "no admission activity",
          "info",
        );
        return;
      }
      for (const status of active) logResourceStatus(emit, status);
      if (liveJobs.length > 0) {
        emit.log(`detached jobs in flight: ${liveJobs.length}`, "info");
        for (const report of liveJobs) emit.log(`  ${describeJobReport(report, nowMs)}`, "info");
      }
    });

  // --------------------------------------------------------------------- run
  admission
    .command("run")
    .description(
      "Acquire one slot on an admission resource, run <command...> with inherited " +
        "stdio (no shell — the first token is the executable), then release the " +
        "slot and propagate the child's exit code. Everything after -- reaches " +
        "the child untouched. With --durable or --detach the command instead becomes " +
        "a job that carries on when this client is stopped.",
    )
    .passThroughOptions()
    .requiredOption("--resource <name>", 'Admission resource to queue on, e.g. "browser-qa".')
    .option("--capacity <n>", "Concurrent holders this machine should allow (1-32; default 1).")
    .option(
      "--timeout <minutes>",
      "Maximum admission wait before giving up (1-1440; default 60, or 720 with " +
        "--durable). Never limits the command itself.",
    )
    .option(
      "--label <text>",
      "Holder description shown in status listings (default: the command itself).",
    )
    .option(
      "--project-root <dir>",
      "Read admission settings from this project's .harnery/config.jsonc instead of " +
        "the nearest one (for callers inside a nested checkout).",
    )
    .option(
      "--durable",
      "Stay attached to a job that does not depend on this client: its output and " +
        "exit code arrive here, but a shell time limit or a closed terminal stops " +
        "only the client. Reconnect with admission attach <job-dir>. Ctrl-C cancels.",
    )
    .option(
      "--detach",
      "Launch the command as a durable job: a detached supervisor holds the slot, " +
        "runs the command, and records the outcome on disk. Prints the job id and " +
        "job directory and returns immediately; losing the client no longer kills " +
        "the job. Reconnect with admission wait <job-dir>.",
    )
    .option("--json", "With --detach, print the job envelope as JSON.")
    .argument("<command...>", "Command to run while holding the slot.")
    .addHelpText(
      "after",
      "\nExit codes (foreground): the child's exit code · 4 admission timeout · " +
        "1 usage error, spawn failure, or child killed by a signal." +
        "\nExit codes (--durable): the child's exit code · 128+N killed by signal N · " +
        "130 cancelled · 4 admission timeout · 6 the job's supervisor died or never started · " +
        "1 usage error or launch failure." +
        "\nExit codes (--detach): 0 once the job is launched · 1 usage error or " +
        "launch failure. The job's own outcome comes from admission wait.",
    )
    .action(async (commandArgs: string[], opts: AdmissionRunOpts) => {
      const resourceConfig = readAdmissionConfig(opts.projectRoot)?.resources[opts.resource];
      const capacity = parseBoundedInt(opts.capacity, resourceConfig?.capacity ?? 1, 1, 32);
      if (capacity === undefined) {
        emit.error({
          code: "admission_usage",
          message: "--capacity must be an integer between 1 and 32",
        });
        process.exitCode = 1;
        return;
      }
      if (opts.durable && opts.detach) {
        emit.error({
          code: "admission_usage",
          message: "--durable stays attached and --detach does not; pass only one of them",
        });
        setExit(emit, 1);
        return;
      }
      const timeoutMinutes = parseBoundedInt(
        opts.timeout,
        resourceConfig?.timeout_minutes ??
          (opts.durable ? DURABLE_WAIT_MINUTES : DEFAULT_WAIT_MINUTES),
        1,
        1440,
      );
      if (timeoutMinutes === undefined) {
        emit.error({
          code: "admission_usage",
          message: "--timeout must be an integer number of minutes between 1 and 1440",
        });
        process.exitCode = 1;
        return;
      }
      const joined = commandArgs.join(" ").replace(/\s+/g, " ").trim();
      const label =
        opts.label !== undefined
          ? opts.label.replace(/\s+/g, " ").trim()
          : joined.length > LABEL_MAX_CHARS
            ? `${joined.slice(0, LABEL_MAX_CHARS - 3)}...`
            : joined;

      // A nested run on a resource this process tree already holds would wait
      // on its own parent forever, and HARNERY_ADMISSION_SKIP=1 opts one
      // command out on purpose. Both run the command directly.
      const held = heldResources();
      if (coordEnv("ADMISSION_SKIP") === "1" || held.includes(opts.resource)) {
        const result = await runChild(emit, commandArgs, process.env);
        process.exitCode = result.exitCode ?? 1;
        return;
      }

      if (opts.detach || opts.durable) {
        const launched = await launchJob(emit, {
          argv: commandArgs,
          resource: opts.resource,
          capacity,
          label,
          timeoutMinutes,
          ...(opts.projectRoot ? { projectRoot: opts.projectRoot } : {}),
          ...(resourceConfig?.defer_on_pressure
            ? { defer_on_pressure: resourceConfig.defer_on_pressure }
            : {}),
          ...(resourceConfig?.defer_on_cpu ? { defer_on_cpu: resourceConfig.defer_on_cpu } : {}),
          ...(opts.durable ? { output: "split" as const } : {}),
        });
        if (!launched) return;
        const { jobId, jobDir, pid } = launched;
        if (opts.durable) {
          announceJob(jobDir, bin(opts.projectRoot));
          setExit(emit, await followJob(jobDir, { ownsJob: true, bin: bin(opts.projectRoot) }));
          return;
        }
        const logPath = join(jobDir, DURABLE_JOB_LOG_FILENAME);
        emit.log(`detached job ${jobId} (supervisor pid ${pid})`, "info");
        emit.log(`job dir: ${jobDir}`, "info");
        emit.log(`log: ${logPath}`, "info");
        emit.log(`reconnect: ${bin(opts.projectRoot)} admission wait ${jobDir}`, "info");
        if (opts.json) {
          emit.data({
            detached: true,
            job_id: jobId,
            pid,
            job_dir: jobDir,
            log: logPath,
            resource: opts.resource,
          });
        }
        return;
      }

      const dir = admissionBaseDir();
      const owner = callerIdentity(opts.projectRoot);
      const say = (message: string): void => emit.log(message, "info");
      const announcer = new WaitAnnouncer(opts.resource, resolveTimeZone(opts.projectRoot), say);
      let handle: Awaited<ReturnType<typeof acquireAdmission>>;
      try {
        handle = await acquireAdmission(
          { dir, resource: opts.resource, capacity },
          {
            label,
            ...(owner ? { owner } : {}),
            timeoutMs: timeoutMinutes * 60_000,
            hold: {
              ...(resourceConfig?.defer_on_pressure
                ? { memory: resourceConfig.defer_on_pressure }
                : {}),
              ...(resourceConfig?.defer_on_cpu ? { cpu: resourceConfig.defer_on_cpu } : {}),
            },
            onWait: (info) => announcer.update(info),
            onHoldLimit: (hold) => say(describeHoldLimit(hold)),
          },
        );
      } catch (err: unknown) {
        if (err instanceof AdmissionTimeoutError) {
          emit.error({
            code: "admission_timeout",
            message: err.message,
            hint: `${bin(opts.projectRoot)} admission status --resource ${opts.resource} lists current holders`,
          });
          setExit(emit, 4);
          return;
        }
        throw err;
      }

      const childEnv = {
        ...process.env,
        [HELD_ENV]: [...held, opts.resource].join(","),
      };
      let result: AdmissionReleaseResult = {};
      try {
        // Should this process be killed, the slot stays taken until the command ends.
        result = await runChild(emit, commandArgs, childEnv, handle.setChild);
        process.exitCode = result.signal ? 1 : (result.exitCode ?? 1);
      } finally {
        handle.release(result);
      }
    });

  // ----------------------------------------------------------------- history
  admission
    .command("history")
    .description(
      "Report finished slot use: how long work queued for each resource, what it " +
        "waited behind, how long holders kept their slots, and which tickets timed " +
        "out or were abandoned by a process that died. Grouped by resource and " +
        "label, most total wait first; --list shows individual records.",
    )
    .option("--resource <name>", "Report one resource instead of all of them.")
    .option("--since <window>", "Look back this far: 30m, 24h, 7d (default 24h).")
    .option("--label <text>", "Keep records whose label contains this text.")
    .option("--list", "List individual records, newest first, after the summary.")
    .option("--limit <n>", "With --list, how many records to show (1-500; default 20).")
    .option("--json", "Emit { history_dir, since, groups: [...], records: [...] } as JSON.")
    .addHelpText(
      "after",
      "\nHistory is written to $XDG_STATE_HOME/harnery/admission-history (default " +
        "~/.local/state/harnery/admission-history); HARNERY_ADMISSION_HISTORY_DIR " +
        "moves it and HARNERY_ADMISSION_HISTORY=off stops recording." +
        "\nExit codes: 0 always (reporting only) · 1 usage error.",
    )
    .action((opts: AdmissionHistoryOpts) => {
      const lookbackMs = parseLookback(opts.since ?? "24h");
      if (lookbackMs === undefined) {
        emit.error({
          code: "admission_usage",
          message: "--since must look like 30m, 24h, or 7d",
        });
        process.exitCode = 1;
        return;
      }
      const limit = parseBoundedInt(opts.limit, 20, 1, 500);
      if (limit === undefined) {
        emit.error({
          code: "admission_usage",
          message: "--limit must be an integer between 1 and 500",
        });
        process.exitCode = 1;
        return;
      }
      const historyDir = resolveAdmissionHistoryDir(admissionBaseDir());
      const sinceMs = Date.now() - lookbackMs;
      const records = readAdmissionHistory(historyDir, {
        ...(opts.resource !== undefined ? { resource: opts.resource } : {}),
        ...(opts.label !== undefined ? { labelContains: opts.label } : {}),
        sinceMs,
      });
      const groups = summarizeAdmissionHistory(records);
      const newest = [...records].reverse().slice(0, limit);
      if (opts.json) {
        emit.data({
          history_dir: historyDir,
          since: new Date(sinceMs).toISOString(),
          groups,
          records: opts.list ? newest : [],
        });
        return;
      }
      if (historyDir === null) {
        emit.log("admission history recording is off (HARNERY_ADMISSION_HISTORY=off)", "info");
        return;
      }
      if (records.length === 0) {
        emit.log(`no admission history since ${new Date(sinceMs).toISOString()}`, "info");
        return;
      }
      let resource = "";
      for (const group of groups.sort((a, b) => a.resource.localeCompare(b.resource))) {
        if (group.resource !== resource) {
          resource = group.resource;
          const inResource = groups.filter((candidate) => candidate.resource === resource);
          const total = inResource.reduce((sum, candidate) => sum + candidate.wait_ms.total, 0);
          emit.log(
            `${resource}: ${inResource.reduce((sum, candidate) => sum + candidate.count, 0)} ` +
              `run(s), ${formatJobAge(total)} total queue wait`,
            "info",
          );
        }
        emit.log(describeHistoryGroup(group), "info");
      }
      if (opts.list) {
        emit.log(`latest ${newest.length} record(s):`, "info");
        for (const record of newest) emit.log(describeHistoryRecord(record), "info");
      }
    });

  // --------------------------------------------------------------- supervise
  admission
    .command("supervise", { hidden: true })
    .description("Internal: run one durable job record to completion (detach child plumbing).")
    .addOption(
      new Option("--job-dir <dir>", "Job directory to supervise.").makeOptionMandatory().hideHelp(),
    )
    .addOption(new Option("--timeout <minutes>", "Maximum admission wait.").hideHelp())
    .action(async (opts: AdmissionSuperviseOpts) => {
      await superviseJob(emit, opts);
    });

  // ------------------------------------------------------------------ attach
  admission
    .command("attach <job-dir>")
    .description(
      "Reconnect to a job started with --durable: replay its output from the " +
        "beginning, follow it to the end, and exit as the job does. Ctrl-C leaves " +
        "the job running.",
    )
    .addHelpText(
      "after",
      "\nExit codes: the same as admission run --durable · 1 not a durable job record.",
    )
    .action(async (jobDir: string) => {
      const outcome = classifyJob(jobDir);
      if (!outcome.ok || !existsSync(join(jobDir, DURABLE_JOB_STDOUT_FILENAME))) {
        emit.error({
          code: "admission_job_unreadable",
          message: outcome.ok
            ? `${jobDir} was not started with --durable; use admission wait`
            : outcome.error,
        });
        setExit(emit, 1);
        return;
      }
      setExit(emit, await followJob(jobDir, { ownsJob: false, bin: bin() }));
    });

  // ------------------------------------------------------------------ cancel
  admission
    .command("cancel <job-dir>")
    .description(
      "Stop a job you started with --durable or --detach, queued or running, and " +
        "free its slot. Everything it started is asked to stop, then forced after " +
        "10 seconds. Only the agent session that started a job may cancel it; any other " +
        "caller, and a job with no recorded agent, needs --force.",
    )
    .option("--force", "Cancel a job that is not provably yours, when a person asked for it.")
    .addHelpText(
      "after",
      "\nExit codes: 0 stopped, or already ended · 1 unreadable record, not your " +
        "job, or a process that cannot be identified · 5 still stopping after 30 seconds.",
    )
    .action(async (jobDir: string, opts: { force?: boolean }) => {
      setExit(emit, await cancelJob(emit, jobDir, { force: opts.force === true }));
    });

  // -------------------------------------------------------------------- wait
  admission
    .command("wait <job-dir>")
    .description(
      "Reconnect to a detached job and block until it settles. Polls the job " +
        "record every 2s: the record is authoritative, so a client that died and " +
        "came back sees exactly the same outcome.",
    )
    .option(
      "--timeout <minutes>",
      `Maximum time to wait for the job to settle (1-1440; default ${DEFAULT_WAIT_TIMEOUT_MINUTES}).`,
    )
    .option("--json", "Print the job report as JSON.")
    .addHelpText(
      "after",
      "\nExit codes: the job's own exit code once completed · 1 usage error or an " +
        "unreadable job record · 4 the job is dead (it never recorded an end and " +
        "nothing of it runs) · 5 the wait timed out while the job was still running.",
    )
    .action(async (jobDir: string, opts: AdmissionWaitOpts) => {
      const timeoutMinutes = parseBoundedInt(opts.timeout, DEFAULT_WAIT_TIMEOUT_MINUTES, 1, 1440);
      if (timeoutMinutes === undefined) {
        emit.error({
          code: "admission_usage",
          message: "--timeout must be an integer number of minutes between 1 and 1440",
        });
        process.exitCode = 1;
        return;
      }
      const deadline = Date.now() + timeoutMinutes * 60_000;
      let lastState = "";
      while (true) {
        const outcome = classifyJob(jobDir);
        if (!outcome.ok) {
          emit.error({ code: "admission_job_unreadable", message: outcome.error });
          process.exitCode = 1;
          return;
        }
        const report = outcome.report;
        const settled = report.terminal || report.state === "dead";
        if (settled) {
          if (opts.json) emit.data(report);
          emit.log(describeJobReport(report, Date.now()), report.terminal ? "info" : "warn");
          if (!report.terminal) emit.log(`log: ${report.log_path}`, "warn");
          for (const warning of report.warnings) emit.log(`warning: ${warning}`, "warn");
          const exit = jobExitCode(report);
          if (exit !== 0) process.exitCode = exit;
          return;
        }
        // Progress prints on state transitions only; a job that runs for an
        // hour should not scroll a line every two seconds.
        if (report.state !== lastState) {
          lastState = report.state;
          emit.log(describeJobReport(report, Date.now()), "info");
        }
        if (Date.now() >= deadline) {
          if (opts.json) emit.data(report);
          emit.log(`wait timed out after ${timeoutMinutes}m; job is still ${report.state}`, "warn");
          process.exitCode = 5;
          return;
        }
        await sleep(WAIT_POLL_MS);
      }
    });

  // -------------------------------------------------------------------- jobs
  admission
    .command("jobs")
    .description(
      "List recent detached jobs, newest first: id, resource, state, label, age, " +
        "and exit code. A job that lost its supervisor lists as unsupervised " +
        "while its command still runs, and as dead after that.",
    )
    .option("--json", "Emit { dir, jobs: [...] } as JSON.")
    .option("--limit <n>", `Maximum jobs to list (1-500; default ${DEFAULT_JOBS_LIMIT}).`)
    .addHelpText("after", "\nExit codes: 0 always (reporting only) · 1 usage error.")
    .action((opts: AdmissionJobsOpts) => {
      const limit = parseBoundedInt(opts.limit, DEFAULT_JOBS_LIMIT, 1, 500);
      if (limit === undefined) {
        emit.error({
          code: "admission_usage",
          message: "--limit must be an integer between 1 and 500",
        });
        process.exitCode = 1;
        return;
      }
      const base = jobsBaseDir();
      const entries = listJobs(base).slice(0, limit);
      if (opts.json) {
        emit.data({ dir: base, jobs: entries });
        return;
      }
      if (entries.length === 0) {
        emit.log(`no detached jobs under ${base}`, "info");
        return;
      }
      const nowMs = Date.now();
      for (const entry of entries) {
        if (entry.report === null) {
          emit.log(`job ${entry.job_id}: unreadable (${entry.error ?? "no status"})`, "warn");
          continue;
        }
        emit.log(describeJobReport(entry.report, nowMs), entry.report.terminal ? "info" : "warn");
      }
    });
}
