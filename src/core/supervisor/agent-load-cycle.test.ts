import { afterEach, beforeEach, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeDir } from "../../../tests/helpers/remove-dir.ts";
import { agentLoadPath, loadReceiptsDir, takeLoadNotice } from "../hooks/load-notice.ts";
import { type AgentLoadRow, createAgentLoadCycle, readAgentLoad } from "./agent-load-cycle.ts";

const START = Date.parse("2030-01-02T12:00:00.000Z");
let root: string;
let slots: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "harn-agent-load-"));
  slots = join(root, "slots");
});
afterEach(() => removeDir(root));

const LEAD: AgentLoadRow = {
  instance_id: "lead",
  session_id: "lead",
  kind: "session",
  name: "Builder",
  platform: "codex",
};
const CHILD: AgentLoadRow = {
  instance_id: "child",
  session_id: "lead",
  parent_instance_id: "lead",
  kind: "subagent",
  name: "Builder-1",
  platform: "codex",
};
const OTHER: AgentLoadRow = { ...LEAD, instance_id: "other", session_id: "other", name: "Reader" };

/** The live test process stands in for a job, so the holder check sees it alive. */
function holdSlot(name: string, owner: string): void {
  const held = join(slots, "build", "held");
  mkdirSync(held, { recursive: true });
  writeFileSync(
    join(held, `${name}.json`),
    JSON.stringify({
      pid: process.pid,
      label: name,
      instance_id: owner,
      acquired_at: new Date(START).toISOString(),
    }),
  );
}

function drive(seconds: number, from = 0): ReturnType<typeof createAgentLoadCycle> {
  const cycle = createAgentLoadCycle(root, { slotsDir: slots, sessionIdsOf: () => [] });
  for (let at = from; at <= from + seconds; at += 2) {
    cycle({
      rows: [LEAD, CHILD, OTHER],
      processes: null,
      load: { runnable_per_processor: 2.5, processors: 16, source: "test" },
      nowMs: START + at * 1_000,
    });
  }
  return cycle;
}

test("work held by a session and by its subagent counts for the session, and is told once", () => {
  holdSlot("one", "lead");
  holdSlot("two", "child");
  drive(60);
  const record = readAgentLoad(root);
  expect(record?.sessions.map((session) => session.instance_id)).toEqual(["lead"]);
  expect(record?.sessions[0]?.heavy_jobs).toHaveLength(2);

  const nowMs = START + 61_000;
  const ask = (instanceId: string, sessionId: string) =>
    takeLoadNotice({ coordRoot: root, instanceId, sessionId, nowMs });
  expect(ask("other", "other")).toBe("");
  const text = ask("lead", "lead");
  expect(text).toContain("You have 2 heavy jobs running");
  expect(text).not.toContain("lead");
  expect(ask("lead", "lead")).toBe("");
  expect(ask("child", "lead")).toBe("");

  // The receipt closes the notice, also for an observer that just restarted.
  drive(60, 62);
  expect(readAgentLoad(root)?.sessions[0]?.notice).toBeNull();
});

test("one held slot, waiting tickets and light work publish no notice", () => {
  holdSlot("one", "lead");
  const waiting = join(slots, "build", "tickets");
  mkdirSync(waiting, { recursive: true });
  writeFileSync(
    join(waiting, "two.json"),
    JSON.stringify({ pid: process.pid, instance_id: "lead", acquired_at: new Date(START) }),
  );
  drive(300);
  expect(readAgentLoad(root)?.sessions[0]?.notice ?? null).toBeNull();
});

test("no reading publishes silence and old receipts are removed", () => {
  holdSlot("one", "lead");
  holdSlot("two", "lead");
  mkdirSync(loadReceiptsDir(root), { recursive: true });
  writeFileSync(join(loadReceiptsDir(root), "old"), new Date(START - 3_600_000).toISOString());
  const cycle = createAgentLoadCycle(root, { slotsDir: slots, sessionIdsOf: () => [] });
  for (let at = 0; at < 120; at += 2)
    cycle({ rows: [LEAD], processes: null, load: null, nowMs: START + at * 1_000 });
  expect(existsSync(agentLoadPath(root))).toBe(true);
  expect(readAgentLoad(root)?.sessions.every((session) => session.notice === null)).toBe(true);
  expect(readdirSync(loadReceiptsDir(root))).toEqual([]);
});

test("a subagent whose session id two sessions share counts for neither", () => {
  holdSlot("one", "child");
  holdSlot("two", "child");
  const twins = [
    { ...LEAD, session_id: "shared" },
    { ...OTHER, session_id: "shared" },
  ];
  const { parent_instance_id: _, ...orphan } = { ...CHILD, session_id: "shared" };
  for (const rows of [
    [...twins, orphan],
    [orphan, ...twins.reverse()],
  ]) {
    const cycle = createAgentLoadCycle(root, { slotsDir: slots, sessionIdsOf: () => [] });
    for (let at = 0; at <= 60; at += 2)
      cycle({
        rows,
        processes: null,
        load: { runnable_per_processor: 3, processors: 16, source: "test" },
        nowMs: START + at * 1_000,
      });
    expect(readAgentLoad(root)?.sessions).toEqual([]);
  }
});

test("a damaged file from before a restart is read around, not stuck on", () => {
  holdSlot("one", "lead");
  holdSlot("two", "lead");
  drive(4);
  const record = JSON.parse(readFileSync(agentLoadPath(root), "utf8"));
  writeFileSync(
    agentLoadPath(root),
    JSON.stringify({ ...record, sessions: [null, { instance_id: "lead", episode: 1 }] }),
  );
  drive(60, 6);
  expect(readAgentLoad(root)?.sessions[0]?.notice?.kind).toBe("notice");
});

test("a cycle that loses the process table is a missed sample", () => {
  holdSlot("one", "lead");
  holdSlot("two", "lead");
  const cycle = createAgentLoadCycle(root, { slotsDir: slots, sessionIdsOf: () => [] });
  for (let at = 0; at <= 120; at += 2) {
    const record = cycle({
      rows: [LEAD],
      processes: at % 18 === 16 ? null : [],
      load: { runnable_per_processor: 3, processors: 16, source: "test" },
      nowMs: START + at * 1_000,
    });
    expect(record.sessions[0]?.notice ?? null).toBeNull();
  }
});
