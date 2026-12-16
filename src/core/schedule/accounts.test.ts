import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeDir } from "../../../tests/helpers/remove-dir.ts";
import { activeLimitHits } from "../../lib/usage/limit-hits.ts";
import type { RouteAccount, RouteInstance } from "../../lib/usage-route.ts";
import {
  classifyScheduleFailover,
  recordScheduleAccountLimitHit,
  resolveOrderedScheduleAccounts,
} from "./accounts.ts";

const NOW = Date.parse("2026-12-16T14:45:00.000Z");

function makeAccounts(): { accounts: RouteAccount[]; instances: RouteInstance[] } {
  const accounts: RouteAccount[] = [
    {
      id: "acct-admin",
      tool: "claude-code",
      email: "admin@example.com",
      plan: "max",
      loggedIn: true,
      stale: false,
      stores: ["/home/test/.claude_admin"],
      quota: [{ window: "weekly", usedPercent: 60, resetsAt: "2026-12-20T00:00:00.000Z" }],
    },
    {
      id: "acct-ryan",
      tool: "claude-code",
      email: "ryan@example.com",
      plan: "max",
      loggedIn: true,
      stale: false,
      stores: ["/home/test/.claude_ryan"],
      quota: [{ window: "weekly", usedPercent: 10, resetsAt: "2026-12-20T00:00:00.000Z" }],
    },
  ];
  const instances: RouteInstance[] = [
    {
      id: "claudeAgent",
      displayName: "Claude (Admin)",
      tool: "claude-code",
      enabled: true,
      wrapper: false,
      home: "/home/test/.claude_admin",
      email: "admin@example.com",
    },
    {
      id: "claudeAgent_ryan",
      displayName: "Claude (Ryan)",
      tool: "claude-code",
      enabled: true,
      wrapper: false,
      home: "/home/test/.claude_ryan",
      email: "ryan@example.com",
    },
  ];
  return { accounts, instances };
}

describe("resolveOrderedScheduleAccounts", () => {
  test("preserves declared account order even when the second account has more room", async () => {
    const home = mkdtempSync(join(tmpdir(), "schedule-accounts-"));
    try {
      const { accounts, instances } = makeAccounts();
      const resolved = await resolveOrderedScheduleAccounts({
        adapter: "claude-code",
        accounts: ["admin@example.com", "ryan@example.com"],
        model: "claude-opus-5-5",
        home,
        now: NOW,
        loadAccounts: async () => accounts,
        readInstances: () => instances,
      });
      expect(resolved).toHaveLength(2);
      expect(resolved[0]).toMatchObject({
        label: "admin@example.com",
        status: "ready",
        env: { CLAUDE_CONFIG_DIR: "/home/test/.claude_admin" },
      });
      expect(resolved[1]).toMatchObject({
        label: "ryan@example.com",
        status: "ready",
        env: { CLAUDE_CONFIG_DIR: "/home/test/.claude_ryan" },
      });
    } finally {
      removeDir(home);
    }
  });

  test("marks missing and exhausted accounts clearly while keeping ready fallbacks", async () => {
    const home = mkdtempSync(join(tmpdir(), "schedule-accounts-"));
    try {
      const { accounts, instances } = makeAccounts();
      accounts[0]!.quota = [
        { window: "5h", usedPercent: 100, resetsAt: "2026-12-16T18:00:00.000Z" },
      ];
      const resolved = await resolveOrderedScheduleAccounts({
        adapter: "claude-code",
        accounts: ["missing@example.com", "admin@example.com", "ryan@example.com"],
        model: "claude-opus-5-5",
        home,
        now: NOW,
        loadAccounts: async () => accounts,
        readInstances: () => instances,
      });
      expect(resolved[0]?.status).toBe("unavailable");
      expect(resolved[1]?.status).toBe("exhausted");
      expect(resolved[2]?.status).toBe("ready");
    } finally {
      removeDir(home);
    }
  });

  test("records a usage-limit hit so later resolutions skip the cooled-down account", async () => {
    const home = mkdtempSync(join(tmpdir(), "schedule-accounts-"));
    try {
      const { accounts, instances } = makeAccounts();
      const before = await resolveOrderedScheduleAccounts({
        adapter: "claude-code",
        accounts: ["admin@example.com", "ryan@example.com"],
        model: "claude-opus-5-5",
        home,
        now: NOW,
        loadAccounts: async () => accounts,
        readInstances: () => instances,
      });
      expect(before[0]?.status).toBe("ready");
      if (before[0]?.status !== "ready") throw new Error("expected ready");
      const recorded = recordScheduleAccountLimitHit({
        account: before[0],
        model: "claude-opus-5-5",
        text: "You've hit your limit · resets 5pm (America/Chicago)",
        home,
        now: NOW,
      });
      expect(recorded).toBe(true);
      expect(activeLimitHits({ home, now: NOW })).toHaveLength(1);

      const after = await resolveOrderedScheduleAccounts({
        adapter: "claude-code",
        accounts: ["admin@example.com", "ryan@example.com"],
        model: "claude-opus-5-5",
        home,
        now: NOW + 1000,
        loadAccounts: async () => accounts,
        readInstances: () => instances,
      });
      expect(after[0]?.status).toBe("exhausted");
      expect(after[1]?.status).toBe("ready");
    } finally {
      removeDir(home);
    }
  });
});

describe("classifyScheduleFailover", () => {
  test("fails over on usage limits, sign-in errors, and service outages", () => {
    const limit = classifyScheduleFailover("You've hit your limit · resets 4pm", "");
    expect(limit.failover).toBe(true);
    expect(limit.limitHit).toBe(true);

    const auth = classifyScheduleFailover("Please log in to continue (401 unauthorized)", "");
    expect(auth.failover).toBe(true);
    expect(auth.limitHit).toBe(false);

    const outage = classifyScheduleFailover("API returned 529 overloaded_error", "");
    expect(outage.failover).toBe(true);
    expect(outage.limitHit).toBe(false);
  });

  test("never fails over on timeouts or ordinary task failures", () => {
    expect(classifyScheduleFailover("Command timed out after 3600000ms", "").failover).toBe(false);
    expect(classifyScheduleFailover("deadline passed", "").failover).toBe(false);
    expect(classifyScheduleFailover("Tests failed in src/app.ts", "").failover).toBe(false);
  });
});
