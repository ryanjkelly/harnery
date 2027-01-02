import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeDir } from "../../../tests/helpers/remove-dir.ts";
import { startToken } from "../../lib/process-identity.ts";
import type { ResourceProcessSample } from "./contract.ts";
import {
  type CollectJobTreesInput,
  collectJobTrees,
  type HeldSlot,
  type JobSession,
  readHeldSlots,
  readProcessSessionIds,
} from "./job-trees.ts";

const NOW = Date.parse("2030-01-02T12:00:00.000Z");
const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) removeDir(root);
});

const session = (id: string, over: Partial<JobSession> = {}): JobSession => ({
  instance_id: id,
  lead_id: id,
  platform: "claude-code",
  ...over,
});

/** `anchor` is the pid of the agent process this row descends from. */
function row(
  pid: number,
  ppid: number,
  name: string,
  cpu: number,
  over: Partial<ResourceProcessSample> & { agent?: string; anchor?: number } = {},
): ResourceProcessSample {
  const { agent, anchor, ...rest } = over;
  return {
    pid,
    ppid,
    start_id: `${pid}:1`,
    state: "R",
    name,
    command: name,
    cpu_percent: cpu,
    rss_bytes: 1,
    age_seconds: 60,
    owner_kind: agent ? "agent" : "unattributed",
    owner_id: agent ?? null,
    owner_root_pid: anchor ?? null,
    ...rest,
  };
}

function collect(over: Partial<CollectJobTreesInput>) {
  return collectJobTrees({
    processes: [],
    slots: [],
    sessions: [session("one")],
    sessionIdsOf: () => [],
    now_ms: NOW,
    ...over,
  });
}

const mine = { agent: "one", anchor: 10 };

test("one command is one job, however many processes it starts", () => {
  const compilers = Array.from({ length: 16 }, (_, i) => row(100 + i, 12, "cc1", 90, mine));
  const trees = collect({
    processes: [
      row(10, 1, "claude", 30, mine),
      row(11, 10, "bash", 0, mine),
      row(12, 11, "make", 1, mine),
      ...compilers,
    ],
  });
  expect(trees).toHaveLength(1);
  expect(trees[0]).toMatchObject({ owner_id: "one", name: "cc1", cpu_percent: 1441, id: "11:1" });
});

test("two commands are two jobs, and the agent's own process is none", () => {
  const trees = collect({
    processes: [
      row(10, 1, "claude", 80, mine),
      row(11, 10, "bash", 0, mine),
      row(12, 11, "blender", 700, mine),
      row(21, 10, "bash", 0, mine),
      row(22, 21, "python3.12", 400, { ...mine, command: "python3 /work/fit_labels.py --fast" }),
    ],
  });
  expect(trees.map((tree) => tree.name)).toEqual(["blender", "python3.12 fit_labels.py"]);
});

test("a held slot owns its tree even after the client is gone", () => {
  const slots: HeldSlot[] = [
    { resource: "render", pid: 30, instance_id: "one", acquired_at_ms: NOW - 50_000 },
  ];
  const trees = collect({
    slots,
    processes: [row(30, 1, "bun", 1), row(31, 30, "sh", 0), row(32, 31, "blender", 900)],
  });
  expect(trees).toHaveLength(1);
  expect(trees[0]).toMatchObject({
    source: "admission",
    resource: "render",
    owner_id: "one",
    name: "blender",
    cpu_percent: 901,
  });
});

test("a slot inside an agent's command is counted once", () => {
  const trees = collect({
    slots: [{ resource: "media", pid: 12, instance_id: "one", acquired_at_ms: NOW - 50_000 }],
    processes: [
      row(10, 1, "claude", 1, mine),
      row(11, 10, "bash", 0, mine),
      row(12, 11, "bun", 2, mine),
      row(13, 12, "ffmpeg", 800, mine),
    ],
  });
  expect(trees.filter((tree) => (tree.cpu_percent ?? 0) > 100)).toHaveLength(1);
});

test("a slot whose pid now belongs to a younger process is ignored", () => {
  const trees = collect({
    slots: [{ resource: "media", pid: 30, instance_id: "one", acquired_at_ms: NOW - 3_600_000 }],
    processes: [row(30, 1, "ffmpeg", 800, { age_seconds: 10 })],
  });
  expect(trees).toEqual([]);
});

test("a job whose holder died is found through its command, however late that started", () => {
  const trees = collect({
    slots: [
      {
        resource: "media",
        pid: 30,
        instance_id: "one",
        acquired_at_ms: NOW - 3_600_000,
        command: true,
      },
    ],
    processes: [
      row(30, 1, "bash", 0, { age_seconds: 600 }),
      row(31, 30, "ffmpeg", 800, { age_seconds: 590 }),
    ],
  });
  expect(trees).toHaveLength(1);
  expect(trees[0]).toMatchObject({ name: "ffmpeg", owner_id: "one", cpu_percent: 800 });
});

test("without a process table the slots alone name the jobs", () => {
  const trees = collect({
    processes: null,
    slots: [
      { resource: "render", pid: 30, instance_id: "one", acquired_at_ms: NOW - 50_000 },
      { resource: "render", pid: 31, instance_id: "someone-elsewhere", acquired_at_ms: NOW },
      { resource: "build", pid: 32, instance_id: null, acquired_at_ms: NOW },
    ],
  });
  expect(trees).toHaveLength(1);
  expect(trees[0]).toMatchObject({ name: "render job", owner_id: "one", cpu_percent: null });
});

test("a subagent's slot counts for the session that runs it", () => {
  const trees = collect({
    sessions: [session("one"), session("helper", { lead_id: "one" })],
    processes: null,
    slots: [{ resource: "render", pid: 30, instance_id: "helper", acquired_at_ms: NOW }],
  });
  expect(trees[0]!.owner_id).toBe("one");
});

test("sessions that share one server process are told apart by environment only", () => {
  const shared = { agent: "last-writer", anchor: 50 };
  const processes = [
    row(50, 1, "codex", 5, shared),
    row(51, 50, "bash", 0, shared),
    row(52, 51, "ffmpeg", 700, shared),
  ];
  const sessions = [
    session("first", { platform: "codex", native_session_id: "thread-1" }),
    session("last-writer", { platform: "codex" }),
  ];
  expect(collect({ processes, sessions })).toEqual([]);
  const proven = collect({
    processes,
    sessions,
    sessionIdsOf: (pid) => (pid === 52 ? ["thread-1"] : []),
  });
  expect(proven).toHaveLength(1);
  expect(proven[0]).toMatchObject({ owner_id: "first", name: "ffmpeg" });
});

test("a job left running without its shell is found by its environment", () => {
  const trees = collect({
    processes: [
      row(60, 1, "bash", 0),
      row(61, 60, "blender", 600),
      row(70, 1, "blender", 600),
      row(80, 1, "postgres", 20),
    ],
    sessionIdsOf: (pid) => (pid === 60 || pid === 61 ? ["one"] : []),
  });
  expect(trees).toHaveLength(1);
  expect(trees[0]).toMatchObject({ id: "60:1", owner_id: "one", detached: true });
});

test("an environment that names two sessions proves neither", () => {
  const trees = collect({
    sessions: [session("one"), session("two")],
    processes: [row(61, 1, "blender", 600)],
    sessionIdsOf: () => ["one", "two"],
  });
  expect(trees).toEqual([]);
});

test("quiet processes are never looked into", () => {
  const read: number[] = [];
  collect({
    processes: Array.from({ length: 50 }, (_, i) => row(200 + i, 1, "node", 5)),
    sessionIdsOf: (pid) => {
      read.push(pid);
      return [];
    },
  });
  expect(read).toEqual([]);
});

test("held slots are read without touching the queue", () => {
  const base = mkdtempSync(join(tmpdir(), "harn-slots-"));
  roots.push(base);
  mkdirSync(join(base, "render", "held"), { recursive: true });
  mkdirSync(join(base, "render", "tickets"), { recursive: true });
  const write = (dir: string, name: string, value: unknown) =>
    writeFileSync(
      join(base, "render", dir, name),
      typeof value === "string" ? value : JSON.stringify(value),
    );
  const acquired = "2030-01-02T11:00:00.000Z";
  write("held", "1.json", {
    pid: process.pid,
    label: "x",
    created_at: acquired,
    acquired_at: acquired,
    instance_id: "one",
  });
  write("held", "2.json", { pid: 2 ** 30, label: "dead", created_at: acquired });
  write("held", "3.json", "{ torn");
  write("tickets", "4.json", { pid: process.pid, label: "waiting", created_at: acquired });
  expect(readHeldSlots(base)).toEqual([
    {
      resource: "render",
      pid: process.pid,
      instance_id: "one",
      acquired_at_ms: Date.parse(acquired),
    },
  ]);
  expect(readdirSync(join(base, "render", "held"))).toHaveLength(3);
  expect(readHeldSlots(join(base, "missing"))).toEqual([]);
});

test("a held job counts for its owner while its command lives, even without its holder", () => {
  const base = mkdtempSync(join(tmpdir(), "harn-slots-"));
  roots.push(base);
  const held = join(base, "render", "held");
  mkdirSync(held, { recursive: true });
  const acquired = "2030-01-02T11:00:00.000Z";
  const dead = 2 ** 30;
  const start = startToken(process.pid);
  expect(start).toBeString();
  const read = (child: unknown, holder: object = { pid: dead }) => {
    writeFileSync(
      join(held, "1.json"),
      JSON.stringify({ ...holder, acquired_at: acquired, instance_id: "one", child }),
    );
    return readHeldSlots(base);
  };
  const command = {
    resource: "render",
    pid: process.pid,
    instance_id: "one",
    acquired_at_ms: Date.parse(acquired),
    command: true as const,
  };
  expect(read({ pid: process.pid, start })).toEqual([command]);
  // The holder's pid went to another process.
  expect(read({ pid: process.pid, start }, { pid: process.pid, start: "another" })).toEqual([
    command,
  ]);
  // Gone, taken over by another process, or not provable: nobody is named.
  expect(read({ pid: dead, start })).toEqual([]);
  expect(read({ pid: process.pid, start: "another" })).toEqual([]);
  expect(read({ pid: process.pid })).toEqual([]);
  expect(read(undefined)).toEqual([]);
});

test("only session variables are taken from an environment", () => {
  const proc = mkdtempSync(join(tmpdir(), "harn-environ-"));
  roots.push(proc);
  mkdirSync(join(proc, "7"));
  writeFileSync(
    join(proc, "7", "environ"),
    ["SECRET=hunter2", "CLAUDE_CODE_SESSION_ID=one", "CODEX_THREAD_ID=", ""].join("\0"),
  );
  expect(readProcessSessionIds(7, proc)).toEqual(["one"]);
  expect(readProcessSessionIds(8, proc)).toEqual([]);
});

test("an id that two sessions share names nobody, in either order", () => {
  const shared = ["a", "b"].map((id) =>
    session(id, { platform: "codex", native_session_id: "shared" }),
  );
  const own = session("c", { platform: "codex", native_session_id: "thread-c" });
  // `b`'s own id is also the native id of `d`.
  const crossed = session("d", { platform: "codex", native_session_id: "b" });
  const slot: HeldSlot = { resource: "build", pid: 999, instance_id: "b", acquired_at_ms: NOW };
  for (const sessions of [
    [...shared, own, crossed],
    [crossed, own, ...[...shared].reverse()],
  ]) {
    const found = (ids: string[]) =>
      collect({
        processes: [row(60, 1, "ffmpeg", 800)],
        sessions,
        sessionIdsOf: () => ids,
      }).map((tree) => tree.owner_id);
    expect(found(["shared"])).toEqual([]);
    expect(found(["shared", "thread-c"])).toEqual([]);
    expect(found(["thread-c"])).toEqual(["c"]);
    expect(collect({ processes: null, slots: [slot], sessions })).toEqual([]);
  }
  // A subagent that carries its lead's id is no conflict.
  expect(
    collect({
      processes: [row(60, 1, "ffmpeg", 800)],
      sessions: [
        session("lead", { native_session_id: "s" }),
        session("child", { native_session_id: "s", lead_id: "lead" }),
      ],
      sessionIdsOf: () => ["s"],
    })[0]?.owner_id,
  ).toBe("lead");
});
