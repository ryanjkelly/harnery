// Who holds a slot when things go wrong: clocks that step back, two jobs that
// look at the same moment, holders that die, directories that disappear.

import { afterEach, describe, expect, test } from "bun:test";
import { type ChildProcess, spawn } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { removeDir } from "../../tests/helpers/remove-dir.ts";
import {
  type AdmissionAcquireOptions,
  type AdmissionConfig,
  acquireAdmission,
  admissionStatus,
} from "./admission.ts";
import type { CpuLoadReading } from "./cpu-load.ts";
import { writeJobStatus } from "./durable-job.ts";
import { startToken } from "./process-identity.ts";

const roots: string[] = [];
const children: ChildProcess[] = [];
const clock = Date.now;
afterEach(() => {
  Date.now = clock;
  for (const child of children.splice(0)) child.kill("SIGKILL");
  for (const root of roots.splice(0)) removeDir(root);
});

function queue(extra: Partial<AdmissionConfig> = {}): AdmissionConfig {
  const dir = mkdtempSync(join(tmpdir(), "harnery-slots-"));
  roots.push(dir);
  return { dir, resource: "res", capacity: 1, pollMs: 15, historyDir: null, ...extra };
}

const labels = (config: AdmissionConfig) =>
  admissionStatus(config).holders.map((holder) => holder.label);

const reading = (runnablePerCpu: number): CpuLoadReading => ({
  runnablePerCpu,
  cpus: 16,
  source: "procs_running",
  lagMs: 0,
  intervalMs: 15,
});

const CPU = { runnable_per_cpu: 1.75, max_wait_seconds: 30, settle_seconds: 0 };

/** A process that stays until the test ends. */
function bystander(): number {
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
    stdio: "ignore",
  });
  children.push(child);
  return child.pid as number;
}

async function gonePid(): Promise<number> {
  const child = Bun.spawn([process.execPath, "-e", ""]);
  await child.exited;
  return child.pid;
}

function seedHeld(config: AdmissionConfig, entry: Record<string, unknown>): string {
  const held = join(config.dir, config.resource, "held");
  mkdirSync(held, { recursive: true });
  const path = join(held, `${Date.now()}-${entry.pid}-aaaaaaaa.json`);
  writeFileSync(
    path,
    JSON.stringify({ label: "seeded", created_at: new Date().toISOString(), ...entry }),
  );
  return path;
}

async function outcome(wait: Promise<{ release: () => void }>): Promise<string> {
  return await wait.then(
    (handle) => {
      handle.release();
      return "started";
    },
    (error: Error) => error.name,
  );
}

describe("one slot, one job", () => {
  /** Two jobs whose load readings are both pending while neither has the slot. */
  async function twoReadings(config: AdmissionConfig, second: () => number): Promise<string[]> {
    const answers: (() => void)[] = [];
    let slow = true;
    const options = (label: string): AdmissionAcquireOptions => ({
      label,
      timeoutMs: 400,
      hold: { cpu: CPU },
      holdSeam: {
        cpu: async () => {
          if (slow) await new Promise<void>((done) => answers.push(done));
          return reading(0);
        },
      },
    });
    const now = clock();
    Date.now = () => now;
    const first = acquireAdmission(config, options("first"));
    Date.now = () => second();
    const other = acquireAdmission(config, options("second"));
    Date.now = clock;
    const settled = other.catch(() => undefined);
    const until = performance.now() + 250;
    while (performance.now() < until) {
      answers.shift()?.();
      await Bun.sleep(10);
    }
    const holders = labels(config);
    slow = false;
    for (const answer of answers) answer();
    (await first.catch(() => undefined))?.release();
    (await settled)?.release();
    return holders;
  }

  test("a clock that steps back does not let a later job in beside the holder", async () => {
    expect(await twoReadings(queue(), () => clock() - 2_000)).toHaveLength(1);
  });

  test("two jobs queued in the same millisecond never both hold the slot", async () => {
    const at = clock();
    for (let round = 0; round < 6; round++) {
      expect(await twoReadings(queue(), () => at)).toHaveLength(1);
    }
  }, 20_000);

  test("processes that compete for the slot never overlap", async () => {
    const config = queue({ pollMs: 1 });
    const script = join(config.dir, "compete.ts");
    writeFileSync(
      script,
      `import { closeSync, openSync, unlinkSync } from "node:fs";
       import { acquireAdmission } from ${JSON.stringify(resolve(import.meta.dir, "admission.ts"))};
       const config = ${JSON.stringify(config)};
       const marker = ${JSON.stringify(join(config.dir, "inside"))};
       for (let i = 0; i < 8; i++) {
         const handle = await acquireAdmission(config, { label: "job", timeoutMs: 20_000 });
         closeSync(openSync(marker, "wx"));
         await Bun.sleep(2);
         unlinkSync(marker);
         handle.release();
       }`,
    );
    const runs = [1, 2, 3, 4].map(() =>
      Bun.spawn([process.execPath, script], { stdout: "ignore", stderr: "pipe" }),
    );
    for (const run of runs) {
      expect(await new Response(run.stderr).text()).toBe("");
      expect(await run.exited).toBe(0);
    }
  }, 30_000);

  test("a holder keeps its slot whatever ticket turns up in front of it", async () => {
    const config = queue();
    const handle = await acquireAdmission(config, { label: "running" });
    Date.now = () => clock() - 60_000;
    expect(await outcome(acquireAdmission(config, { label: "early", timeoutMs: 80 }))).toBe(
      "AdmissionTimeoutError",
    );
    expect(labels(config)).toEqual(["running"]);
    handle.release();
  });

  test("a job that allows two does not start beside one that allows only itself", async () => {
    const config = queue();
    const alone = await acquireAdmission(config, { label: "alone" });
    const wide = { ...config, capacity: 2 };
    const late = acquireAdmission(wide, { label: "wide", timeoutMs: 80 });
    expect(await outcome(late)).toBe("AdmissionTimeoutError");
    alone.release();
    expect(await outcome(acquireAdmission(wide, { label: "wide", timeoutMs: 80 }))).toBe("started");
  });
});

describe("sharing a queue with an older copy", () => {
  // It renames its ticket into held/, and keeps the slot when its name is among
  // the first `capacity` there. Only then does it write acquired_at.
  test("an older copy that arrives at the same moment yields", async () => {
    const config = queue();
    const handle = await acquireAdmission(config, { label: "running" });
    const theirs = seedHeld(config, { pid: process.pid });
    const names = readdirSync(join(config.dir, "res", "held")).sort();
    expect(names.slice(0, 1)).toEqual([handle.entry]);
    expect(theirs).not.toContain(handle.entry);
    handle.release();
  });

  test("an older copy that already runs its job is not joined", async () => {
    const config = queue();
    seedHeld(config, { pid: process.pid, acquired_at: new Date().toISOString() });
    const late = acquireAdmission(config, { label: "new", timeoutMs: 80 });
    expect(await outcome(late)).toBe("AdmissionTimeoutError");
    expect(labels(config)).toEqual(["seeded"]);
  });
});

describe("a holder that dies before its command", () => {
  test("the slot stays taken until the command ends as well", async () => {
    const config = queue();
    const pid = bystander();
    const child = { pid, start: startToken(pid) };
    seedHeld(config, { pid: await gonePid(), child });
    expect(admissionStatus(config).holders).toMatchObject([{ unsupervised: true, child: { pid } }]);
    const late = acquireAdmission(config, { label: "next", timeoutMs: 80 });
    expect(await outcome(late)).toBe("AdmissionTimeoutError");
    const next = acquireAdmission(config, { label: "next", timeoutMs: 5_000 });
    children[0]?.kill("SIGKILL");
    expect(await outcome(next)).toBe("started");
  });

  test.if(startToken(process.pid) !== undefined)(
    "another process on the command's old pid does not keep the slot",
    async () => {
      const config = queue();
      seedHeld(config, { pid: await gonePid(), child: { pid: bystander(), start: "another" } });
      expect(labels(config)).toEqual([]);
    },
  );

  test("a command known only from the job's own record keeps the slot too", async () => {
    const config = queue();
    const command = bystander();
    const job_dir = join(config.dir, "job");
    mkdirSync(job_dir);
    const start = startToken(command);
    const now = new Date().toISOString();
    writeJobStatus(job_dir, {
      schema_version: 1,
      job_id: "job",
      pid: 1,
      state: "running",
      started_at: now,
      updated_at: now,
      child: { pid: command, ...(start ? { start } : {}) },
    });
    seedHeld(config, { pid: await gonePid(), job_dir, acquired_at: now });
    expect(admissionStatus(config).holders).toMatchObject([
      { child: { pid: command }, unsupervised: true },
    ]);
    expect(await outcome(acquireAdmission(config, { label: "next", timeoutMs: 100 }))).toBe(
      "AdmissionTimeoutError",
    );
    children[0]?.kill("SIGKILL");
    expect(await outcome(acquireAdmission(config, { label: "next", timeoutMs: 5_000 }))).toBe(
      "started",
    );
  });

  test("its ticket, if that could not be deleted, does not count the job twice", async () => {
    const config = queue({ capacity: 2 });
    const command = bystander();
    const job_dir = join(config.dir, "job");
    mkdirSync(job_dir);
    const start = startToken(command);
    const now = new Date().toISOString();
    writeJobStatus(job_dir, {
      schema_version: 1,
      job_id: "job",
      pid: 1,
      state: "running",
      started_at: now,
      updated_at: now,
      child: { pid: command, ...(start ? { start } : {}) },
    });
    const pid = await gonePid();
    seedHeld(config, { pid, job_dir, acquired_at: now });
    const tickets = join(config.dir, "res", "tickets");
    mkdirSync(tickets);
    writeFileSync(
      join(tickets, `${Date.now() - 1_000}-${pid}-aaaaaaaa.json`),
      JSON.stringify({ pid, job_dir, label: "seeded", created_at: now }),
    );
    const { holders, waiters } = admissionStatus(config);
    expect([holders.length, waiters.length]).toEqual([1, 0]);
    expect(await outcome(acquireAdmission(config, { label: "next", timeoutMs: 300 }))).toBe(
      "started",
    );
  });

  test("the handle records the command", async () => {
    const config = queue();
    const handle = await acquireAdmission(config, { label: "job" });
    handle.setChild({ pid: 4242, start: "token" });
    expect(admissionStatus(config).holders[0]?.child).toEqual({ pid: 4242, start: "token" });
    handle.release();
  });
});

describe("queue directories that disappear", () => {
  test("held/ removed while a job looks at the load does not outlast its time limit", async () => {
    const config = queue();
    let moved = false;
    const started = performance.now();
    const wait = acquireAdmission(config, {
      label: "stuck",
      timeoutMs: 50,
      signal: AbortSignal.timeout(1_500),
      hold: { cpu: { ...CPU, max_wait_seconds: 0.04 } },
      holdSeam: {
        cpu: async () => {
          if (!moved) renameSync(join(config.dir, "res", "held"), join(config.dir, "gone"));
          moved = true;
          return undefined;
        },
      },
    });
    expect(await outcome(wait)).toBe("AdmissionTimeoutError");
    expect(performance.now() - started).toBeLessThan(1_000);
  });

  test("held/ removed: a newcomer waits until the holder is back", async () => {
    const config = queue();
    const holder = await acquireAdmission(config, { label: "holder" });
    const held = join(config.dir, "res", "held");
    renameSync(held, join(config.dir, "moved"));
    expect(await outcome(acquireAdmission(config, { label: "newcomer", timeoutMs: 300 }))).toBe(
      "AdmissionTimeoutError",
    );
    holder.release();
  });

  // Windows and root ignore these permissions.
  const PERMISSIONS = process.platform !== "win32" && process.getuid?.() !== 0;

  test.if(PERMISSIONS)("held/ that cannot be listed is not an empty one", async () => {
    const config = queue();
    const holder = await acquireAdmission(config, { label: "holder" });
    const held = join(config.dir, "res", "held");
    chmodSync(held, 0o333);
    const waiting = acquireAdmission(config, { label: "next", timeoutMs: 100 });
    const error = await waiting.then(
      () => undefined,
      (reason: NodeJS.ErrnoException) => reason,
    );
    chmodSync(held, 0o755);
    expect(error?.code).toBe("EACCES");
    expect(labels(config)).toEqual(["holder"]);
    holder.release();
  });

  test.if(PERMISSIONS)(
    "a release that could not delete its entry tries again",
    async () => {
      const config = queue();
      const holder = await acquireAdmission(config, { label: "holder" });
      const held = join(config.dir, "res", "held");
      chmodSync(held, 0o555);
      holder.release();
      chmodSync(held, 0o755);
      expect(labels(config)).toEqual(["holder"]);
      expect(await outcome(acquireAdmission(config, { label: "next", timeoutMs: 5_000 }))).toBe(
        "started",
      );
    },
    15_000,
  );

  test("the whole queue removed: a waiter keeps waiting, and a holder comes back", async () => {
    const config = queue();
    const holder = await acquireAdmission(config, { label: "running" });
    const wait = acquireAdmission(config, { label: "waiting", timeoutMs: 12_000 });
    await Bun.sleep(40);
    renameSync(join(config.dir, "res"), join(config.dir, "gone"));
    const back = performance.now() + 9_000;
    while (labels(config).length === 0 && performance.now() < back) await Bun.sleep(50);
    expect(labels(config)).toEqual(["running"]);
    holder.release();
    expect(await outcome(wait)).toBe("started");
  }, 30_000);
});

describe("load that outlasts a hold", () => {
  const loaded = (rest?: number): AdmissionAcquireOptions => ({
    label: "loop",
    hold: {
      cpu: {
        ...CPU,
        max_wait_seconds: 0.3,
        sustained_seconds: 0.05,
        ...(rest === undefined ? {} : { rest_seconds: rest }),
      },
    },
    holdSeam: { cpu: async () => reading(4) },
  });

  /** One job after another, as a shell loop starts them; how long each waited. */
  async function loop(config: AdmissionConfig, count: number, rest?: number): Promise<number[]> {
    const waits: number[] = [];
    for (let i = 0; i < count; i++) {
      const handle = await acquireAdmission(config, loaded(rest));
      waits.push(handle.waitedMs);
      handle.release();
    }
    return waits;
  }

  test("costs a loop of jobs one wait, not one for each job", async () => {
    const [first, ...others] = await loop(queue(), 5);
    expect(first).toBeGreaterThanOrEqual(290);
    expect(Math.max(...others)).toBeLessThan(150);
  });

  test("is waited for again once the rest is over, and every time with no rest", async () => {
    const config = queue();
    expect(Math.min(...(await loop(config, 1, 0.2)))).toBeGreaterThanOrEqual(290);
    expect(Math.max(...(await loop(config, 1, 0.2)))).toBeLessThan(150);
    await Bun.sleep(220);
    expect(Math.min(...(await loop(config, 1, 0.2)))).toBeGreaterThanOrEqual(290);
    expect(Math.min(...(await loop(queue(), 2, 0)))).toBeGreaterThanOrEqual(290);
  });

  test("on one resource leaves another resource's holds alone", async () => {
    const config = queue();
    await loop(config, 1);
    const [other] = await loop({ ...config, resource: "other" }, 1);
    expect(other).toBeGreaterThanOrEqual(290);
  });

  test("does not switch off a memory hold", async () => {
    const config = queue();
    await loop(config, 1);
    const handle = await acquireAdmission(config, {
      label: "memory",
      hold: {
        ...loaded().hold,
        memory: { psi_full_avg10: 40, max_wait_seconds: 0.2 },
      },
      holdSeam: { cpu: async () => reading(4), memory: () => 90 },
    });
    expect(handle.waitedMs).toBeGreaterThanOrEqual(190);
    handle.release();
  });
});

test("nothing but entries is left in the directories an older copy reads", async () => {
  const config = queue();
  const handle = await acquireAdmission(config, { label: "job" });
  const read = (dir: string) => readdirSync(join(config.dir, "res", dir));
  expect(read("held")).toEqual([handle.entry]);
  expect(read("tickets")).toEqual([]);
  const entry = JSON.parse(readFileSync(join(config.dir, "res", "held", handle.entry), "utf8"));
  expect(typeof entry.acquired_at).toBe("string");
  handle.release();
  expect(read("held")).toEqual([]);
  expect(existsSync(join(config.dir, "res", "lock"))).toBe(true);
});
