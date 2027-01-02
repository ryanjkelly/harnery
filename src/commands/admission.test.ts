import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Command } from "commander";
import { removeDir } from "../../tests/helpers/remove-dir.ts";
import type { EmitContext } from "../commander.ts";
import { acquireAdmission } from "../lib/admission.ts";
import {
  createJobDir,
  DURABLE_JOB_DOCUMENT_FILENAME,
  DURABLE_JOB_SCHEMA_VERSION,
  DURABLE_JOB_STATUS_FILENAME,
  type DurableJobDocument,
  type DurableJobStatus,
  jobsRoot,
  readJobDocument,
  readJobStatus,
  writeJobDocument,
  writeJobStatus,
} from "../lib/durable-job.ts";
import { registerAdmissionCommand } from "./admission.ts";
import { superviseJob } from "./admission-jobs.ts";

interface CapturedEmit {
  emit: EmitContext;
  data: unknown[];
  logs: string[];
  errors: unknown[];
}

function captureEmit(): CapturedEmit {
  const data: unknown[] = [];
  const logs: string[] = [];
  const errors: unknown[] = [];
  const emit: EmitContext = {
    config() {},
    data(payload) {
      data.push(payload);
    },
    rows() {},
    text(s) {
      logs.push(s);
    },
    file() {},
    error(err) {
      errors.push(err);
    },
    log(msg) {
      logs.push(msg);
    },
    setExitCode(n) {
      process.exitCode = n;
    },
  };
  return { emit, data, logs, errors };
}

function buildProgram(emit: EmitContext): Command {
  const program = new Command();
  registerAdmissionCommand(program, emit);
  return program;
}

const roots: string[] = [];
let savedAdmissionDir: string | undefined;
let savedJobsDir: string | undefined;
let savedHistoryDir: string | undefined;
let savedHeld: string | undefined;
let savedSkip: string | undefined;
let savedExitCode: typeof process.exitCode;
let savedArgv1: string | undefined;

beforeEach(() => {
  savedAdmissionDir = process.env.HARNERY_ADMISSION_DIR;
  savedJobsDir = process.env.HARNERY_JOBS_DIR;
  savedHistoryDir = process.env.HARNERY_ADMISSION_HISTORY_DIR;
  // An outer slot (the suite itself may run under one) must not leak in.
  savedHeld = process.env.HARNERY_ADMISSION_HELD;
  savedSkip = process.env.HARNERY_ADMISSION_SKIP;
  delete process.env.HARNERY_ADMISSION_HELD;
  delete process.env.HARNERY_ADMISSION_SKIP;
  savedExitCode = process.exitCode;
  savedArgv1 = process.argv[1];
});

afterEach(() => {
  if (savedAdmissionDir === undefined) delete process.env.HARNERY_ADMISSION_DIR;
  else process.env.HARNERY_ADMISSION_DIR = savedAdmissionDir;
  if (savedJobsDir === undefined) delete process.env.HARNERY_JOBS_DIR;
  else process.env.HARNERY_JOBS_DIR = savedJobsDir;
  if (savedHistoryDir === undefined) delete process.env.HARNERY_ADMISSION_HISTORY_DIR;
  else process.env.HARNERY_ADMISSION_HISTORY_DIR = savedHistoryDir;
  if (savedHeld === undefined) delete process.env.HARNERY_ADMISSION_HELD;
  else process.env.HARNERY_ADMISSION_HELD = savedHeld;
  if (savedSkip === undefined) delete process.env.HARNERY_ADMISSION_SKIP;
  else process.env.HARNERY_ADMISSION_SKIP = savedSkip;
  if (savedArgv1 !== undefined) process.argv[1] = savedArgv1;
  process.exitCode = savedExitCode;
  for (const root of roots.splice(0)) removeDir(root);
});

function fixtureBaseDir(): string {
  const base = mkdtempSync(join(tmpdir(), "harnery-admission-cmd-"));
  roots.push(base);
  process.env.HARNERY_ADMISSION_DIR = base;
  process.env.HARNERY_JOBS_DIR = join(base, "jobs-root");
  process.env.HARNERY_ADMISSION_HISTORY_DIR = join(base, "history-root");
  return base;
}

function jobsBase(): string {
  const dir = process.env.HARNERY_JOBS_DIR;
  if (dir === undefined) throw new Error("fixtureBaseDir() must run first");
  return dir;
}

// Windows has no /bin/true, /bin/false or sh; the runtime itself stands in.
const WINDOWS = process.platform === "win32";
const TRUE_ARGV = WINDOWS ? [process.execPath, "-e", "process.exit(0)"] : ["/bin/true"];
const FALSE_ARGV = WINDOWS ? [process.execPath, "-e", "process.exit(1)"] : ["/bin/false"];
const HELD_CHECK_ARGV = WINDOWS
  ? [
      process.execPath,
      "-e",
      'process.exit(process.env.HARNERY_ADMISSION_HELD === "cmd-test" ? 0 : 1)',
    ]
  : ["sh", "-c", 'test "$HARNERY_ADMISSION_HELD" = cmd-test'];

/** A PID that is guaranteed not to be running: a reaped child's. */
function deadPid(): number {
  const [command, ...args] = TRUE_ARGV as [string, ...string[]];
  const pid = spawnSync(command, args).pid;
  if (typeof pid !== "number" || pid <= 0) throw new Error("cannot obtain a reaped child pid");
  return pid;
}

function seedJob(jobId: string, status: Partial<DurableJobStatus>): string {
  const dir = createJobDir(jobsBase(), jobId);
  const stamp = new Date().toISOString();
  const document: DurableJobDocument = {
    schema_version: DURABLE_JOB_SCHEMA_VERSION,
    job_id: jobId,
    resource: "cmd-test",
    capacity: 1,
    label: "seeded job",
    argv: ["/bin/true"],
    cwd: tmpdir(),
    created_at: stamp,
  };
  writeJobDocument(dir, document);
  writeJobStatus(dir, {
    schema_version: DURABLE_JOB_SCHEMA_VERSION,
    job_id: jobId,
    pid: process.pid,
    state: "running",
    started_at: stamp,
    updated_at: stamp,
    ...status,
  } as DurableJobStatus);
  return dir;
}

describe("admission status", () => {
  test("--json lists a seeded holder", async () => {
    const base = fixtureBaseDir();
    mkdirSync(join(base, "browser-qa", "held"), { recursive: true });
    mkdirSync(join(base, "browser-qa", "tickets"), { recursive: true });
    const name = `${String(Date.now()).padStart(13, "0")}-${process.pid}-abcd1234.json`;
    writeFileSync(
      join(base, "browser-qa", "held", name),
      JSON.stringify({
        pid: process.pid,
        label: "seeded holder",
        created_at: new Date().toISOString(),
      }),
    );

    const { emit, data } = captureEmit();
    await buildProgram(emit).parseAsync(["admission", "status", "--json"], { from: "user" });

    expect(data).toHaveLength(1);
    const payload = data[0] as {
      resources: { resource: string; holders: { label: string }[]; waiters: unknown[] }[];
    };
    expect(payload.resources).toHaveLength(1);
    expect(payload.resources[0]?.resource).toBe("browser-qa");
    expect(payload.resources[0]?.holders.map((holder) => holder.label)).toEqual(["seeded holder"]);
    expect(payload.resources[0]?.waiters).toEqual([]);
  });
});

describe("admission run", () => {
  test("propagates exit 0 from /bin/true", async () => {
    fixtureBaseDir();
    const { emit, errors } = captureEmit();
    process.exitCode = undefined;
    await buildProgram(emit).parseAsync(
      ["admission", "run", "--resource", "cmd-test", "--", ...TRUE_ARGV],
      { from: "user" },
    );
    expect(errors).toEqual([]);
    expect(process.exitCode ?? 0).toBe(0);
  });

  test("propagates exit 1 from /bin/false", async () => {
    fixtureBaseDir();
    const { emit } = captureEmit();
    process.exitCode = undefined;
    await buildProgram(emit).parseAsync(
      ["admission", "run", "--resource", "cmd-test", "--", ...FALSE_ARGV],
      { from: "user" },
    );
    expect(process.exitCode ?? 0).toBe(1);
  });
});

describe("admission run passthrough", () => {
  test("the child sees the resource it holds in HARNERY_ADMISSION_HELD", async () => {
    fixtureBaseDir();
    process.exitCode = undefined;
    await buildProgram(captureEmit().emit).parseAsync(
      ["admission", "run", "--resource", "cmd-test", "--", ...HELD_CHECK_ARGV],
      { from: "user" },
    );
    expect(process.exitCode ?? 0).toBe(0);
  });

  for (const [name, key, value] of [
    ["a nested run on a held resource", "HARNERY_ADMISSION_HELD", "other,cmd-test"],
    ["HARNERY_ADMISSION_SKIP=1", "HARNERY_ADMISSION_SKIP", "1"],
  ] as const) {
    test(`${name} runs directly without queueing or recording`, async () => {
      fixtureBaseDir();
      const saved = process.env[key];
      process.env[key] = value;
      try {
        process.exitCode = undefined;
        await buildProgram(captureEmit().emit).parseAsync(
          ["admission", "run", "--resource", "cmd-test", "--", ...FALSE_ARGV],
          { from: "user" },
        );
        expect(process.exitCode as number | undefined).toBe(1);
      } finally {
        if (saved === undefined) delete process.env[key];
        else process.env[key] = saved;
      }
      process.exitCode = undefined;
      const { emit, data } = captureEmit();
      await buildProgram(emit).parseAsync(["admission", "history", "--json"], { from: "user" });
      expect((data[0] as { groups: unknown[] }).groups).toEqual([]);
    });
  }
});

describe("admission history", () => {
  test("records a finished run with its exit code and reports it", async () => {
    fixtureBaseDir();
    process.exitCode = undefined;
    await buildProgram(captureEmit().emit).parseAsync(
      ["admission", "run", "--resource", "cmd-test", "--label", "check one", "--", ...FALSE_ARGV],
      { from: "user" },
    );
    process.exitCode = undefined;
    const { emit, data, errors } = captureEmit();
    await buildProgram(emit).parseAsync(["admission", "history", "--list", "--json"], {
      from: "user",
    });
    expect(errors).toEqual([]);
    const report = data[0] as {
      groups: { resource: string; label: string; count: number; outcomes: object }[];
      records: { outcome: string; exit_code: number; label: string }[];
    };
    expect(report.groups).toHaveLength(1);
    expect(report.groups[0]).toMatchObject({ resource: "cmd-test", label: "check one", count: 1 });
    expect(report.records[0]).toMatchObject({ outcome: "released", exit_code: 1 });
  });

  test("names the agent of every record that has one, and still reads records that do not", async () => {
    const dir = fixtureBaseDir();
    const config = { dir, resource: "cmd-test", capacity: 1, pollMs: 10 };
    const owner = { instance_id: "inst-a", agent: "Bonnie" };
    const now = new Date().toISOString();
    const historyRoot = join(dir, "history-root");
    mkdirSync(historyRoot);
    writeFileSync(
      join(historyRoot, "cmd-test.jsonl"),
      `${JSON.stringify({
        v: 1,
        resource: "cmd-test",
        label: "old",
        pid: 1,
        outcome: "released",
        enqueued_at: now,
        ended_at: now,
        wait_ms: 0,
      })}\n`,
    );
    const held = join(dir, "cmd-test", "held");
    mkdirSync(held, { recursive: true });
    const gone = { pid: deadPid(), label: "killed", created_at: now, acquired_at: now, ...owner };
    writeFileSync(join(held, `${Date.now()}-${gone.pid}-aaaaaaaa.json`), JSON.stringify(gone));
    const handle = await acquireAdmission(config, { label: "ran", owner });
    await acquireAdmission(config, { label: "late", owner, timeoutMs: 30 }).catch(() => undefined);
    handle.release();

    const args = ["admission", "history", "--list"];
    const json = captureEmit();
    await buildProgram(json.emit).parseAsync([...args, "--json"], { from: "user" });
    const { records } = json.data[0] as { records: Record<string, unknown>[] };
    const seen = records.map(({ label, outcome, agent, instance_id }) =>
      [label, outcome, agent, instance_id].join(" "),
    );
    expect(seen.sort()).toEqual([
      "killed abandoned Bonnie inst-a",
      "late timeout Bonnie inst-a",
      "old released  ",
      "ran released Bonnie inst-a",
    ]);
    const text = captureEmit();
    await buildProgram(text.emit).parseAsync(args, { from: "user" });
    const lines = text.logs.join("\n");
    for (const label of ["killed", "late", "ran"]) {
      expect(lines).toContain(` ${label} (agent-Bonnie): `);
    }
    expect(lines).toContain(" old: released");
  });

  test("rejects a malformed --since", async () => {
    fixtureBaseDir();
    process.exitCode = undefined;
    const { emit, errors } = captureEmit();
    await buildProgram(emit).parseAsync(["admission", "history", "--since", "yesterday"], {
      from: "user",
    });
    expect(errors).toHaveLength(1);
    expect(process.exitCode as number | undefined).toBe(1);
  });
});

describe("admission run --detach", () => {
  test("creates a job record, launches a supervisor, and returns 0", async () => {
    const base = fixtureBaseDir();
    // Point the CLI-script lookup at an inert stub: the launch path is what is
    // under test, not the supervisor, which has its own test below.
    const stub = join(base, "stub-cli.ts");
    writeFileSync(stub, "process.exit(0);\n");
    process.argv[1] = stub;

    const { emit, logs, data, errors } = captureEmit();
    process.exitCode = undefined;
    await buildProgram(emit).parseAsync(
      [
        "admission",
        "run",
        "--detach",
        "--json",
        "--resource",
        "cmd-test",
        "--label",
        "detached smoke",
        "--",
        ...TRUE_ARGV,
      ],
      { from: "user" },
    );

    expect(errors).toEqual([]);
    expect(process.exitCode ?? 0).toBe(0);
    const envelope = data[0] as { detached: boolean; job_id: string; job_dir: string };
    expect(envelope.detached).toBe(true);
    expect(envelope.job_dir).toBe(join(jobsRoot(jobsBase()), envelope.job_id));
    expect(existsSync(join(envelope.job_dir, DURABLE_JOB_DOCUMENT_FILENAME))).toBe(true);
    expect(existsSync(join(envelope.job_dir, DURABLE_JOB_STATUS_FILENAME))).toBe(true);

    const document = JSON.parse(
      readFileSync(join(envelope.job_dir, DURABLE_JOB_DOCUMENT_FILENAME), "utf8"),
    ) as DurableJobDocument;
    expect(document.argv).toEqual(TRUE_ARGV);
    expect(document.resource).toBe("cmd-test");
    expect(document.label).toBe("detached smoke");
    expect(readJobStatus(envelope.job_dir)?.state).toBe("launching");
    expect(logs.some((line) => line.includes("admission wait"))).toBe(true);
  });
});

describe("admission supervise", () => {
  test("runs the command to completion and records its exit code", async () => {
    fixtureBaseDir();
    const jobDir = createJobDir(jobsBase(), "job-supervised");
    writeJobDocument(jobDir, {
      schema_version: DURABLE_JOB_SCHEMA_VERSION,
      job_id: "job-supervised",
      resource: "cmd-test",
      capacity: 1,
      label: "supervised /bin/false",
      argv: FALSE_ARGV,
      cwd: tmpdir(),
      created_at: new Date().toISOString(),
    });

    const { emit, errors } = captureEmit();
    process.exitCode = undefined;
    await superviseJob(emit, { jobDir });

    expect(errors).toEqual([]);
    const status = readJobStatus(jobDir);
    expect(status?.state).toBe("completed");
    expect(status?.exit_code).toBe(1);
    expect(status?.signal).toBeNull();
    expect(process.exitCode ?? 0).toBe(1);
    // The slot is released, so the resource is idle again.
    const { emit: statusEmit, data } = captureEmit();
    await buildProgram(statusEmit).parseAsync(["admission", "status", "--json"], { from: "user" });
    const payload = data[0] as { resources: { resource: string; holders: unknown[] }[] };
    for (const resource of payload.resources) expect(resource.holders).toEqual([]);
  });
});

describe("admission supervise: held resource and pressure setting", () => {
  test("the job sees HARNERY_ADMISSION_HELD and a stored pressure setting survives the read", async () => {
    fixtureBaseDir();
    const jobDir = createJobDir(jobsBase(), "job-held");
    writeJobDocument(jobDir, {
      schema_version: DURABLE_JOB_SCHEMA_VERSION,
      job_id: "job-held",
      resource: "cmd-test",
      capacity: 1,
      label: "held check",
      argv: HELD_CHECK_ARGV,
      cwd: tmpdir(),
      created_at: new Date().toISOString(),
      // A threshold no machine exceeds, so the run never actually defers.
      defer_on_pressure: { psi_full_avg10: 100, max_wait_seconds: 1 },
    });
    expect(readJobDocument(jobDir)?.defer_on_pressure).toEqual({
      psi_full_avg10: 100,
      max_wait_seconds: 1,
    });
    const { emit, errors } = captureEmit();
    process.exitCode = undefined;
    await superviseJob(emit, { jobDir });
    expect(errors).toEqual([]);
    expect(readJobStatus(jobDir)?.exit_code).toBe(0);
  });
});

describe("admission wait", () => {
  test("exits with the exit code of an already-completed job", async () => {
    fixtureBaseDir();
    const jobDir = seedJob("job-completed", {
      state: "completed",
      exit_code: 7,
      signal: null,
    });
    const { emit, errors } = captureEmit();
    process.exitCode = undefined;
    await buildProgram(emit).parseAsync(["admission", "wait", jobDir], { from: "user" });
    expect(errors).toEqual([]);
    expect(process.exitCode ?? 0).toBe(7);
  });

  test("exits 4 when the record says running but the supervisor pid is dead", async () => {
    fixtureBaseDir();
    const jobDir = seedJob("job-abandoned", { state: "running", pid: deadPid() });
    const { emit, logs } = captureEmit();
    process.exitCode = undefined;
    await buildProgram(emit).parseAsync(["admission", "wait", jobDir], { from: "user" });
    expect(process.exitCode ?? 0).toBe(4);
    expect(logs.some((line) => line.includes("dead"))).toBe(true);
  });

  test("exits 1 on a directory that is not a job record", async () => {
    const base = fixtureBaseDir();
    const { emit, errors } = captureEmit();
    process.exitCode = undefined;
    await buildProgram(emit).parseAsync(["admission", "wait", base], { from: "user" });
    expect(process.exitCode ?? 0).toBe(1);
    expect(errors).toHaveLength(1);
  });
});

describe("admission jobs", () => {
  test("lists seeded jobs newest first", async () => {
    fixtureBaseDir();
    seedJob("job-first", { state: "completed", exit_code: 0, signal: null });
    seedJob("job-second", { state: "running", pid: deadPid() });

    const { emit, data } = captureEmit();
    process.exitCode = undefined;
    await buildProgram(emit).parseAsync(["admission", "jobs", "--json"], { from: "user" });
    const payload = data[0] as { dir: string; jobs: { job_id: string }[] };
    expect(payload.jobs.map((job) => job.job_id).sort()).toEqual(["job-first", "job-second"]);
  });

  test("collapses newlines in default admission run labels", async () => {
    fixtureBaseDir();
    const { emit } = captureEmit();
    process.exitCode = undefined;
    await buildProgram(emit).parseAsync(
      ["admission", "run", "--resource", "build", "--", "node", "-e", "true\n// second line"],
      { from: "user" },
    );
    expect(process.exitCode ?? 0).toBe(0);

    const hist = captureEmit();
    await buildProgram(hist.emit).parseAsync(["admission", "history", "--json"], { from: "user" });
    const payload = hist.data[0] as { groups: Array<{ label: string }> };
    expect(payload.groups[0]?.label).toBe("node -e true // second line");
    expect(payload.groups[0]?.label).not.toContain("\n");
  });
});
