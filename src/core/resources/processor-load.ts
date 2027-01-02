/**
 * The observer's view of processor oversubscription: the middle value of the
 * shared single readings (`lib/cpu-load.ts`) over the last twenty seconds. One
 * instant says little, because a burst of short commands can fill a run queue
 * for a moment. The middle value ignores such moments however high they are,
 * and it exists only while readings keep arriving.
 */

import {
  type CpuLoadReader,
  type CpuLoadReading,
  createCpuLoadReader,
} from "../../lib/cpu-load.ts";
import type { ProcessorLoad } from "./agent-load.ts";

const WINDOW_MS = 20_000;
/** Fewer readings than this, or a shorter span, are not yet a view of the machine. */
const MIN_READINGS = 5;
const MIN_SPAN_MS = 14_000;
/** After a longer silence the earlier readings no longer describe the machine. */
const MAX_GAP_MS = 6_000;
/** Windows can take seconds to answer. The observer's cycle does not wait for it. */
const WAIT_MS = 50;

export type ProcessorLoadSampler = (nowMs: number) => Promise<ProcessorLoad | null>;

export function createProcessorLoadSampler(
  reader: CpuLoadReader = createCpuLoadReader(),
  waitMs = WAIT_MS,
): ProcessorLoadSampler {
  let readings: { reading: CpuLoadReading; at: number }[] = [];
  let pending: Promise<void> | null = null;
  return async (nowMs) => {
    const before = readings.at(-1);
    if (!pending && (!before || nowMs - before.at >= before.reading.intervalMs)) {
      pending = reader()
        .then((reading) => {
          if (reading) readings.push({ reading, at: nowMs });
        })
        .catch(() => undefined)
        .finally(() => {
          pending = null;
        });
    }
    if (pending) await Promise.race([pending, delay(waitMs)]);
    readings = unbroken(readings, nowMs);
    const latest = readings.at(-1);
    if (!latest) return null;
    // A source that is itself an average needs no second one.
    const settled =
      latest.reading.lagMs > 0 ||
      (readings.length >= MIN_READINGS && latest.at - readings[0]!.at >= MIN_SPAN_MS);
    if (!settled) return null;
    const level =
      latest.reading.lagMs > 0
        ? latest.reading.runnablePerCpu
        : median(readings.map((row) => row.reading.runnablePerCpu));
    return {
      runnable_per_processor: Math.round(level * 100) / 100,
      processors: latest.reading.cpus,
      source: latest.reading.source,
    };
  };
}

/** The readings of the window that follow one another without a gap up to now. */
function unbroken<Row extends { at: number }>(rows: readonly Row[], nowMs: number): Row[] {
  const kept: Row[] = [];
  let next = nowMs;
  for (const row of [...rows].reverse()) {
    if (next - row.at > MAX_GAP_MS || row.at > nowMs || nowMs - row.at > WINDOW_MS) break;
    kept.unshift(row);
    next = row.at;
  }
  return kept;
}

/** With an even count the lower of the two, so that half the readings are not enough. */
function median(values: readonly number[]): number {
  return [...values].sort((a, b) => a - b)[Math.floor((values.length - 1) / 2)]!;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms).unref?.();
  });
}
