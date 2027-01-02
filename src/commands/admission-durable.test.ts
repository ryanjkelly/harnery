// The durable run through the real CLI: what reaches the caller, what survives
// the client, and what a cancel leaves behind.

import { afterEach, describe, expect, test } from "bun:test";
import { type ChildProcess, spawn } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { removeDir } from "../../tests/helpers/remove-dir.ts";
import type { EmitContext } from "../commander.ts";
import type { AgentIdentity } from "../core/agents/git-activity.ts";
import { acquireAdmission, admissionStatus } from "../lib/admission.ts";
import { memoryPressureFullAvg10 } from "../lib/admission-hold.ts";
import {
  classifyJob,
  createJobDir,
  DURABLE_JOB_SCHEMA_VERSION,
  type DurableJobDocument,
  type DurableJobStatus,
  jobsRoot,
  pruneJobs,
  readJobDocument,
  readJobStatus,
  requestJobCancel,
  writeJobDocument,
  writeJobStatus,
} from "../lib/durable-job.ts";
import { callerSlice } from "../lib/job-launch.ts";
import { processAlive } from "../lib/process-alive.ts";
import { startToken } from "../lib/process-identity.ts";
import { cancelJob, superviseJob } from "./admission-jobs.ts";

const CLI = resolve(import.meta.dir, "..", "cli.ts");
const POSIX = process.platform !== "win32";
const GIT_BASH = "C:/Program Files/Git/usr/bin/bash.exe";
const BASH = POSIX ? "bash" : "C:\\Program Files\\Git\\bin\\bash.exe";

const roots: string[] = [];
const strays: number[] = [];
afterEach(() => {
  for (const pid of strays.splice(0)) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // already gone, as it should be
    }
  }
  for (const root of roots.splice(0)) removeDir(root);
});

interface Client {
  process: ChildProcess;
  stdout: () => Buffer;
  stderr: () => string;
  exit: Promise<number | null>;
}

class Sandbox {
  readonly dir = mkdtempSync(join(tmpdir(), "harnery-durable-"));
  readonly jobs = join(this.dir, "jobs");
  readonly queue = join(this.dir, "queue");
  constructor() {
    roots.push(this.dir);
  }

  env(): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      HARNERY_ADMISSION_DIR: this.queue,
      HARNERY_JOBS_DIR: this.jobs,
      HARNERY_ADMISSION_HISTORY_DIR: join(this.dir, "history"),
      // The cgroup escape needs a live systemd; the rest must hold without it.
      HARNERY_JOB_SCOPE: "off",
    };
    delete env.HARNERY_ADMISSION_HELD;
    delete env.HARNERY_ADMISSION_SKIP;
    return env;
  }

  /** A script file the job runs with this runtime, the same on every platform. */
  script(name: string, source: string): string[] {
    const path = join(this.dir, `${name}.cjs`);
    writeFileSync(path, source);
    return [process.execPath, path];
  }

  admission(args: string[], detached = false): Client {
    const child = spawn(process.execPath, [CLI, "admission", ...args], {
      cwd: this.dir,
      env: this.env(),
      detached,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    child.stdout.on("data", (chunk: Buffer) => out.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => err.push(chunk));
    return {
      process: child,
      stdout: () => Buffer.concat(out),
      stderr: () => Buffer.concat(err).toString(),
      exit: new Promise((done) => child.on("close", (code) => done(code))),
    };
  }

  durable(argv: string[], detached = false): Client {
    return this.admission(["run", "--durable", "--resource", "t", "--", ...argv], detached);
  }

  /** The only job's directory, once its command runs. */
  async running(): Promise<string> {
    return await until(() => {
      const root = jobsRoot(this.jobs);
      const [id] = existsSync(root) ? readdirSync(root) : [];
      if (!id) return undefined;
      const status = readJobStatus(join(root, id));
      if (status?.child) strays.push(status.pid, status.child.pid);
      return status?.state === "running" ? join(root, id) : undefined;
    });
  }

  /** Run something in this process with the sandbox's environment. */
  async inside(action: () => Promise<unknown>): Promise<void> {
    const saved = { ...process.env };
    Object.assign(process.env, this.env());
    delete process.env.HARNERY_ADMISSION_HELD;
    try {
      await action();
    } finally {
      for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
      Object.assign(process.env, saved);
      process.exitCode = 0;
    }
  }

  holders(): number {
    return admissionStatus({ dir: this.queue, resource: "t", historyDir: null }).holders.length;
  }
}

async function until<T>(look: () => T | undefined | false, ms = 15_000): Promise<T> {
  const deadline = performance.now() + ms;
  while (performance.now() < deadline) {
    const found = look();
    if (found) return found;
    await Bun.sleep(25);
  }
  throw new Error(`nothing after ${ms}ms`);
}

/** Prints a line, runs until `go` exists, then prints the end and exits 3. */
const SLOW = `
const fs = require("node:fs");
process.stdout.write("begin\\n");
const timer = setInterval(() => {
  if (!fs.existsSync("go")) return;
  clearInterval(timer);
  process.stdout.write("end\\n");
  process.exitCode = 3;
}, 25);
`;

const quiet: EmitContext = {
  config() {},
  data() {},
  rows() {},
  text() {},
  file() {},
  error() {},
  log() {},
  setExitCode() {},
};

describe("what the caller gets", () => {
  test("stdout is the command's bytes alone, stderr and the exit code come through", async () => {
    const box = new Sandbox();
    const argv = box.script(
      "bytes",
      `const body = Buffer.alloc(1_500_000, 0);
       for (let i = 0; i < body.length; i++) body[i] = (i * 31 + (i >> 8)) & 255;
       process.stdout.write(body, () => process.stderr.write("oops\\n", () => process.exit(7)));`,
    );
    const client = box.durable(argv);
    expect(await client.exit).toBe(7);
    const expected = Buffer.alloc(1_500_000, 0);
    for (let i = 0; i < expected.length; i++) expected[i] = (i * 31 + (i >> 8)) & 255;
    expect(client.stdout().equals(expected)).toBe(true);
    expect(client.stderr()).toContain("oops\n");
    expect(client.stderr()).toContain("admission attach");
    expect(client.stderr()).toContain("admission cancel");
    expect(box.holders()).toBe(0);
  }, 30_000);

  // Git Bash and its tools lose their output to a log opened for appending.
  test.if(POSIX || existsSync(BASH))(
    "a shell's output lands in order, in the split logs and in a detached job's one log",
    async () => {
      const box = new Sandbox();
      const script = "echo one; echo two >&2; uname > /dev/null; echo three; exit 7";
      const client = box.durable([BASH, "-c", script]);
      expect(await client.exit).toBe(7);
      expect(client.stdout().toString()).toBe("one\nthree\n");
      expect(client.stderr()).toContain("two\n");

      const args = ["run", "--detach", "--json", "--resource", "t", "--", BASH, "-c", script];
      const launch = box.admission(args);
      expect(await launch.exit).toBe(0);
      const { job_dir } = JSON.parse(launch.stdout().toString()) as { job_dir: string };
      await until(() => readJobStatus(job_dir)?.state === "completed");
      expect(readFileSync(join(job_dir, "job.log"), "utf8")).toContain("one\ntwo\nthree\n");
    },
    30_000,
  );

  test.if(POSIX)(
    "a command killed by a signal exits as 128 plus the signal",
    async () => {
      const box = new Sandbox();
      const client = box.durable(box.script("dies", `process.kill(process.pid, "SIGKILL");`));
      expect(await client.exit).toBe(137);
    },
    30_000,
  );

  test("a nested run on the held resource runs at once instead of waiting on itself", async () => {
    const box = new Sandbox();
    const inner = JSON.stringify([CLI, "admission", "run", "--durable", "--resource", "t", "--"]);
    const client = box.durable(
      box.script(
        "outer",
        `const { spawnSync } = require("node:child_process");
         const command = [process.execPath, "-e", "console.log(process.env.HARNERY_ADMISSION_HELD)"];
         const run = spawnSync(process.execPath, [...${inner}, ...command], { stdio: "inherit" });
         process.exit(run.status);`,
      ),
    );
    expect(await client.exit).toBe(0);
    expect(client.stdout().toString()).toBe("t\n");
    expect(readdirSync(jobsRoot(box.jobs))).toHaveLength(1);
  }, 30_000);
});

describe("losing the client", () => {
  for (const signal of ["SIGKILL", "SIGTERM"] as const) {
    test.if(POSIX)(
      `the job survives ${signal} to the client's whole process group`,
      async () => {
        const box = new Sandbox();
        const client = box.durable(box.script("slow", SLOW), true);
        const jobDir = await box.running();
        process.kill(-(client.process.pid as number), signal);
        expect(await client.exit).toBe(signal === "SIGTERM" ? 143 : null);
        if (signal === "SIGTERM") expect(client.stderr()).toContain("the job carries on");
        expect(classifyJob(jobDir)).toMatchObject({ ok: true, report: { state: "running" } });
        expect(box.holders()).toBe(1);

        const back = box.admission(["attach", jobDir]);
        await until(() => back.stdout().length > 0);
        writeFileSync(join(box.dir, "go"), "");
        expect(await back.exit).toBe(3);
        // The whole output, including what the lost client had already shown.
        expect(back.stdout().toString()).toBe("begin\nend\n");
        expect(box.holders()).toBe(0);
      },
      30_000,
    );
  }

  test("the job is not a descendant of the client, so a tree kill misses it", async () => {
    const box = new Sandbox();
    const client = box.durable(box.script("slow", SLOW));
    const jobDir = await box.running();
    client.process.kill("SIGKILL");
    await client.exit;
    writeFileSync(join(box.dir, "go"), "");
    const report = await until(() => {
      const outcome = classifyJob(jobDir);
      return outcome.ok && outcome.report.terminal ? outcome.report : undefined;
    });
    expect(report.exit_code).toBe(3);
    if (process.platform === "linux") {
      const other = box.durable(box.script("slow2", "setTimeout(() => {}, 60_000)"));
      const ids = () => readdirSync(jobsRoot(box.jobs));
      const status = await until(() =>
        ids()
          .map((id) => readJobStatus(join(jobsRoot(box.jobs), id)))
          .find((found) => found?.state === "running"),
      );
      const { pid, child } = status as NonNullable<typeof status>;
      strays.push(pid, child?.pid ?? pid);
      const parent = /^PPid:\s+(\d+)$/m.exec(readFileSync(`/proc/${pid}/status`, "utf8"))?.[1];
      expect(Number(parent)).not.toBe(other.process.pid as number);
      other.process.kill("SIGINT");
      expect(await other.exit).toBe(130);
    }
  }, 40_000);
});

describe("cancelling", () => {
  /** Starts a helper of its own, writes both pids, and runs until stopped. */
  const FAMILY = `
const { spawn } = require("node:child_process");
const helper = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
require("node:fs").writeFileSync("pids", process.pid + " " + helper.pid);
setInterval(() => {}, 1000);
`;
  const family = (box: Sandbox) =>
    until(() => {
      const path = join(box.dir, "pids");
      const text = existsSync(path) ? readFileSync(path, "utf8") : "";
      return /^\d+ \d+$/.test(text) ? text.split(" ").map(Number) : undefined;
    });

  test.if(POSIX)(
    "Ctrl-C stops the command and its helpers and frees the slot",
    async () => {
      const box = new Sandbox();
      const client = box.durable(box.script("family", FAMILY));
      await box.running();
      const pids = await family(box);
      strays.push(...pids);
      client.process.kill("SIGINT");
      expect(await client.exit).toBe(130);
      for (const pid of pids) await until(() => !processAlive(pid), 5_000);
      expect(box.holders()).toBe(0);
    },
    30_000,
  );

  test.if(!POSIX && existsSync(GIT_BASH))(
    "admission cancel reaches what Git Bash started behind broken parent links",
    async () => {
      const box = new Sandbox();
      const inner = "read p < /proc/$$/winpid; echo $p > pid.txt; /usr/bin/sleep 50; true";
      const runner = [GIT_BASH, "-c", '"$@"; exit $?', "bash"];
      const client = box.durable([
        ...runner,
        "/usr/bin/timeout",
        "60",
        "/usr/bin/bash",
        "-c",
        inner,
      ]);
      const job = await box.running();
      const file = join(box.dir, "pid.txt");
      const pid = await until(() => existsSync(file) && Number(readFileSync(file, "utf8")));
      strays.push(pid);
      expect(await box.admission(["cancel", "--force", job]).exit).toBe(0);
      await until(() => !processAlive(pid));
      expect(await client.exit).toBe(130);
      expect(box.holders()).toBe(0);
    },
    30_000,
  );

  test("admission cancel stops a running job and a queued one that never ran", async () => {
    const box = new Sandbox();
    const first = box.durable(box.script("family", FAMILY));
    const firstDir = await box.running();
    const pids = await family(box);
    strays.push(...pids);
    const second = box.durable(box.script("never", `require("node:fs").writeFileSync("ran", "")`));
    const secondDir = await until(() =>
      readdirSync(jobsRoot(box.jobs))
        .map((id) => join(jobsRoot(box.jobs), id))
        .find((dir) => dir !== firstDir && readJobStatus(dir)?.queue?.message),
    );
    await until(() => second.stderr().includes("Waiting for a t slot behind"));
    expect(await box.admission(["cancel", "--force", secondDir]).exit).toBe(0);
    expect(await second.exit).toBe(130);
    expect(await box.admission(["cancel", "--force", firstDir]).exit).toBe(0);
    expect(await first.exit).toBe(130);
    for (const pid of pids) await until(() => !processAlive(pid), 5_000);
    expect(existsSync(join(box.dir, "ran"))).toBe(false);
    expect(box.holders()).toBe(0);
    // Asking again is harmless.
    expect(await box.admission(["cancel", "--force", firstDir]).exit).toBe(0);
  }, 40_000);

  /** A record as a job leaves it, with any status. */
  function record(box: Sandbox, status: Partial<DurableJobStatus>, owner?: AgentIdentity): string {
    const jobDir = createJobDir(box.jobs, "theirs");
    const stamp = new Date().toISOString();
    writeJobDocument(jobDir, {
      schema_version: DURABLE_JOB_SCHEMA_VERSION,
      job_id: "theirs",
      resource: "t",
      capacity: 1,
      label: "theirs",
      argv: ["x"],
      cwd: box.dir,
      created_at: stamp,
      output: "split",
      ...(owner ? { owner } : {}),
    });
    writeJobStatus(jobDir, {
      schema_version: DURABLE_JOB_SCHEMA_VERSION,
      job_id: "theirs",
      pid: process.pid,
      state: "running",
      started_at: stamp,
      updated_at: stamp,
      ...status,
    });
    return jobDir;
  }

  test("another agent's job is refused", async () => {
    const box = new Sandbox();
    const jobDir = record(box, {}, { instance_id: "someone-else", agent: "Nova" });
    const errors: unknown[] = [];
    const caller = { instance_id: "me", agent: "Orion" };
    const emit = { ...quiet, error: (error: unknown) => errors.push(error) } as EmitContext;
    expect(await cancelJob(emit, jobDir, { force: false, caller })).toBe(1);
    expect(JSON.stringify(errors)).toContain("agent-Nova");
    expect(existsSync(join(jobDir, "cancel.json"))).toBe(false);
  });

  test("a caller nobody can identify is refused, and so is a job without an owner", async () => {
    for (const owner of [{ instance_id: "someone-else", agent: "Nova" }, undefined]) {
      const box = new Sandbox();
      const jobDir = record(box, {}, owner);
      const cancel = box.admission(["cancel", jobDir]);
      expect(await cancel.exit).toBe(1);
      expect(cancel.stderr()).toContain("--force");
      expect(existsSync(join(jobDir, "cancel.json"))).toBe(false);
    }
  }, 20_000);

  test("a process that is not provably the job's command is never signalled", async () => {
    const other = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
      stdio: "ignore",
      detached: POSIX,
    });
    const pid = other.pid as number;
    strays.push(pid);
    const gone = Bun.spawn([process.execPath, "-e", ""]);
    await gone.exited;
    // No start time recorded, so the pid could be anybody's.
    const box = new Sandbox();
    const jobDir = record(box, { pid: gone.pid, child: { pid } });
    const cancel = box.admission(["cancel", "--force", jobDir]);
    expect(await cancel.exit).toBe(1);
    expect(cancel.stderr()).toContain(`pid ${pid}`);
    // Another start time: somebody else's for certain.
    const reused = new Sandbox();
    const theirs = record(reused, { pid: gone.pid, child: { pid, start: "another" } });
    if (startToken(process.pid)) {
      expect(await reused.admission(["cancel", "--force", theirs]).exit).toBe(0);
    }
    expect(processAlive(pid)).toBe(true);
  }, 20_000);

  test("a launch nobody answered ends for the attached client and cannot run later", async () => {
    const box = new Sandbox();
    const ago = new Date(Date.now() - 61_000).toISOString();
    // The pid is a live client's, as in the record a client writes.
    const jobDir = record(box, { state: "launching", started_at: ago, updated_at: ago });
    for (const name of ["stdout.log", "stderr.log"]) writeFileSync(join(jobDir, name), "");
    const back = box.admission(["attach", jobDir]);
    expect(await back.exit).toBe(6);
    expect(back.stderr()).toContain("never started");
    await box.inside(() => superviseJob(quiet, { jobDir }));
    expect(readJobStatus(jobDir)).toMatchObject({ exit_code: 1, ended_by: "launch-expired" });
    expect(box.holders()).toBe(0);
  }, 20_000);
});

// Where the system ties a child to its parent's life (Windows), there is no
// command left to speak of.
describe.if(POSIX)("losing the supervisor", () => {
  test("the command keeps its slot, and everyone is told the truth about it", async () => {
    const box = new Sandbox();
    const client = box.durable(box.script("slow", SLOW));
    const jobDir = await box.running();
    await until(() => client.stdout().length > 0);
    process.kill(readJobStatus(jobDir)?.pid as number, "SIGKILL");
    await until(() => client.stderr().includes("still runs"));
    expect(client.process.exitCode).toBe(null);
    expect(classifyJob(jobDir)).toMatchObject({ ok: true, report: { state: "unsupervised" } });

    // The slot is taken, so the next job waits, and a second view opens.
    const next = box.durable(box.script("next", `require("node:fs").writeFileSync("ran", "")`));
    await until(() => next.stderr().includes("Waiting for a t slot behind"));
    const back = box.admission(["attach", jobDir]);
    await until(() => back.stderr().includes("still runs"));
    const wait = box.admission(["wait", jobDir]);
    await until(() => wait.stderr().includes("still runs") || wait.stdout().length > 0);
    await Bun.sleep(600);
    expect(existsSync(join(box.dir, "ran"))).toBe(false);

    writeFileSync(join(box.dir, "go"), "");
    for (const view of [client, back]) {
      expect(await view.exit).toBe(6);
      expect(view.stdout().toString()).toBe("begin\nend\n");
      expect(view.stderr()).toContain("Nobody was left to record its exit code");
    }
    expect(await wait.exit).toBe(4);
    expect(await next.exit).toBe(0);
    expect(box.holders()).toBe(0);
  }, 40_000);

  for (const how of ["cancel", "Ctrl-C"] as const) {
    test(`${how} still stops the command`, async () => {
      const box = new Sandbox();
      const client = box.durable(box.script("slow", SLOW));
      const jobDir = await box.running();
      const pid = readJobStatus(jobDir)?.child?.pid as number;
      process.kill(readJobStatus(jobDir)?.pid as number, "SIGKILL");
      await until(() => client.stderr().includes("still runs"));
      if (how === "cancel") {
        expect(await box.admission(["cancel", "--force", jobDir]).exit).toBe(0);
        expect(await client.exit).toBe(6);
      } else {
        client.process.kill("SIGINT");
        expect(await client.exit).toBe(130);
      }
      expect(processAlive(pid)).toBe(false);
      expect(box.holders()).toBe(0);
    }, 30_000);
  }

  test("a foreground run killed by force leaves its command in the slot too", async () => {
    const box = new Sandbox();
    const run = box.admission(["run", "--resource", "t", "--", ...box.script("slow", SLOW)]);
    await until(() => run.stdout().length > 0);
    run.process.kill("SIGKILL");
    await until(() => run.process.signalCode !== null);
    expect(box.holders()).toBe(1);
    writeFileSync(join(box.dir, "go"), "");
    await until(() => box.holders() === 0);
  }, 20_000);
});

describe("the job record", () => {
  function seed(box: Sandbox, id: string, argv: string[]): string {
    const jobDir = createJobDir(box.jobs, id);
    writeJobDocument(jobDir, {
      schema_version: DURABLE_JOB_SCHEMA_VERSION,
      job_id: id,
      resource: "t",
      capacity: 1,
      label: id,
      argv,
      cwd: box.dir,
      created_at: new Date().toISOString(),
      output: "split",
      defer_on_cpu: { runnable_per_cpu: 1.75, max_wait_seconds: 300, sustained_seconds: 5 },
    });
    return jobDir;
  }

  test.if(POSIX && process.getuid?.() !== 0)(
    "a record that cannot be written does not end the job or free its slot",
    async () => {
      const box = new Sandbox();
      const holder = await acquireAdmission(
        { dir: box.queue, resource: "t", capacity: 1, historyDir: null },
        { label: "first" },
      );
      const jobDir = seed(box, "full", box.script("slow", SLOW));
      // This machine's real load must not decide how long the test takes.
      const document = readJobDocument(jobDir) as DurableJobDocument;
      writeJobDocument(jobDir, { ...document, defer_on_cpu: undefined });
      for (const name of ["stdout.log", "stderr.log"]) writeFileSync(join(jobDir, name), "");
      const output = () => readFileSync(join(jobDir, "stdout.log"), "utf8");
      try {
        await box.inside(async () => {
          const job = superviseJob(quiet, { jobDir });
          await until(() => readJobStatus(jobDir)?.queue?.message);
          chmodSync(jobDir, 0o500);
          holder.release();
          await until(() => output() === "begin\n");
          expect(box.holders()).toBe(1);
          writeFileSync(join(box.dir, "go"), "");
          await until(() => box.holders() === 0);
          expect(output()).toBe("begin\nend\n");
          chmodSync(jobDir, 0o700);
          await job;
        });
      } finally {
        chmodSync(jobDir, 0o700);
      }
      expect(readJobStatus(jobDir)).toMatchObject({ state: "completed", exit_code: 3 });
      expect(readJobStatus(jobDir)?.ended_by).toBeUndefined();
    },
    30_000,
  );

  test("a cancel that is already on disk stops the job before it runs", async () => {
    const box = new Sandbox();
    const argv = box.script("never", `require("node:fs").writeFileSync("ran", "")`);
    const jobDir = seed(box, "early", argv);
    requestJobCancel(jobDir, "test");
    await box.inside(() => superviseJob(quiet, { jobDir }));
    expect(readJobStatus(jobDir)).toMatchObject({ state: "completed", ended_by: "cancelled" });
    expect(existsSync(join(box.dir, "ran"))).toBe(false);
  });

  // The message about the limit comes between the last look at the queue and
  // the start, so a cancel written there is the latest one there can be.
  test.if(memoryPressureFullAvg10() !== undefined)(
    "a cancel that arrives as the slot is taken stops the job before it runs",
    async () => {
      const box = new Sandbox();
      const argv = box.script("never", `require("node:fs").writeFileSync("ran", "")`);
      const jobDir = seed(box, "late", argv);
      writeJobDocument(jobDir, {
        ...(readJobDocument(jobDir) as DurableJobDocument),
        defer_on_cpu: undefined,
        defer_on_pressure: { psi_full_avg10: -1, max_wait_seconds: 0.01 },
      });
      const emit: EmitContext = {
        ...quiet,
        log: (message) => {
          if (message.includes("Starting")) requestJobCancel(jobDir, "test");
        },
      };
      await box.inside(() => superviseJob(emit, { jobDir }));
      expect(existsSync(join(jobDir, "cancel.json"))).toBe(true);
      expect(readJobStatus(jobDir)).toMatchObject({ state: "completed", ended_by: "cancelled" });
      expect(existsSync(join(box.dir, "ran"))).toBe(false);
    },
  );

  test("a queue timeout is told apart from a command that exits 4", async () => {
    const box = new Sandbox();
    await box.inside(async () => {
      const entry = { pid: process.pid, label: "holder", created_at: new Date().toISOString() };
      const held = join(box.queue, "t", "held");
      mkdirSync(held, { recursive: true });
      writeFileSync(
        join(held, `${Date.now()}-${process.pid}-aaaaaaaa.json`),
        JSON.stringify(entry),
      );
      const jobDir = seed(box, "late", ["x"]);
      await superviseJob(quiet, { jobDir, timeout: "0.001" });
      expect(readJobStatus(jobDir)).toMatchObject({ exit_code: 4, ended_by: "queue-timeout" });
    });
  });

  test("load limits survive the trip through the record", () => {
    const box = new Sandbox();
    expect(readJobDocument(seed(box, "limits", ["x"]))?.defer_on_cpu).toEqual({
      runnable_per_cpu: 1.75,
      max_wait_seconds: 300,
      sustained_seconds: 5,
    });
  });

  test("old ended records are removed; running and recent ones stay", () => {
    const box = new Sandbox();
    const ago = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString();
    for (const [id, state, days] of [
      ["old", "completed", 8],
      ["recent", "completed", 1],
      ["long", "running", 8],
    ] as const) {
      writeJobStatus(seed(box, id, ["x"]), {
        schema_version: DURABLE_JOB_SCHEMA_VERSION,
        job_id: id,
        pid: process.pid,
        state,
        started_at: ago(days),
        updated_at: ago(days),
      });
    }
    pruneJobs(box.jobs);
    expect(readdirSync(jobsRoot(box.jobs)).sort()).toEqual(["long", "recent"]);
  });

  test("dead, incomplete and corrupt records go once nothing of them is alive", () => {
    const box = new Sandbox();
    const at = new Date(Date.now() - 8 * 86_400_000);
    const stamp = at.toISOString();
    const status = (id: string, more: Partial<DurableJobStatus>): DurableJobStatus => ({
      schema_version: DURABLE_JOB_SCHEMA_VERSION,
      job_id: id,
      pid: 999_999_999,
      state: "running",
      started_at: stamp,
      updated_at: stamp,
      ...more,
    });
    writeJobStatus(seed(box, "dead", ["x"]), status("dead", {}));
    const start = startToken(process.pid);
    const mine = { pid: process.pid, ...(start ? { start } : {}) };
    writeJobStatus(seed(box, "command-alive", ["x"]), status("command-alive", { child: mine }));
    seed(box, "no-status", ["x"]);
    for (const id of ["corrupt", "corrupt-in-queue", "corrupt-recent"]) {
      writeFileSync(join(seed(box, id, ["x"]), "status.json"), "{ cut sho");
    }
    const root = jobsRoot(box.jobs);
    for (const id of readdirSync(root)) {
      if (id === "corrupt-recent") continue;
      for (const name of readdirSync(join(root, id))) utimesSync(join(root, id, name), at, at);
      utimesSync(join(root, id), at, at);
    }
    pruneJobs(box.jobs, { inQueue: () => new Set([join(root, "corrupt-in-queue")]) });
    const left = ["corrupt-in-queue", "corrupt-recent"];
    // Without a start time eight days prove that the pid is somebody else's.
    if (start) left.unshift("command-alive");
    expect(readdirSync(root).sort()).toEqual(left);
  });
});

test("the job's scope joins the caller's own slice, so that slice's limits still apply", () => {
  const user = "/user.slice/user-1000.slice/user@1000.service";
  expect(
    callerSlice(`0::${user}/app.slice/app-ide.slice/app-ide-agents.slice/agent-1.scope\n`),
  ).toBe("app-ide-agents.slice");
  // A login session belongs to the system manager, and version 1 groups have no such path.
  expect(callerSlice("0::/user.slice/user-1000.slice/session-3.scope\n")).toBeUndefined();
  expect(callerSlice("4:memory:/user.slice\n")).toBeUndefined();
});
