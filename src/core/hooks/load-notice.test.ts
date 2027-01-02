import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { removeDir } from "../../../tests/helpers/remove-dir.ts";
import { AGENT_LOAD_SCHEMA_VERSION, type AgentLoadRecord } from "../resources/agent-load.ts";
import { agentLoadPath, loadReceiptsDir, takeLoadNotice } from "./load-notice.ts";

const NOW = Date.parse("2030-01-02T12:00:00.000Z");
let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "harn-load-notice-"));
});
afterEach(() => removeDir(root));

function publish(over: Partial<AgentLoadRecord> = {}, issuedAgoMs = 5_000): void {
  const record: AgentLoadRecord = {
    schema_version: AGENT_LOAD_SCHEMA_VERSION,
    published_at: new Date(NOW - 1_000).toISOString(),
    processors: null,
    sessions: [
      {
        instance_id: "lead",
        name: "Lead",
        heavy_jobs: [],
        episode: null,
        notice: {
          id: "abc-1-n",
          kind: "notice",
          issued_at: new Date(NOW - issuedAgoMs).toISOString(),
          text: "You have 2 heavy jobs",
          subagent_text: "Your session has 2 heavy jobs",
        },
      },
      { instance_id: "busy", name: null, heavy_jobs: [], episode: null, notice: null },
    ],
    seen_receipts: [],
    ...over,
  };
  mkdirSync(dirname(agentLoadPath(root)), { recursive: true });
  writeFileSync(agentLoadPath(root), JSON.stringify(record));
}

const take = (instanceId: string, sessionId = instanceId) =>
  takeLoadNotice({ coordRoot: root, instanceId, sessionId, nowMs: NOW });

test("the session is told once, and nobody else is", () => {
  publish();
  expect(take("other")).toBe("");
  expect(take("busy")).toBe("");
  expect(take("lead")).toBe("You have 2 heavy jobs");
  expect(take("lead")).toBe("");
  expect(readdirSync(loadReceiptsDir(root))).toEqual(["abc-1-n"]);
});

test("a subagent hears it only when its lead has not, and then the lead does not", () => {
  publish();
  expect(take("helper", "lead")).toBe("");
  publish({}, 40_000);
  expect(take("helper", "lead")).toBe("Your session has 2 heavy jobs");
  expect(take("lead")).toBe("");
  expect(take("helper-2", "lead")).toBe("");
});

test("no observer, an old file and a broken file are all silent", () => {
  expect(take("lead")).toBe("");
  publish({ published_at: new Date(NOW - 60_000).toISOString() });
  expect(take("lead")).toBe("");
  publish({ published_at: "not a time" });
  expect(take("lead")).toBe("");
  for (const text of ["", "{", "null", "[]", `{"schema_version":${AGENT_LOAD_SCHEMA_VERSION}}`]) {
    writeFileSync(agentLoadPath(root), text);
    expect(take("lead")).toBe("");
  }
});

test("a damaged session entry is silent, and does not silence the others", () => {
  publish();
  const good = JSON.parse(readFileSync(agentLoadPath(root), "utf8")).sessions;
  const lead = good[0];
  const damaged: unknown[] = [
    null,
    "lead",
    [],
    { instance_id: "lead" },
    { ...lead, notice: "abc-1-n" },
    { ...lead, notice: { ...lead.notice, text: 7 } },
    { ...lead, notice: { ...lead.notice, text: undefined } },
    { ...lead, notice: { ...lead.notice, id: null } },
    { ...lead, notice: { ...lead.notice, issued_at: "soon" } },
    { ...lead, heavy_jobs: [null] },
  ];
  for (const entry of damaged) {
    publish({ sessions: [entry] as never });
    expect(take("lead")).toBe("");
    expect(take("helper", "lead")).toBe("");
  }
  publish({ sessions: [null, { ...lead, instance_id: "other", notice: 3 }, lead] as never });
  expect(take("lead")).toBe("You have 2 heavy jobs");
});
