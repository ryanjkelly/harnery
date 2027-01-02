/**
 * The load check a job makes at the front of its queue. A free slot says the
 * resource has room; it says nothing about the rest of the machine. When the
 * project sets a limit, the job at the front also looks at memory pressure and
 * at how many tasks want each processor, and waits a bounded time while either
 * is over its limit.
 *
 * It is built to start work, not to stop it:
 * - A calm first reading starts the job at once, with no sampling delay. On
 *   Windows the reading itself takes about 0.1 s, longer when nearly full.
 * - A high first reading is checked again over a few seconds, because one
 *   sample can land on a spike. Until the hold is confirmed, the job starts as
 *   soon as half of the readings are below the limit.
 * - Beside jobs that started moments ago it waits a few seconds, until a
 *   reading can show them. Only measured load can hold it for longer.
 * - After the configured maximum the job starts anyway, and the next ones on
 *   that resource skip the processor check for a while: load that outlasted
 *   one hold would otherwise cost every job in a loop the full maximum.
 * - A reading that is not available never holds anything.
 *
 * Toolkit tier: this module must not import src/core (layering check).
 */

import { readFileSync } from "node:fs";
import { type CpuLoadReader, createCpuLoadReader } from "./cpu-load.ts";

export interface MemoryHoldConfig {
  /** Hold while Linux `full avg10` memory pressure is above this. */
  psi_full_avg10: number;
  max_wait_seconds: number;
}

export interface CpuHoldConfig {
  /** Hold at or above this many runnable tasks per processor. Above 1. */
  runnable_per_cpu: number;
  /** Start anyway after this long. */
  max_wait_seconds: number;
  /** Once held, start at or below this. Default: two thirds of the way from 1 to the limit. */
  release_per_cpu?: number;
  /** How long readings stay high before it counts as a hold, and how long a window decides the release. */
  sustained_seconds?: number;
  /** The longest wait for a reading that can show the jobs started just before. 0 turns it off. */
  settle_seconds?: number;
  /**
   * After a hold reached its maximum, jobs on this resource start without one
   * for this long. Default: three times the maximum. 0 turns that off.
   */
  rest_seconds?: number;
}

export interface AdmissionHoldSettings {
  memory?: MemoryHoldConfig;
  cpu?: CpuHoldConfig;
}

const DEFAULT_SUSTAINED_SECONDS = 10;
const DEFAULT_SETTLE_SECONDS = 10;
const DEFAULT_REST_MAXIMUMS = 3;

/** How long a resource goes without processor holds once one reached its maximum. */
export function cpuRestMs(cpu: CpuHoldConfig): number {
  return 1_000 * (cpu.rest_seconds ?? DEFAULT_REST_MAXIMUMS * cpu.max_wait_seconds);
}

export type HoldReason = "memory" | "cpu";

export interface HoldState {
  reason: HoldReason;
  value: number;
  limit: number;
  /** Time left before the job starts regardless. */
  remainingMs: number;
}

export interface HoldCheck {
  start: boolean;
  /** Present once a hold is established; absent during the few seconds before one. */
  hold?: HoldState;
  /** The job starts although the machine is still over a limit. */
  gaveUp?: HoldState;
  /** A processor hold was among the limits that ran out. */
  cpuGaveUp?: boolean;
  /** When to look again. */
  pollMs: number;
}

export interface HoldSeam {
  memory: () => number | undefined;
  cpu: CpuLoadReader;
  now: () => number;
}

/**
 * Linux memory pressure: the `full avg10` figure from /proc/pressure/memory,
 * the share of the last ten seconds in which every runnable task stalled on
 * memory. Undefined where pressure stall information is unavailable.
 */
export function memoryPressureFullAvg10(): number | undefined {
  try {
    const line = readFileSync("/proc/pressure/memory", "utf8")
      .split("\n")
      .find((candidate) => candidate.startsWith("full"));
    const match = line ? /avg10=([0-9.]+)/.exec(line) : null;
    return match?.[1] !== undefined ? Number(match[1]) : undefined;
  } catch {
    return undefined;
  }
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2
    ? (sorted[mid] as number)
    : ((sorted[mid - 1] as number) + (sorted[mid] as number)) / 2;
}

/** One waiting job's view of the load. Create one per ticket. */
export class AdmissionHold {
  /** Time this job could have started but for the load, its own hold or that of the job in front. */
  blockedMs = 0;
  /** The part of it spent at the front over each limit, for the history. */
  readonly heldMs: Record<HoldReason, number> = { memory: 0, cpu: 0 };
  private readonly seam: HoldSeam;
  private samples: { at: number; value: number }[] = [];
  private highSince: number | undefined;
  /** The load was over the limit for the whole confirming time, and has not eased since. */
  private held = false;
  private settlingSince: number | undefined;
  private pausedAt: number | undefined;
  private pausedFor: HoldReason[] = [];

  constructor(
    private readonly settings: AdmissionHoldSettings,
    seam: Partial<HoldSeam> = {},
  ) {
    this.seam = {
      memory: memoryPressureFullAvg10,
      cpu: settings.cpu ? createCpuLoadReader() : async () => undefined,
      now: () => performance.now(),
      ...seam,
    };
  }

  /** True once every limit's maximum wait is used up; the job no longer checks. */
  exhausted(): boolean {
    this.settle(true);
    const { memory, cpu } = this.settings;
    return (
      this.blockedMs >= 1_000 * Math.max(memory?.max_wait_seconds ?? 0, cpu?.max_wait_seconds ?? 0)
    );
  }

  /** The job is waiting for a slot: the time that follows is not the load's doing. */
  notBlocked(): void {
    this.settle(false);
  }

  /** A slot is open but the job in front is being held, which delays this one as well. */
  blockedBehindFront(): void {
    this.settle(true);
    this.pausedFor = [];
  }

  /** Charge the time since the last look, and keep the clock running if still blocked. */
  private settle(blocked: boolean): void {
    const now = this.seam.now();
    if (this.pausedAt !== undefined) {
      const elapsed = now - this.pausedAt;
      this.blockedMs += elapsed;
      for (const reason of this.pausedFor) this.heldMs[reason] += elapsed;
    }
    this.pausedAt = blocked ? now : undefined;
    if (!blocked) this.pausedFor = [];
  }

  /**
   * Look at the machine from the front of the queue.
   * `startedAgesMs` lists how long ago each other job on this machine started.
   * `cpuResting` skips the processor limit.
   */
  async check(startedAgesMs: () => number[], cpuResting = false): Promise<HoldCheck> {
    this.settle(true);
    const over: (Omit<HoldState, "remainingMs"> & { maxSeconds: number })[] = [];
    let confirming = false;
    let settling = false;
    let pollMs = 1_000;

    const memory = this.settings.memory;
    if (memory) {
      const value = this.seam.memory();
      if (value !== undefined && value > memory.psi_full_avg10) {
        over.push({
          reason: "memory",
          value,
          limit: memory.psi_full_avg10,
          maxSeconds: memory.max_wait_seconds,
        });
      }
    }

    const cpu = this.settings.cpu;
    if (cpu && !cpuResting) {
      const reading = await this.seam.cpu();
      // It can have taken seconds, and one that ends past the maximum is the last.
      this.settle(true);
      if (reading) {
        pollMs = reading.intervalMs;
        const verdict = this.cpuVerdict(cpu, reading.runnablePerCpu);
        if (verdict.over) {
          over.push({
            reason: "cpu",
            value: verdict.value,
            limit: cpu.runnable_per_cpu,
            maxSeconds: cpu.max_wait_seconds,
          });
          confirming = verdict.confirming;
        } else {
          const leftMs = Math.min(
            this.settlingLeftMs(cpu, reading.runnablePerCpu, startedAgesMs()),
            cpu.max_wait_seconds * 1_000 - this.blockedMs,
          );
          settling = leftMs > 0;
          if (settling) pollMs = Math.min(pollMs, Math.max(10, leftMs));
        }
      }
    }

    const states = over.map(
      ({ maxSeconds, ...state }): HoldState => ({
        ...state,
        remainingMs: maxSeconds * 1_000 - this.blockedMs,
      }),
    );
    const holding = states.filter((state) => state.remainingMs > 0);
    this.pausedFor = holding.map((state) => state.reason);
    if (settling) this.pausedFor.push("cpu");
    if (holding.length === 0 && !settling) {
      this.settle(false);
      return {
        start: true,
        pollMs,
        ...(states[0] ? { gaveUp: states[0] } : {}),
        ...(over.some((state) => state.reason === "cpu") ? { cpuGaveUp: true } : {}),
      };
    }
    const shown = holding.find((state) => state.reason === "memory" || !confirming);
    return {
      start: false,
      pollMs: Math.min(pollMs, ...holding.map((state) => Math.max(10, state.remainingMs))),
      ...(shown ? { hold: shown } : {}),
    };
  }

  /**
   * How much longer to wait for the jobs that started moments ago. A reading
   * may not show them yet, so each counts as one full machine, fading to
   * nothing. This is a guess, so one ticket never waits for it longer than
   * `settle_seconds` in all.
   */
  private settlingLeftMs(cpu: CpuHoldConfig, measured: number, startedAgesMs: number[]): number {
    const now = this.seam.now();
    const settleMs = (cpu.settle_seconds ?? DEFAULT_SETTLE_SECONDS) * 1_000;
    let expected = measured;
    for (const age of startedAgesMs) {
      if (age >= 0 && age < settleMs) expected += 1 - age / settleMs;
    }
    if (expected < cpu.runnable_per_cpu) return 0;
    this.settlingSince ??= now;
    return this.settlingSince + settleMs - now;
  }

  private cpuVerdict(
    cpu: CpuHoldConfig,
    value: number,
  ): { over: boolean; confirming: boolean; value: number } {
    const now = this.seam.now();
    const sustainedMs = (cpu.sustained_seconds ?? DEFAULT_SUSTAINED_SECONDS) * 1_000;
    if (this.highSince === undefined) {
      if (value < cpu.runnable_per_cpu) return { over: false, confirming: false, value };
      this.highSince = now;
      this.samples = [];
    }
    this.samples.push({ at: now, value });
    this.samples = this.samples.filter((sample) => now - sample.at <= sustainedMs);
    const values = this.samples.map((sample) => sample.value).sort((a, b) => a - b);
    const typical = median(values);
    if (!this.held) {
      // The lower middle one: with few readings, a single spike would pull a median up.
      const low = values[Math.floor((values.length - 1) / 2)] as number;
      if (low < cpu.runnable_per_cpu) {
        this.highSince = undefined;
        return { over: false, confirming: false, value: typical };
      }
      this.held = now - this.highSince >= sustainedMs;
      return { over: true, confirming: !this.held, value: typical };
    }
    const release = cpu.release_per_cpu ?? 1 + ((cpu.runnable_per_cpu - 1) * 2) / 3;
    if (typical > release) return { over: true, confirming: false, value: typical };
    this.held = false;
    this.highSince = undefined;
    return { over: false, confirming: false, value: typical };
  }
}
