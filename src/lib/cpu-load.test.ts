import { describe, expect, test } from "bun:test";
import { type CpuLoadSeam, createCpuLoadReader } from "./cpu-load.ts";

function procStat(running: number, cpus: number): string {
  const lines = Array.from({ length: cpus }, (_, i) => `cpu${i} 1 0 1 1 0 0 0 0 0 0`);
  return ["cpu  1 0 1 1 0 0 0 0 0 0", ...lines, `procs_running ${running}`, ""].join("\n");
}

/** A machine whose processors are busy for the given share of every millisecond. */
function machine(platform: NodeJS.Platform, share: () => number, extra: Partial<CpuLoadSeam> = {}) {
  let at = 0;
  let busy = 0;
  let idle = 0;
  const pass = (ms: number) => {
    at += ms;
    busy += ms * share();
    idle += ms * (1 - share());
  };
  const queueReads = { count: 0 };
  const reader = createCpuLoadReader({
    platform,
    processors: () => 8,
    loadAverage: () => 0,
    times: () => ({ busy, idle }),
    now: () => at,
    sleep: async (ms) => pass(ms),
    ...extra,
    processorQueue: async () => {
      queueReads.count += 1;
      return extra.processorQueue?.();
    },
  });
  return { reader, pass, queueReads, now: () => at };
}

describe("Linux", () => {
  test("counts running and waiting tasks over the processors, without the reader itself", async () => {
    const read = createCpuLoadReader({ platform: "linux", procStat: () => procStat(17, 16) });
    expect(await read()).toMatchObject({ runnablePerCpu: 1, cpus: 16, source: "procs_running" });
  });

  test("divides by the host's processors, not by a container's share of them", async () => {
    const read = createCpuLoadReader({
      platform: "linux",
      procStat: () => procStat(33, 64),
      processors: () => 2,
    });
    expect((await read())?.runnablePerCpu).toBe(0.5);
  });

  test("an unreadable or foreign /proc/stat gives no reading", async () => {
    const unreadable = createCpuLoadReader({
      platform: "linux",
      procStat: () => {
        throw new Error("ENOENT");
      },
    });
    expect(await unreadable()).toBeUndefined();
    const foreign = createCpuLoadReader({ platform: "linux", procStat: () => "cpu 1 2 3\n" });
    expect(await foreign()).toBeUndefined();
  });
});

describe("Windows", () => {
  test("a machine with idle processors is calm without asking for the queue", async () => {
    const { reader, queueReads, now } = machine("win32", () => 0.4);
    const reading = await reader();
    expect(reading?.runnablePerCpu).toBeCloseTo(0.4);
    expect(reading?.source).toBe("processor_queue");
    expect(queueReads.count).toBe(0);
    // The only delay a calm Windows machine adds.
    expect(now()).toBeLessThan(150);
  });

  test("a full machine adds the threads waiting for a processor", async () => {
    const { reader, pass } = machine("win32", () => 1, { processorQueue: async () => 16 });
    pass(500);
    expect((await reader())?.runnablePerCpu).toBeCloseTo(3);
  });

  test("full with an empty queue is busy, not oversubscribed", async () => {
    const { reader } = machine("win32", () => 1, { processorQueue: async () => 0 });
    expect((await reader())?.runnablePerCpu).toBeCloseTo(1);
  });

  test("a queue that cannot be read gives no reading", async () => {
    const { reader } = machine("win32", () => 1, { processorQueue: async () => undefined });
    expect(await reader()).toBeUndefined();
  });
});

describe("macOS", () => {
  test("uses the load average per processor and says how far it lags", async () => {
    const { reader, pass } = machine("darwin", () => 1, { loadAverage: () => 24 });
    pass(500);
    expect(await reader()).toMatchObject({
      runnablePerCpu: 3,
      source: "load_average",
      lagMs: 60_000,
    });
  });

  test("idle processors overrule a load average that has not fallen yet", async () => {
    const { reader, pass } = machine("darwin", () => 0.2, { loadAverage: () => 24 });
    pass(500);
    expect((await reader())?.runnablePerCpu).toBeCloseTo(0.2);
  });
});

test("an unknown platform gives no reading", async () => {
  const { reader } = machine("aix", () => 1, { loadAverage: () => 99 });
  expect(await reader()).toBeUndefined();
});

test.if(["linux", "darwin", "win32"].includes(process.platform))(
  "this machine can be read",
  async () => {
    const reading = await createCpuLoadReader()();
    expect(reading?.cpus).toBeGreaterThan(0);
    expect(reading?.runnablePerCpu).toBeGreaterThanOrEqual(0);
  },
  15_000,
);
