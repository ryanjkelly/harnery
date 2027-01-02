import { expect, test } from "bun:test";
import {
  AGENT_LOAD_POLICY,
  type AgentLoadRecord,
  advanceAgentLoad,
  type JobCredits,
  type LoadNotice,
  type LoadReceipt,
} from "./agent-load.ts";
import type { JobTree } from "./job-trees.ts";

const START = Date.parse("2030-01-02T12:00:00.000Z");
const STEP_MS = 2_000;
const MINUTE = 60;

interface Job {
  owner: string;
  name: string;
  /** Seconds from the start of the run. */
  from: number;
  to?: number;
  /** Processor use, 100 per processor. Null as on a platform without attribution. */
  cpu: number | null | ((second: number) => number);
  detached?: boolean;
}

interface Shown {
  at: number;
  session: string;
  kind: LoadNotice["kind"];
  text: string;
}

/**
 * Run the observer over a made-up evening. Every session calls a tool every
 * `toolEvery` seconds, which is when a hook can show it a notice.
 */
function run(input: {
  seconds: number;
  jobs: Job[];
  load: (second: number) => number | null;
  processors?: number;
  sessions?: string[];
  toolEvery?: number;
  restartAt?: number;
  timeZone?: string;
  /** Seconds during which the observer does not run at all. */
  gap?: [from: number, to: number];
}): { shown: Shown[]; last: AgentLoadRecord } {
  const sessions = input.sessions ?? [...new Set(input.jobs.map((job) => job.owner))];
  let prior: AgentLoadRecord | null = null;
  let credits: JobCredits = new Map();
  let continuous = false;
  const receipts: LoadReceipt[] = [];
  const shown: Shown[] = [];
  for (let second = 0; second <= input.seconds; second += STEP_MS / 1_000) {
    if (input.gap && second > input.gap[0] && second < input.gap[1]) continue;
    if (second === input.restartAt) {
      credits = new Map();
      continuous = false;
    }
    const now = START + second * 1_000;
    const level = input.load(second);
    const trees = input.jobs
      .filter((job) => second >= job.from && second < (job.to ?? Number.POSITIVE_INFINITY))
      .map(
        (job): JobTree => ({
          id: `${job.owner}:${job.name}:${job.from}`,
          source: job.cpu === null ? "admission" : "process",
          owner_id: job.owner,
          name: job.name,
          cpu_percent: typeof job.cpu === "function" ? job.cpu(second) : job.cpu,
          started_at_ms: START + job.from * 1_000,
          detached: job.detached ?? false,
        }),
      );
    const result = advanceAgentLoad({
      prior,
      credits,
      continuous,
      load:
        level === null
          ? null
          : { runnable_per_processor: level, processors: input.processors ?? 16, source: "test" },
      trees,
      sessions: new Map(sessions.map((id) => [id, `Name-${id}`])),
      receipts,
      queue_command: "harn admission run",
      time_zone: input.timeZone ?? "UTC",
      now_ms: now,
    });
    prior = result.record;
    credits = result.credits;
    continuous = true;
    if (second % (input.toolEvery ?? 10) !== 0) continue;
    for (const session of result.record.sessions) {
      const notice = session.notice;
      if (!notice || receipts.some((receipt) => receipt.notice_id === notice.id)) continue;
      receipts.push({ notice_id: notice.id, delivered_at: new Date(now).toISOString() });
      shown.push({
        at: second,
        session: session.instance_id,
        kind: notice.kind,
        text: notice.text,
      });
    }
  }
  return { shown, last: prior! };
}

test("replay: an agent that keeps adding renders hears it once per addition, and no early all-clear", () => {
  // One render series runs all evening. The agent adds a four-way text read,
  // two more series, and another, while the load dips and returns.
  const jobs: Job[] = [
    { owner: "adder", name: "blender", from: 0, to: 70 * MINUTE, cpu: 500 },
    { owner: "adder", name: "tesseract", from: 8 * MINUTE, to: 15 * MINUTE, cpu: 380 },
    { owner: "adder", name: "blender", from: 12 * MINUTE, to: 50 * MINUTE, cpu: 480 },
    { owner: "adder", name: "blender", from: 17 * MINUTE, to: 62 * MINUTE, cpu: 450 },
    { owner: "adder", name: "blender", from: 17 * MINUTE + 4, to: 62 * MINUTE, cpu: 450 },
  ];
  const dips = (second: number) => second > 16 * MINUTE && second < 17 * MINUTE;
  const { shown } = run({
    seconds: 90 * MINUTE,
    jobs,
    sessions: ["adder", "reader"],
    load: (second) => (second < 8 * MINUTE || second >= 62 * MINUTE ? 0.7 : dips(second) ? 1 : 2.5),
  });
  expect(shown.map(({ kind, session }) => `${session} ${kind}`)).toEqual([
    "adder notice",
    "adder notice",
    "adder all-clear",
  ]);
  const [first, second, clear] = shown as [Shown, Shown, Shown];
  // Within a minute of the first addition, with the jobs named.
  expect(first.at - 8 * MINUTE).toBeLessThanOrEqual(60);
  expect(first.text).toContain("You have 2 heavy jobs running: blender, tesseract");
  // The later additions are one message, not two, and not straight after the first.
  expect(second.at - first.at).toBeGreaterThanOrEqual(AGENT_LOAD_POLICY.repeat_after_ms / 1_000);
  expect(second.text).toContain("4 heavy jobs running: blender x4");
  // Only after its own last job ended, although the load fell earlier.
  expect(clear.at).toBeGreaterThanOrEqual(70 * MINUTE);
});

test("one heavy job never produces a notice, at any level or machine size", () => {
  for (const processors of [1, 2, 4, 8, 16, 64]) {
    for (const level of [0.5, 1, 1.5, 2, 4, 12]) {
      for (const cpu of [processors * 100, null]) {
        const { shown } = run({
          seconds: 20 * MINUTE,
          jobs: [{ owner: "one", name: "blender", from: 0, to: 15 * MINUTE, cpu }],
          load: () => level,
          processors,
        });
        expect(shown).toEqual([]);
      }
    }
  }
});

test("light tool calls never count, however many run on a crowded machine", () => {
  const jobs: Job[] = [];
  // A six-second all-processor search, a two-second one beside it, a slow
  // single-threaded script, every twenty seconds for ten minutes.
  for (let second = 0; second < 10 * MINUTE; second += 20) {
    jobs.push({ owner: "light", name: "git", from: second, to: second + 6, cpu: 900 });
    jobs.push({ owner: "light", name: "rg", from: second, to: second + 2, cpu: 1_200 });
    jobs.push({ owner: "light", name: "node", from: second, to: second + 18, cpu: 100 });
  }
  const { shown, last } = run({ seconds: 12 * MINUTE, jobs, load: () => 3 });
  expect(shown).toEqual([]);
  expect(last.sessions).toEqual([]);
});

test("two capped renders that share the machine are never a reason for a notice", () => {
  // Ready tasks stay a little under two per processor and touch it for seconds.
  const { shown, last } = run({
    seconds: 30 * MINUTE,
    jobs: [
      { owner: "one", name: "blender", from: 0, cpu: 750 },
      { owner: "one", name: "blender", from: 4, cpu: 750 },
    ],
    load: (second) => (second % 60 < 10 ? 2.1 : 1.8),
  });
  expect(last.sessions[0]?.heavy_jobs).toHaveLength(2);
  expect(shown).toEqual([]);
});

test("only the session that causes the load is told", () => {
  const { shown } = run({
    seconds: 30 * MINUTE,
    jobs: [
      { owner: "causer", name: "ffmpeg", from: 0, cpu: 700 },
      { owner: "causer", name: "blender", from: 60, cpu: 700 },
      { owner: "single", name: "tsc", from: 0, cpu: 150 },
      // Two small jobs that together use an eighth of the machine.
      { owner: "small", name: "python3", from: 0, cpu: 140 },
      { owner: "small", name: "node", from: 0, cpu: 140 },
    ],
    sessions: ["causer", "single", "small", "reader"],
    load: () => 2.4,
  });
  expect(shown.map((row) => row.session)).toEqual(["causer"]);
});

test("a fully used machine that is not oversubscribed stays silent", () => {
  const { shown } = run({
    seconds: 30 * MINUTE,
    jobs: [
      { owner: "one", name: "ffmpeg", from: 0, cpu: 800 },
      { owner: "one", name: "blender", from: 0, cpu: 800 },
    ],
    load: () => 1.3,
  });
  expect(shown).toEqual([]);
});

test("a short spike of load is not an episode", () => {
  const { shown } = run({
    seconds: 20 * MINUTE,
    jobs: [
      { owner: "one", name: "ffmpeg", from: 0, cpu: 800 },
      { owner: "one", name: "blender", from: 0, cpu: 800 },
    ],
    load: (second) => (second % 120 < 14 ? 3 : 1),
  });
  expect(shown).toEqual([]);
});

test("steady work after a notice is not mentioned again, nor is replacing a finished job", () => {
  const { shown } = run({
    seconds: 3 * 60 * MINUTE,
    jobs: [
      { owner: "one", name: "blender", from: 0, cpu: 700 },
      { owner: "one", name: "ffmpeg", from: 0, to: 40 * MINUTE, cpu: 700 },
      { owner: "one", name: "ffmpeg", from: 41 * MINUTE, cpu: 700 },
    ],
    load: () => 2,
  });
  expect(shown.map((row) => row.kind)).toEqual(["notice"]);
});

test("a loop that pauses between encodes stays one running job", () => {
  const counts = new Set<number>();
  for (let seconds = 5 * MINUTE; seconds < 7 * MINUTE; seconds += 10) {
    const { last } = run({
      seconds,
      jobs: [
        // Forty seconds of encoding, then twelve of single-threaded setup.
        { owner: "one", name: "ffmpeg", from: 0, cpu: (at) => (at % 52 < 40 ? 700 : 60) },
      ],
      load: () => 1,
    });
    counts.add(last.sessions[0]?.heavy_jobs.length ?? 0);
  }
  expect([...counts]).toEqual([1]);
});

test("no measurement means silence, and a notice nobody saw is withdrawn", () => {
  const jobs: Job[] = [
    { owner: "one", name: "blender", from: 0, to: 5 * MINUTE, cpu: 700 },
    { owner: "one", name: "ffmpeg", from: 0, to: 5 * MINUTE, cpu: 700 },
  ];
  expect(run({ seconds: 10 * MINUTE, jobs, load: () => null }).shown).toEqual([]);
  // The agent calls no tool until its jobs are done, so it hears nothing at all.
  const late = run({ seconds: 30 * MINUTE, jobs, load: () => 2, toolEvery: 20 * MINUTE });
  expect(late.shown).toEqual([]);
});

test("slots alone are enough where processes cannot be attributed", () => {
  const { shown } = run({
    seconds: 5 * MINUTE,
    jobs: [
      { owner: "one", name: "render job", from: 0, cpu: null },
      { owner: "one", name: "media job", from: 0, cpu: null },
      { owner: "two", name: "media job", from: 0, cpu: null },
    ],
    load: () => 2.2,
    processors: 8,
  });
  expect(shown).toHaveLength(1);
  expect(shown[0]!.text).toContain("You have 2 heavy jobs running: media job, render job");
});

test("a service that wakes up long after it started is not a job", () => {
  const waking = (detached: boolean) =>
    run({
      seconds: 20 * MINUTE,
      jobs: [
        { owner: "one", name: "blender", from: 0, cpu: 700 },
        { owner: "one", name: "server", from: -3_600, cpu: 700, detached },
      ],
      load: () => 2,
    }).shown.length;
  expect(waking(true)).toBe(0);
  expect(waking(false)).toBe(1);
});

test("a job left running without its shell counts when it was busy from the start", () => {
  const { shown } = run({
    seconds: 20 * MINUTE,
    jobs: [
      { owner: "one", name: "blender", from: 0, cpu: 700 },
      { owner: "one", name: "encoder", from: 60, cpu: 700, detached: true },
    ],
    load: () => 2,
  });
  expect(shown).toHaveLength(1);
});

test("an observer restart repeats nothing and clears nothing early", () => {
  const { shown } = run({
    seconds: 40 * MINUTE,
    jobs: [
      { owner: "one", name: "blender", from: 0, to: 35 * MINUTE, cpu: 700 },
      { owner: "one", name: "ffmpeg", from: 0, to: 35 * MINUTE, cpu: 700 },
    ],
    load: (second) => (second < 35 * MINUTE ? 2 : 0.4),
    restartAt: 10 * MINUTE,
  });
  expect(shown.map((row) => row.kind)).toEqual(["notice", "all-clear"]);
  expect(shown[1]!.at).toBeGreaterThanOrEqual(38 * MINUTE);
});

test("the notice names agents' work and never a session id or a stop order", () => {
  const { shown } = run({
    seconds: 5 * MINUTE,
    jobs: [
      { owner: "5f0c2d6e-0000-4000-8000-000000000000", name: "blender", from: 0, cpu: 500 },
      { owner: "5f0c2d6e-0000-4000-8000-000000000000", name: "blender", from: 0, cpu: 500 },
      { owner: "5f0c2d6e-0000-4000-8000-000000000000", name: "ffmpeg", from: 0, cpu: 500 },
    ],
    load: () => 2.1,
  });
  const text = shown[0]!.text;
  expect(text).not.toContain("5f0c2d6e");
  expect(text).toMatch(
    /^Processor load: You have 3 heavy jobs running: blender x2, ffmpeg \(the first since \d{1,2}:\d\d\s[AP]M\)\./,
  );
  expect(text).toContain("about 2.1 tasks ready to run for each processor");
  expect(text).toContain("another render, video encode, build or test run");
  expect(text).toContain("`harn admission run`");
  expect(text).toContain("Nothing needs to be stopped");
});

const pair = (to?: number, cpu: number | null = 700): Job[] => [
  { owner: "one", name: "blender", from: 0, to, cpu },
  { owner: "one", name: "ffmpeg", from: 0, to, cpu },
];

test("one high view followed by lower ones or by none never opens an episode", () => {
  const opening = AGENT_LOAD_POLICY.oversubscribed_per_processor;
  for (const after of [1.25, opening - 0.01, null]) {
    const { shown, last } = run({
      seconds: 5 * MINUTE,
      jobs: pair(),
      // The jobs have long counted as heavy when the high view comes.
      load: (second) => (second < 60 ? 1 : second === 60 ? 3 : after),
    });
    expect(shown).toEqual([]);
    expect(last.sessions[0]?.heavy_jobs).toHaveLength(2);
  }
  // A single missing view in the middle starts the count again.
  const broken = run({
    seconds: 5 * MINUTE,
    jobs: pair(),
    load: (second) => (second % 18 === 0 ? null : 3),
  });
  expect(broken.shown).toEqual([]);
});

test("the lower bar keeps an open episode, but no notice is written below the upper one", () => {
  const { shown } = run({
    seconds: 5 * MINUTE,
    // The second job starts while an episode that others opened is fading.
    jobs: [pair()[0]!, { ...pair()[1]!, from: 90 }],
    load: (second) => (second < 90 ? 3 : 1.5),
  });
  expect(shown).toEqual([]);
});

test("a gap in observation is not calm, and running work is not finished work", () => {
  for (const cpu of [800, null]) {
    const { shown } = run({
      seconds: 20 * MINUTE,
      jobs: [
        ...pair(3 * MINUTE, cpu),
        // Started while nobody observed.
        ...pair(undefined, cpu).map((job) => ({ ...job, from: 5 * MINUTE })),
      ],
      load: (second) => (second < 3 * MINUTE ? 2.4 : 1),
      gap: [3 * MINUTE + 20, 6 * MINUTE + 30],
    });
    expect(shown.map((row) => row.kind)).toEqual(["notice"]);
  }
});

test("the all-clear after a gap waits for three observed minutes of calm", () => {
  const { shown } = run({
    seconds: 20 * MINUTE,
    jobs: pair(3 * MINUTE),
    load: (second) => (second < 3 * MINUTE ? 2.4 : 0.5),
    gap: [3 * MINUTE + 20, 6 * MINUTE + 30],
  });
  expect(shown.map((row) => row.kind)).toEqual(["notice", "all-clear"]);
  expect(shown[1]!.at).toBeGreaterThanOrEqual(9 * MINUTE + 30);
});

test("clock times use the project's time zone", () => {
  const text = (timeZone: string) =>
    run({ seconds: 3 * MINUTE, jobs: pair(), load: () => 3, timeZone }).shown[0]!.text;
  expect(text("America/Chicago")).toMatch(/the first since 6:00\sAM/);
  expect(text("Asia/Tokyo")).toMatch(/the first since 9:00\sPM/);
});
