import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { routeSnapshotPath } from "../../lib/usage-route.ts";
import { buildRouteNote, isSubagentTool, sessionRouteNote } from "./usage-route-note.ts";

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
          displayName: "Claude (Admin)",
          config: { homePath: "~/.claude_admin" },
        },
        claudeAgent_ryan: {
          driver: "claudeAgent",
          displayName: "Claude (Ryan)",
          config: { homePath: "~/.claude_ryan" },
        },
      },
    }),
  );
}

function writeSnapshot(at: string, adminWeekly: number): void {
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
      at,
      accounts: [
        account("admin", ".claude_admin", adminWeekly),
        account("ryan", ".claude_ryan", 0),
      ],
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
    env: { T3CODE_THREAD_ID: "t1", CLAUDE_CONFIG_DIR: join(home, ".claude_admin"), ...env },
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
    expect(text).toContain("Claude (Admin) has 7% left on its weekly limit");
    expect(text).toContain("provider instance `claudeAgent_ryan`");
    expect(text).toContain("`harn devtools pick --family claude`");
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
      "this subagent will run on Claude (Admin)",
    );
    expect(note("PreToolUse", NOW + 6 * 60_000)).toBe("");
    expect(note("SessionStart", NOW + 6 * 60_000)).not.toBe("");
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
          candidates: [c],
          reason: "",
        },
        "SessionStart",
        "harn",
      ),
    ).toBe("");
  });
});
