import { expect, test } from "bun:test";
import type { CpuLoadReading } from "../../lib/cpu-load.ts";
import { createProcessorLoadSampler } from "./processor-load.ts";

const reading = (runnablePerCpu: number, over: Partial<CpuLoadReading> = {}): CpuLoadReading => ({
  runnablePerCpu,
  cpus: 8,
  source: "procs_running",
  lagMs: 0,
  intervalMs: 500,
  ...over,
});

/** The published level every two seconds, for a level that changes over time. */
async function levels(
  at: (second: number) => number | undefined,
  seconds: number,
): Promise<(number | null)[]> {
  let second = 0;
  const sample = createProcessorLoadSampler(async () => {
    const value = at(second);
    return value === undefined ? undefined : reading(value);
  });
  const seen: (number | null)[] = [];
  for (; second <= seconds; second += 2)
    seen.push((await sample(second * 1_000))?.runnable_per_processor ?? null);
  return seen;
}

test("bursts of any height do not show, and lasting load does", async () => {
  const bursts = await levels((second) => (second % 20 < 8 ? 40 : 0.5), 120);
  expect(Math.max(...bursts.map((value) => value ?? 0))).toBe(0.5);
  expect((await levels((second) => (second < 60 ? 0.5 : 2.5), 120)).at(-1)).toBe(2.5);
});

test("there is no view until readings have covered some time, nor after they stop", async () => {
  expect(await levels((second) => (second === 0 ? 3 : undefined), 40)).toEqual(
    Array.from({ length: 21 }, () => null),
  );
  const stopped = await levels((second) => (second <= 40 ? 3 : undefined), 80);
  expect(stopped.slice(0, 7)).toEqual(Array.from({ length: 7 }, () => null));
  expect(stopped[7]).toBe(3);
  // Six seconds after the last reading it no longer describes the machine.
  expect(stopped.slice(24)).toEqual(Array.from({ length: 17 }, () => null));
  // Readings from before a gap do not count toward the next view.
  const resumed = await levels((second) => (second > 30 && second < 40 ? undefined : 3), 60);
  expect(resumed[21]).toBeNull();
  expect(resumed.at(-1)).toBe(3);
});

test("a source that is already an average is passed through", async () => {
  let level = 0.2;
  const sample = createProcessorLoadSampler(async () =>
    reading(level, { source: "load_average", lagMs: 60_000, intervalMs: 1_000 }),
  );
  await sample(0);
  level = 1.9;
  expect((await sample(2_000))!.runnable_per_processor).toBe(1.9);
  expect(await sample(2_000 + 60_000)).not.toBeNull();
});

test("a slow reading never holds the cycle, and is used when it arrives", async () => {
  let answer: (value: CpuLoadReading) => void = () => {};
  const sample = createProcessorLoadSampler(
    () =>
      new Promise((resolve) => {
        answer = resolve;
      }),
    5,
  );
  const started = performance.now();
  expect(await sample(0)).toBeNull();
  expect(performance.now() - started).toBeLessThan(500);
  answer(reading(1.7, { source: "load_average", lagMs: 60_000, intervalMs: 2_000 }));
  await Bun.sleep(1);
  expect((await sample(1_000))!.runnable_per_processor).toBe(1.7);
});

test("a reader that fails means unknown", async () => {
  const broken = createProcessorLoadSampler(async () => {
    throw new Error("unreadable");
  });
  expect(await broken(0)).toBeNull();
});
