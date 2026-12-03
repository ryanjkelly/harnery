import { describe, expect, test } from "bun:test";
import type { AccountUsage, ToolStatus } from "@/lib/devtools-reader";
import { accountMeters, HOUR, pickNextAccounts, windowDuration } from "./UsageBoard";

function antigravityAccount(
  id: string,
  email: string,
  used5h: number,
  usedWeekly: number,
): AccountUsage {
  return {
    id,
    email,
    org: null,
    plan: "Google AI Pro",
    rateLimitTier: null,
    loggedIn: true,
    authExpiresAt: null,
    stores: [],
    source: "direct",
    sourceDetail: "antigravity-acp /tmp/a",
    stale: false,
    asOf: "2099-01-01T00:00:00.000Z",
    quota: [
      { window: "5h", usedPercent: used5h, resetsAt: "2099-01-01T05:00:00.000Z" },
      { window: "weekly", usedPercent: usedWeekly, resetsAt: "2099-01-08T00:00:00.000Z" },
      { window: "5h · Claude/GPT", usedPercent: 15, resetsAt: null },
      { window: "weekly · Claude/GPT", usedPercent: 5, resetsAt: null },
    ],
    usage: null,
    spend: null,
    credits: null,
    resets: null,
    notes: [],
  };
}

describe("UsageBoard — Antigravity meters", () => {
  test("places Gemini 5h/weekly in primary columns and Claude/GPT pools in Other limits without clobbering", () => {
    expect(windowDuration("5h · Claude/GPT")).toBe(5 * HOUR);
    const meters = accountMeters(antigravityAccount("antigravity:a", "a@example.com", 10, 2.5));
    expect(meters.map((m) => ({ label: m.label, slot: m.slot, left: m.left }))).toEqual([
      { label: "5-hour", slot: 0, left: 90 },
      { label: "Weekly", slot: 1, left: 97 },
      { label: "5h Claude/GPT", slot: 2, left: 85 },
      { label: "Weekly Claude/GPT", slot: 3, left: 95 },
    ]);
  });

  test("pickNextAccounts selects the Antigravity account with more weekly room", () => {
    const tools: ToolStatus[] = [
      {
        tool: "antigravity",
        installed: true,
        loggedIn: true,
        account: "a@example.com",
        plan: "Google AI Pro",
        rateLimitTier: null,
        authExpiresAt: null,
        sessions: null,
        lastActivity: null,
        quota: null,
        tokensUsed: null,
        api: null,
        usage: null,
        spend: null,
        accounts: [
          antigravityAccount("antigravity:a", "a@example.com", 10, 40),
          antigravityAccount("antigravity:b", "b@example.com", 0, 0),
        ],
        notes: [],
      },
    ];
    const picks = pickNextAccounts(tools, Date.parse("2099-01-01T00:00:00.000Z"));
    expect(picks.get("antigravity:antigravity:b")).toEqual({ left: 95, kind: "weekly" });
    expect(picks.has("antigravity:antigravity:a")).toBe(false);
  });
});
