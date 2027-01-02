import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeDir } from "../../tests/helpers/remove-dir.ts";
import {
  AdmissionAbortedError,
  type AdmissionAcquireOptions,
  type AdmissionConfig,
  acquireAdmission,
  admissionStatus,
} from "./admission.ts";
import { readAdmissionHistory } from "./admission-history.ts";
import { AdmissionHold, type AdmissionHoldSettings } from "./admission-hold.ts";
import type { CpuLoadReading } from "./cpu-load.ts";

const CPU = { runnable_per_cpu: 1.75, max_wait_seconds: 300 };

/** A hold on a simulated machine: each check is followed by the wait it asks for. */
function simulate(
  settings: AdmissionHoldSettings,
  machine: {
    load?: (seconds: number) => number | undefined;
    memory?: (seconds: number) => number | undefined;
    ages?: (seconds: number) => number[];
    lagMs?: number;
    /** How long a reading takes. */
    slowMs?: (seconds: number) => number;
  },
) {
  let at = 0;
  const seconds = () => at / 1_000;
  const hold = new AdmissionHold(settings, {
    now: () => at,
    memory: () => machine.memory?.(seconds()),
    cpu: async (): Promise<CpuLoadReading | undefined> => {
      const runnablePerCpu = machine.load?.(seconds());
      at += machine.slowMs?.(seconds()) ?? 0;
      return runnablePerCpu === undefined
        ? undefined
        : {
            runnablePerCpu,
            cpus: 16,
            source: "procs_running",
            lagMs: machine.lagMs ?? 0,
            intervalMs: 500,
          };
    },
  });
  return {
    hold,
    /** Check until the job starts; report when, and what was announced. */
    async untilStart() {
      const announced: string[] = [];
      for (let i = 0; i < 100_000; i++) {
        const check = await hold.check(() => machine.ages?.(seconds()) ?? []);
        if (check.start) return { seconds: seconds(), announced, gaveUp: check.gaveUp };
        if (check.hold) announced.push(check.hold.reason);
        at += check.pollMs;
      }
      throw new Error("never started");
    },
  };
}

describe("processor hold", () => {
  test("a lone job on a quiet machine starts at the first reading", async () => {
    const run = await simulate({ cpu: CPU }, { load: () => 0.1 }).untilStart();
    expect(run).toEqual({ seconds: 0, announced: [], gaveUp: undefined });
  });

  test("a fully busy machine that is not oversubscribed holds nothing", async () => {
    for (const load of [1, 1.3, 1.5]) {
      const run = await simulate({ cpu: CPU }, { load: () => load }).untilStart();
      expect(run.seconds).toBe(0);
    }
  });

  test("one job on all processors, with spikes from small work, is never announced as a hold", async () => {
    // Every seventh reading lands on a burst, starting with the first.
    const load = (s: number) => (Math.round(s * 2) % 7 === 0 ? 2.6 : 1.3);
    const run = await simulate({ cpu: CPU }, { load }).untilStart();
    expect(run.announced).toEqual([]);
    expect(run.seconds).toBeLessThanOrEqual(1);
  });

  test("no reading means no hold", async () => {
    const run = await simulate(
      { cpu: CPU, memory: { psi_full_avg10: 40, max_wait_seconds: 300 } },
      {},
    ).untilStart();
    expect(run.seconds).toBe(0);
  });

  test("an oversubscribed machine holds the job until the load eases", async () => {
    const run = await simulate({ cpu: CPU }, { load: (s) => (s < 60 ? 3 : 1.2) }).untilStart();
    expect(run.announced.length).toBeGreaterThan(0);
    expect(run.gaveUp).toBeUndefined();
    expect(run.seconds).toBeGreaterThan(60);
    expect(run.seconds).toBeLessThan(67);
  });

  test("easing to just under the limit is not enough to release a hold", async () => {
    const between = simulate(
      { cpu: { ...CPU, max_wait_seconds: 90 } },
      { load: (s) => (s < 30 ? 3 : 1.6) },
    );
    expect((await between.untilStart()).gaveUp?.reason).toBe("cpu");
  });

  test("the hold is bounded, then the job starts and says so", async () => {
    const run = await simulate(
      { cpu: { ...CPU, max_wait_seconds: 20 } },
      { load: () => 4 },
    ).untilStart();
    expect(run.seconds).toBeGreaterThanOrEqual(20);
    expect(run.seconds).toBeLessThan(21);
    expect(run.gaveUp).toMatchObject({ reason: "cpu", value: 4, limit: 1.75 });
  });

  test("a job that started moments ago counts until readings can show it", async () => {
    // The second job on an idle machine may start: one full machine is no oversubscription.
    const second = simulate({ cpu: CPU }, { load: () => 0.1, ages: () => [200] });
    expect((await second.untilStart()).seconds).toBe(0);
    // The third may not, until the first two show what they really use.
    const third = simulate(
      { cpu: CPU },
      { load: () => 0.3, ages: (s) => [200 + s * 1_000, 100 + s * 1_000] },
    );
    const run = await third.untilStart();
    expect(run.seconds).toBeGreaterThan(0);
    expect(run.seconds).toBeLessThan(10);
  });

  test("jobs that started moments ago delay the next one by seconds, whatever the source", async () => {
    // More jobs keep starting, so the guess alone would never let this one go.
    const crowd = () => [0, 0, 0];
    for (const lagMs of [0, 60_000]) {
      const run = await simulate(
        { cpu: { ...CPU, settle_seconds: 8 } },
        { load: () => 1.5, ages: crowd, lagMs },
      ).untilStart();
      expect(run).toEqual({ seconds: 8, announced: [], gaveUp: undefined });
    }
  });

  test("the time a reading takes counts toward the maximum", async () => {
    const run = await simulate(
      { cpu: { ...CPU, max_wait_seconds: 20 } },
      { load: () => 4, slowMs: () => 9_900 },
    ).untilStart();
    // The reading that passes the limit is the last one.
    expect(run.gaveUp?.reason).toBe("cpu");
    expect(run.seconds).toBeLessThan(30);
    const once = await simulate(
      { cpu: { ...CPU, max_wait_seconds: 9 } },
      { load: () => 4, slowMs: () => 9_900 },
    ).untilStart();
    expect(once.seconds).toBe(9.9);
  });

  test("a reading that ends past the maximum is the last, also beside a fresh job", async () => {
    // Held, then calm in a reading that takes 9.9 s, while another job starts.
    const load = (s: number) => (s < 294 ? 2.5 : 1);
    for (const ages of [() => [], () => [0, 0]]) {
      let readings = 0;
      const run = await simulate(
        { cpu: { ...CPU, max_wait_seconds: 300 } },
        {
          load,
          ages,
          slowMs: (s) => {
            if (s < 298) return 0;
            readings += 1;
            return 9_900;
          },
        },
      ).untilStart();
      expect(readings).toBe(1);
      expect(run.seconds).toBeLessThan(310);
    }
  });

  test("a single spike never becomes a hold, however slow the readings are", async () => {
    for (const slowMs of [0, 500, 6_000, 9_900]) {
      for (const spikeAt of [0, 1, 2, 3]) {
        let reading = 0;
        const run = await simulate(
          { cpu: { ...CPU, runnable_per_cpu: 2, release_per_cpu: 1.5, sustained_seconds: 15 } },
          {
            load: () => (reading++ === spikeAt ? 2.5 : 1.56),
            ages: (s) => [s * 1_000, s * 1_000],
            slowMs: () => slowMs,
          },
        ).untilStart();
        expect(run.announced).toEqual([]);
        expect(run.gaveUp).toBeUndefined();
        expect(run.seconds).toBeLessThanOrEqual(30);
      }
    }
  });
});

describe("two heavy jobs at a time", () => {
  const PAIR = { ...CPU, runnable_per_cpu: 2, release_per_cpu: 1.5, sustained_seconds: 15 };

  test("the second starts beside one healthy job, alone or next to a type check", async () => {
    for (const load of [1, 1.2, 1.6]) {
      const run = await simulate({ cpu: PAIR }, { load: () => load }).untilStart();
      expect(run).toEqual({ seconds: 0, announced: [], gaveUp: undefined });
    }
    // The same average as 1.6, made of samples that a 2.6 spike lands on.
    const samples = [2.6, 1.3, 1.5, 1.4, 1.5, 1.3, 1.5];
    const spiky = (s: number) => samples[Math.round(s * 2) % samples.length] as number;
    const run = await simulate({ cpu: PAIR }, { load: spiky }).untilStart();
    expect(run.announced).toEqual([]);
    expect(run.seconds).toBeLessThan(3);
  });

  test("right after the first one started, the second waits seconds and is not held", async () => {
    for (const load of [1, 1.2, 1.6]) {
      const ages = (s: number) => [1_000 + s * 1_000];
      const run = await simulate({ cpu: PAIR }, { load: () => load, ages }).untilStart();
      expect(run.announced).toEqual([]);
      expect(run.seconds).toBeLessThan(15);
    }
  });

  test("two fresh holders on a healthy machine cost the next job seconds, not the maximum", async () => {
    // Between the release level and the limit, where a hold would not end by itself.
    for (const lagMs of [0, 60_000]) {
      const ages = (s: number) => [s * 1_000, s * 1_000];
      const run = await simulate({ cpu: PAIR }, { load: () => 1.56, ages, lagMs }).untilStart();
      expect(run.announced).toEqual([]);
      expect(run.gaveUp).toBeUndefined();
      expect(run.seconds).toBeGreaterThan(0);
      expect(run.seconds).toBeLessThanOrEqual(10);
    }
  });

  test("beside a job that already shares the processors, the next one is held", async () => {
    const run = await simulate({ cpu: PAIR }, { load: () => 2.2 }).untilStart();
    expect(run.announced[0]).toBe("cpu");
    expect(run.seconds).toBe(300);
  });
});

describe("memory hold", () => {
  const memory = { psi_full_avg10: 40, max_wait_seconds: 30 };

  test("waits while pressure is high, starts when it drops", async () => {
    const run = await simulate({ memory }, { memory: (s) => (s < 12 ? 90 : 3) }).untilStart();
    expect(run.seconds).toBeGreaterThanOrEqual(12);
    expect(run.seconds).toBeLessThan(14);
    expect(run.gaveUp).toBeUndefined();
  });

  test("both limits run on one clock, so their maximums do not add up", async () => {
    const run = await simulate(
      { memory, cpu: { ...CPU, max_wait_seconds: 40 } },
      { memory: () => 90, load: () => 4 },
    ).untilStart();
    expect(run.seconds).toBeLessThan(42);
  });
});

// ---------------------------------------------------------------------------

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) {
    removeDir(root);
    removeDir(`${root}-history`);
  }
});

function queue(capacity = 1): AdmissionConfig {
  const dir = mkdtempSync(join(tmpdir(), "harnery-admission-hold-"));
  roots.push(dir);
  return { dir, resource: "res", capacity, pollMs: 15 };
}

/** Acquire options with a load the test can change. */
function loaded(label: string, load: { now: number }, maxWait = 30): AdmissionAcquireOptions {
  return {
    label,
    timeoutMs: 10_000,
    hold: {
      cpu: { ...CPU, max_wait_seconds: maxWait, sustained_seconds: 0.05, settle_seconds: 0 },
    },
    holdSeam: {
      cpu: async () => ({
        runnablePerCpu: load.now,
        cpus: 16,
        source: "procs_running",
        lagMs: 0,
        intervalMs: 15,
      }),
    },
  };
}

describe("holding at the front of the queue", () => {
  test("a held job keeps its place: nobody behind it starts first", async () => {
    const config = queue();
    const load = { now: 4 };
    const order: string[] = [];
    const first = acquireAdmission(config, loaded("first", load)).then((handle) => {
      order.push("first");
      handle.release();
    });
    await Bun.sleep(20);
    const second = acquireAdmission(config, loaded("second", load)).then((handle) => {
      order.push("second");
      handle.release();
    });
    await Bun.sleep(150);
    expect(order).toEqual([]);
    const status = admissionStatus(config);
    expect(status.waiters.map((waiter) => [waiter.label, waiter.hold?.reason])).toEqual([
      ["first", "cpu"],
      ["second", undefined],
    ]);
    load.now = 0.5;
    await Promise.all([first, second]);
    expect(order).toEqual(["first", "second"]);
    const [record] = readAdmissionHistory(`${config.dir}-history`, { labelContains: "first" });
    expect(record?.cpu_wait_ms).toBeGreaterThan(50);
  });

  test("with two slots, a second job starts beside a healthy one and a third waits", async () => {
    const config = queue(2);
    const options = (label: string): AdmissionAcquireOptions => {
      const base = loaded(label, { now: 1.6 });
      return {
        ...base,
        timeoutMs: 200,
        hold: {
          cpu: {
            runnable_per_cpu: 2,
            release_per_cpu: 1.5,
            max_wait_seconds: 300,
            settle_seconds: 0,
          },
        },
      };
    };
    const first = await acquireAdmission(config, options("first"));
    const second = await acquireAdmission(config, options("second"));
    expect(second.waitedMs).toBeLessThan(150);
    expect(admissionStatus(config).holders).toHaveLength(2);
    await expect(acquireAdmission(config, options("third"))).rejects.toThrow("no res slot");
    first.release();
    second.release();
  });

  test("time behind a held job counts toward the next job's own limit", async () => {
    const config = queue(2);
    const load = { now: 4 };
    const started = performance.now();
    const at: number[] = [];
    await Promise.all(
      ["a", "b", "c", "d"].map(async (label) => {
        const handle = await acquireAdmission(config, loaded(label, load, 0.3));
        at.push(performance.now() - started);
        handle.release();
      }),
    );
    // Four separate 0.3 s holds in a row would take 1.2 s.
    expect(Math.min(...at)).toBeGreaterThanOrEqual(290);
    expect(Math.max(...at)).toBeLessThan(1_000);
  });

  test("a hold never turns into a queue timeout", async () => {
    const config = queue();
    const options = { ...loaded("patient", { now: 4 }, 0.3), timeoutMs: 50 };
    const handle = await acquireAdmission(config, options);
    handle.release();
  });

  test("a job killed while it was held does not block the queue", async () => {
    const config = queue();
    const child = Bun.spawn([process.execPath, "-e", "process.exit(0)"]);
    await child.exited;
    const handle = await acquireAdmission(config, { label: "make directories" });
    handle.release();
    writeFileSync(
      join(config.dir, "res", "tickets", `${Date.now() - 1_000}-${child.pid}-aaaaaaaa.json`),
      JSON.stringify({
        pid: child.pid,
        label: "killed",
        created_at: new Date().toISOString(),
        hold: { reason: "cpu", since: new Date().toISOString() },
      }),
    );
    (await acquireAdmission(config, loaded("next", { now: 0.5 }))).release();
    expect(readdirSync(join(config.dir, "res", "tickets"))).toEqual([]);
  });

  test("callers with different capacities share a queue without deadlock or starvation", async () => {
    const config = queue(2);
    const holder = await acquireAdmission(config, { label: "holder" });
    const order: string[] = [];
    const strict = acquireAdmission({ ...config, capacity: 1 }, { label: "strict" }).then((h) => {
      order.push("strict");
      return h;
    });
    await Bun.sleep(20);
    // Room for two, but it arrived later: it does not overtake the strict caller.
    const loose = acquireAdmission(config, { label: "loose" }).then((h) => {
      order.push("loose");
      return h;
    });
    await Bun.sleep(80);
    expect(order).toEqual([]);
    holder.release();
    (await strict).release();
    (await loose).release();
    expect(order).toEqual(["strict", "loose"]);
  });

  test("an abort leaves the queue at once and is recorded", async () => {
    const config = queue();
    const holder = await acquireAdmission(config, { label: "holder" });
    const abort = new AbortController();
    const waiting = acquireAdmission(
      { ...config, pollMs: 60_000 },
      { label: "quitter", signal: abort.signal },
    );
    await Bun.sleep(20);
    abort.abort();
    await expect(waiting).rejects.toBeInstanceOf(AdmissionAbortedError);
    expect(admissionStatus(config).waiters).toEqual([]);
    holder.release();
    const [record] = readAdmissionHistory(`${config.dir}-history`, { labelContains: "quitter" });
    expect(record?.outcome).toBe("cancelled");
  });

  test("tickets keep the fields an older copy on the same queue reads", async () => {
    const config = queue();
    const handle = await acquireAdmission(config, loaded("mine", { now: 0.1 }));
    const path = join(config.dir, "res", "held", handle.entry);
    const entry = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
    expect(typeof entry.pid).toBe("number");
    expect(typeof entry.created_at).toBe("string");
    expect(typeof entry.acquired_at).toBe("string");
    expect(handle.entry).toMatch(/^0{13}-\d{13}-\d+-[0-9a-f]{8}\.json$/);
    handle.release();
  });
});
