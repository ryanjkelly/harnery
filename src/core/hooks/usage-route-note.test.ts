import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { routeSnapshotPath } from "../../lib/usage-route.ts";
import { isSubagentTool } from "./subagent-tool.ts";
import { buildRouteNote, sessionRouteNote } from "./usage-route-note.ts";

const NOW = Date.parse("2026-12-04T11:00:00Z");
const LATER = "2026-12-05T07:00:00Z";

let home: string;
let refreshed: string[];

function writeSettings(): void {
  mkdirSync(join(home, ".t3", "userdata"), { recursive: true });
  writeFileSync(
    join(home, ".t3", "userdata", "settings.json"),
    JSON.stringify({
      providerInstances: {
        claudeAgent: {
          driver: "claudeAgent",
          displayName: "Claude (Personal)",
          config: { homePath: "~/.claude_personal" },
        },
        claudeAgent_work: {
          driver: "claudeAgent",
          displayName: "Claude (Work)",
          config: { homePath: "~/.claude_work" },
        },
      },
    }),
  );
}

function writeSnapshot(
  at: string,
  personalWeekly: number,
  extra: Record<string, unknown> = {},
): void {
  const path = routeSnapshotPath(home);
  mkdirSync(join(path, ".."), { recursive: true });
  const account = (id: string, dir: string, used: number) => ({
    tool: "claude-code",
    id,
    email: null,
    plan: null,
    loggedIn: true,
    stores: [join(home, dir)],
    quota: [{ window: "weekly", usedPercent: used, resetsAt: LATER }],
    stale: false,
  });
  writeFileSync(
    path,
    JSON.stringify({
      tools: {
        "claude-code": {
          at,
          accounts: [
            account("personal", ".claude_personal", personalWeekly),
            account("work", ".claude_work", 0),
          ],
        },
        ...extra,
      },
    }),
  );
}

function note(
  event: "SessionStart" | "UserPromptSubmit" | "PreToolUse",
  now = NOW,
  env: NodeJS.ProcessEnv = {},
) {
  return sessionRouteNote({
    adapter: "claude-code",
    event,
    instanceId: "inst-1",
    bin: "harn",
    home,
    now,
    env: { T3CODE_THREAD_ID: "t1", CLAUDE_CONFIG_DIR: join(home, ".claude_personal"), ...env },
    refresh: (family) => refreshed.push(family),
  });
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "route-note-"));
  refreshed = [];
  writeSettings();
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

describe("sessionRouteNote", () => {
  test("names the sibling instance when the session's account is tight", () => {
    writeSnapshot("2026-12-04T10:55:00Z", 93);
    const text = note("SessionStart");
    expect(text).toContain("Claude (Personal) has 7% left on its weekly limit");
    expect(text).toContain("provider instance `claudeAgent_work`");
    expect(text).toContain("`harn devtools pick --family claude`");
  });

  test("an account whose limit resets soon is used first, and only batches move", () => {
    // 12% left for the last 3.5 hours of the week; the sibling has days to go.
    const account = (id: string, used: number, resetsAt: string) => ({
      tool: "claude-code",
      id,
      email: null,
      plan: null,
      loggedIn: true,
      stores: [join(home, `.claude_${id}`)],
      quota: [{ window: "weekly", usedPercent: used, resetsAt }],
      stale: false,
    });
    writeSnapshot("2026-12-04T10:55:00Z", 0, {
      "claude-code": {
        at: "2026-12-04T10:55:00Z",
        accounts: [
          account("personal", 88, "2026-12-04T14:30:00Z"),
          account("work", 20, "2026-12-10T09:00:00Z"),
        ],
      },
    });
    const prompt = note("SessionStart");
    expect(prompt).toContain(
      "Claude (Personal) has 12% left on its weekly limit, which resets in 3h 30m. Use it first",
    );
    expect(prompt).toContain("A large batch could empty it mid-job");
    expect(prompt).toContain("on Claude (Work) through `delegate_task`");
    expect(prompt).not.toContain("nearly spent");
    const launch = note("PreToolUse");
    expect(launch).toContain("One or two short helpers are a good use of it");
    expect(launch).toContain("provider instance `claudeAgent_work`");
    expect(launch).not.toContain("nearly spent");
  });

  test("is silent outside T3 Code, for other adapters, and when skipped", () => {
    writeSnapshot("2026-12-04T10:55:00Z", 93);
    expect(note("SessionStart", NOW, { T3CODE_THREAD_ID: "" })).toBe("");
    expect(note("SessionStart", NOW, { HARNERY_ROUTE_SKIP: "1" })).toBe("");
    expect(
      sessionRouteNote({
        adapter: "cursor",
        event: "SessionStart",
        instanceId: "i",
        bin: "harn",
        home,
        now: NOW,
        env: { T3CODE_THREAD_ID: "t1" },
      }),
    ).toBe("");
  });

  test("is silent when the account has room", () => {
    writeSnapshot("2026-12-04T10:55:00Z", 40);
    expect(note("SessionStart")).toBe("");
  });

  test("an old snapshot stays silent and asks for one throttled refresh", () => {
    writeSnapshot("2026-12-04T10:00:00Z", 93);
    expect(note("SessionStart")).toBe("");
    expect(note("UserPromptSubmit", NOW + 60_000)).toBe("");
    expect(refreshed).toEqual(["claude"]);
    expect(note("UserPromptSubmit", NOW + 6 * 60_000)).toBe("");
    expect(refreshed).toEqual(["claude", "claude"]);
  });

  test("repeats an unchanged prompt line at most hourly, tool lines every ten minutes", () => {
    writeSnapshot("2026-12-04T10:58:00Z", 93);
    expect(note("UserPromptSubmit")).not.toBe("");
    expect(note("UserPromptSubmit", NOW + 5 * 60_000)).toBe("");
    expect(note("PreToolUse", NOW + 5 * 60_000)).toContain(
      "this subagent will run on Claude (Personal)",
    );
    expect(note("PreToolUse", NOW + 6 * 60_000)).toBe("");
    expect(note("SessionStart", NOW + 6 * 60_000)).not.toBe("");
  });
});

describe("freshness per family", () => {
  test("a fresh entry for another tool does not make old Claude figures usable", () => {
    writeSnapshot("2026-12-04T10:00:00Z", 93, {
      codex: { at: "2026-12-04T10:59:00Z", accounts: [] },
    });
    expect(note("SessionStart")).toBe("");
    expect(refreshed).toEqual(["claude"]);
  });

  test("each family keeps its own refresh stamp", () => {
    mkdirSync(join(routeSnapshotPath(home), ".."), { recursive: true });
    writeFileSync(
      join(routeSnapshotPath(home), "..", "route-refresh-codex.at"),
      String(NOW - 60_000),
    );
    expect(note("SessionStart")).toBe("");
    expect(refreshed).toEqual(["claude"]);
  });

  test("no refresh and no line with fewer than two instances of the family", () => {
    writeFileSync(
      join(home, ".t3", "userdata", "settings.json"),
      JSON.stringify({
        providerInstances: {
          claudeAgent: { driver: "claudeAgent", config: { homePath: "~/.claude_personal" } },
          claudeAgent_off: { driver: "claudeAgent", enabled: false },
        },
      }),
    );
    expect(note("SessionStart")).toBe("");
    expect(refreshed).toEqual([]);
  });
});

describe("helpers", () => {
  test("isSubagentTool", () => {
    expect(isSubagentTool("Agent")).toBe(true);
    expect(isSubagentTool("Task")).toBe(true);
    expect(isSubagentTool("Bash")).toBe(false);
    expect(isSubagentTool(undefined)).toBe(false);
  });

  test("buildRouteNote is empty unless the advice is a switch", () => {
    const room = { left: 50, window: "weekly", resetsAt: null, tight: false };
    const c = { instanceId: "a", displayName: "A", accountId: "a", email: null, room };
    expect(
      buildRouteNote(
        {
          family: "claude",
          model: null,
          action: "stay",
          current: c,
          best: c,
          next: null,
          candidates: [c],
          reason: "",
        },
        "SessionStart",
        "harn",
      ),
    ).toBe("");
  });
});

describe("launch targets", () => {
  const launch = (
    target: Record<string, unknown>,
    toolName = "mcp__t3_code_direct__delegate_task",
  ) =>
    sessionRouteNote({
      adapter: "codex",
      event: "PreToolUse",
      toolName,
      toolInput: JSON.stringify({ target }),
      instanceId: "t1",
      bin: "harn",
      home,
      now: NOW,
      env: { T3CODE_THREAD_ID: "t1" },
      refresh: (family) => refreshed.push(family),
    });

  test("recognizes launches without treating wait or follow-up as a new target", () => {
    for (const name of [
      "collaborationspawn_agent",
      "spawn_agent",
      "mcp__t3-code__delegate_task",
      "mcp__t3_code__delegate_task",
      "mcp__t3_code_direct__delegate_task",
    ]) {
      expect(isSubagentTool(name)).toBe(true);
    }
    for (const name of [
      "collaborationwait_agent",
      "collaborationfollowup_task",
      "TaskStop",
      "other__delegate_task",
    ]) {
      expect(isSubagentTool(name)).toBe(false);
    }
  });

  test("attributes a cross-provider launch to its actual target and ignores remote or unknown accounts", () => {
    writeSnapshot("2026-12-04T10:55:00Z", 93);
    expect(launch({ providerInstanceId: "missing" })).toBe("");
    expect(launch({ providerInstanceId: "claudeAgent", environmentId: "elsewhere" })).toBe("");
    expect(launch({ providerInstanceId: "claudeAgent_work" })).toBe("");
    expect(launch({ providerInstanceId: "claudeAgent" })).toContain("claudeAgent_work");
  });

  test("honors newer limit hits only for the affected model, until reset", () => {
    writeSnapshot("2026-12-04T10:55:00Z", 30);
    const target = { providerInstanceId: "claudeAgent", model: "claude-fable-5-2" };
    const hit = {
      tool: "claude-code",
      accountId: "personal",
      pool: "fable",
      hitAt: "2026-12-04T10:57:00Z",
      resetsAt: LATER,
      resetEstimated: false,
      source: "fixture",
    };
    const path = join(home, ".cache", "harnery", "devtools", "limit-hits.jsonl");
    writeFileSync(path, JSON.stringify({ ...hit, resetsAt: "2026-12-04T10:59:00Z" }));
    expect(launch(target)).toBe("");
    writeFileSync(path, JSON.stringify(hit));
    expect(launch({ ...target, model: "opus" })).toBe("");
    expect(launch(target)).toContain("claudeAgent_work");
  });
});
