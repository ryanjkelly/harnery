/**
 * The observer's view of processor oversubscription: the shared single reading
 * (`lib/cpu-load.ts`), smoothed over about twenty seconds. One instant says
 * little, because a burst of short commands can fill a run queue for a moment.
 */

import {
  type CpuLoadReader,
  type CpuLoadReading,
  createCpuLoadReader,
} from "../../lib/cpu-load.ts";
import type { ProcessorLoad } from "./agent-load.ts";

const SMOOTHING_MS = 20_000;
/** A reading older than this no longer describes the machine. */
const EXPIRES_MS = 30_000;
/** Windows can take seconds to answer. The observer's cycle does not wait for it. */
const WAIT_MS = 50;

export type ProcessorLoadSampler = (nowMs: number) => Promise<ProcessorLoad | null>;

export function createProcessorLoadSampler(
  reader: CpuLoadReader = createCpuLoadReader(),
  waitMs = WAIT_MS,
): ProcessorLoadSampler {
  let average: { value: number; at: number } | null = null;
  let latest: { reading: CpuLoadReading; at: number } | null = null;
  let pending: Promise<void> | null = null;
  return async (nowMs) => {
    if (!pending && (!latest || nowMs - latest.at >= latest.reading.intervalMs)) {
      pending = reader()
        .then((reading) => {
          if (!reading) return;
          latest = { reading, at: nowMs };
          const previous = average && nowMs - average.at <= EXPIRES_MS ? average : null;
          // A source that is itself an average is not averaged again.
          const keep =
            previous && reading.lagMs === 0
              ? Math.exp(-Math.max(0, nowMs - previous.at) / SMOOTHING_MS)
              : 0;
          average = {
            value: reading.runnablePerCpu * (1 - keep) + (previous?.value ?? 0) * keep,
            at: nowMs,
          };
        })
        .catch(() => undefined)
        .finally(() => {
          pending = null;
        });
    }
    if (pending) await Promise.race([pending, delay(waitMs)]);
    if (!average || !latest || nowMs - average.at > EXPIRES_MS) return null;
    return {
      average_per_processor: Math.round(average.value * 100) / 100,
      processors: latest.reading.cpus,
      source: latest.reading.source,
    };
  };
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms).unref?.();
  });
}
