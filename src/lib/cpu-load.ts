/**
 * One reading of processor oversubscription: how many tasks want a processor
 * for each processor there is. 1.0 is a fully used machine with nobody
 * waiting, which is what a heavy job should look like. 2.0 means half of the
 * tasks that could run are waiting.
 *
 * Utilization cannot tell those apart, because it stops at 100%. Linux
 * pressure stall figures count any wait, so they already read high with one
 * all-processor job and a little light work beside it.
 *
 * Sources, by platform:
 * - Linux and WSL: `procs_running` in /proc/stat. Instant and exact. Under WSL
 *   it covers the Linux side only, not native Windows programs.
 * - Windows: the busy share from os.cpus(), plus the system's processor queue
 *   length once the machine is nearly full. The load average is always zero.
 * - macOS and the BSDs: the one-minute load average. It lags by about a
 *   minute, so a reading taken while processors stand idle is corrected down.
 * - Anything else, or a failed read: undefined. Callers treat that as "no
 *   reason to wait".
 *
 * Toolkit tier: this module must not import src/core (layering check).
 */

import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { availableParallelism, cpus, loadavg } from "node:os";

export type CpuLoadSource = "procs_running" | "processor_queue" | "load_average";

export interface CpuLoadReading {
  /** Tasks running or waiting to run, per processor. */
  runnablePerCpu: number;
  cpus: number;
  source: CpuLoadSource;
  /** How long a change in load takes to show in this source. */
  lagMs: number;
  /** Shortest useful time between readings. */
  intervalMs: number;
}

export type CpuLoadReader = () => Promise<CpuLoadReading | undefined>;

/** Cumulative processor time since boot, in any one unit. */
export interface CpuTimes {
  busy: number;
  idle: number;
}

/** Everything a reading takes from the machine. Tests substitute it. */
export interface CpuLoadSeam {
  platform: NodeJS.Platform;
  procStat: () => string;
  loadAverage: () => number;
  processors: () => number;
  times: () => CpuTimes;
  /** Threads ready to run but waiting for a processor (Windows). */
  processorQueue: () => Promise<number | undefined>;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
}

/** Below this busy share nothing is waiting for long, whatever a lagging figure says. */
const FULL_SHARE = 0.9;
/** Windows accounts processor time in steps of about 16 ms; a shorter span is noise. */
const MIN_SHARE_SPAN_MS = 100;

function systemTimes(): CpuTimes {
  let busy = 0;
  let idle = 0;
  for (const { times } of cpus()) {
    idle += times.idle;
    busy += times.user + times.nice + times.sys + times.irq;
  }
  return { busy, idle };
}

/** CIM class names, unlike performance counter paths, are the same in every language. */
const QUEUE_QUERY = "(Get-CimInstance Win32_PerfRawData_PerfOS_System).ProcessorQueueLength";

function windowsProcessorQueue(): Promise<number | undefined> {
  return new Promise((resolvePromise) => {
    execFile(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-Command", QUEUE_QUERY],
      { windowsHide: true, timeout: 10_000, encoding: "utf8" },
      (error, stdout) => {
        const text = String(stdout).trim();
        resolvePromise(!error && /^\d+$/.test(text) ? Number(text) : undefined);
      },
    );
  });
}

const systemSeam: CpuLoadSeam = {
  platform: process.platform,
  procStat: () => readFileSync("/proc/stat", "utf8"),
  loadAverage: () => loadavg()[0] ?? 0,
  processors: availableParallelism,
  times: systemTimes,
  processorQueue: windowsProcessorQueue,
  now: () => performance.now(),
  sleep: (ms) => new Promise((resolvePromise) => setTimeout(resolvePromise, ms)),
};

/**
 * Runnable tasks over processors, both as /proc/stat counts them. The task
 * count covers the whole host even inside a container limited to a few of its
 * processors, so the divisor has to cover the whole host too. The reader
 * itself is running, and is left out.
 */
function linuxReading(stat: string): CpuLoadReading | undefined {
  const running = /^procs_running (\d+)$/m.exec(stat)?.[1];
  const count = stat.match(/^cpu\d+ /gm)?.length ?? 0;
  if (running === undefined || count === 0) return undefined;
  return {
    runnablePerCpu: Math.max(0, Number(running) - 1) / count,
    cpus: count,
    source: "procs_running",
    lagMs: 0,
    intervalMs: 500,
  };
}

/** A reader for this machine. It remembers the previous processor times between calls. */
export function createCpuLoadReader(overrides: Partial<CpuLoadSeam> = {}): CpuLoadReader {
  const seam: CpuLoadSeam = { ...systemSeam, ...overrides };
  const needsShare = seam.platform !== "linux";
  let last = needsShare ? { times: seam.times(), at: seam.now() } : undefined;

  /** Busy share since the previous call, or undefined when the span is too short. */
  const busyShare = (): number | undefined => {
    const at = seam.now();
    if (last && at - last.at < MIN_SHARE_SPAN_MS) return undefined;
    const times = seam.times();
    const busy = times.busy - (last?.times.busy ?? 0);
    const idle = times.idle - (last?.times.idle ?? 0);
    last = { times, at };
    return busy + idle > 0 ? busy / (busy + idle) : undefined;
  };

  return async () => {
    try {
      if (seam.platform === "linux") return linuxReading(seam.procStat());
      const count = Math.max(1, seam.processors());
      if (seam.platform === "win32") {
        const span = last ? seam.now() - last.at : 0;
        if (span < MIN_SHARE_SPAN_MS) await seam.sleep(MIN_SHARE_SPAN_MS - span + 1);
        const share = busyShare();
        if (share === undefined) return undefined;
        const base = {
          cpus: count,
          source: "processor_queue",
          lagMs: 0,
          intervalMs: 2_000,
        } as const;
        if (share < FULL_SHARE) return { ...base, runnablePerCpu: share };
        const queue = await seam.processorQueue();
        return queue === undefined ? undefined : { ...base, runnablePerCpu: share + queue / count };
      }
      if (!["darwin", "freebsd", "openbsd"].includes(seam.platform)) return undefined;
      const load = seam.loadAverage() / count;
      const share = busyShare();
      return {
        runnablePerCpu: share !== undefined && share < FULL_SHARE ? Math.min(load, share) : load,
        cpus: count,
        source: "load_average",
        lagMs: 60_000,
        intervalMs: 1_000,
      };
    } catch {
      return undefined;
    }
  };
}
