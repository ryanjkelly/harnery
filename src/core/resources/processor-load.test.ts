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

test("one busy instant barely moves the average, and lasting load does", async () => {
  let level = 0.5;
  const sample = createProcessorLoadSampler(async () => reading(level));
  let now = 0;
  await sample(now);
  level = 6;
  now += 2_000;
  expect((await sample(now))!.average_per_processor).toBeLessThan(1.1);
  level = 2;
  let last = null;
  for (let i = 0; i < 90; i++) {
    now += 2_000;
    last = await sample(now);
  }
  expect(last).toEqual({ average_per_processor: 2, processors: 8, source: "procs_running" });
});

test("a source that is already an average is passed through", async () => {
  let level = 0.2;
  const sample = createProcessorLoadSampler(async () =>
    reading(level, { source: "load_average", lagMs: 60_000, intervalMs: 1_000 }),
  );
  await sample(0);
  level = 1.9;
  expect((await sample(2_000))!.average_per_processor).toBe(1.9);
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
  answer(reading(1.7, { source: "processor_queue", intervalMs: 2_000 }));
  await Bun.sleep(1);
  expect((await sample(1_000))!.average_per_processor).toBe(1.7);
});

test("no reading and a reading that stopped both mean unknown", async () => {
  let value: CpuLoadReading | undefined = reading(3);
  const sample = createProcessorLoadSampler(async () => value);
  expect(await sample(0)).not.toBeNull();
  value = undefined;
  expect(await sample(10_000)).not.toBeNull();
  expect(await sample(40_000)).toBeNull();
  const broken = createProcessorLoadSampler(async () => {
    throw new Error("unreadable");
  });
  expect(await broken(0)).toBeNull();
});
