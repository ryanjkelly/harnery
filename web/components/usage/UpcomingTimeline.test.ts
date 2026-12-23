import { describe, expect, test } from "bun:test";
import type { LimitHit } from "harnery/lib/usage/types";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { DAY, HOUR, MINUTE } from "@/components/UsageBoard";
import type { AccountUsage, ToolStatus } from "@/lib/devtools-reader";
import {
  collectUpcomingEvents,
  shortAccountHandle,
  UpcomingEventTooltip,
  UpcomingTimeline,
} from "./UpcomingTimeline";

const NOW = Date.parse("2099-01-01T12:00:00.000Z");

function isoAfter(ms: number): string {
  return new Date(NOW + ms).toISOString();
}

function makeAccount(overrides: Partial<AccountUsage> = {}): AccountUsage {
  return {
    id: "claude-code:a",
    email: "alice@example.com",
    org: null,
    plan: "max",
    rateLimitTier: null,
    loggedIn: true,
    authExpiresAt: null,
    stores: [],
    source: "direct",
    sourceDetail: null,
    stale: false,
    asOf: new Date(NOW).toISOString(),
    quota: null,
    usage: null,
    spend: null,
    credits: null,
    resets: null,
    notes: [],
    ...overrides,
  };
}

function makeTool(tool: ToolStatus["tool"], accounts: AccountUsage[]): ToolStatus {
  return {
    tool,
    installed: true,
    loggedIn: accounts.some((a) => a.loggedIn),
    account: accounts[0]?.email ?? null,
    plan: null,
    rateLimitTier: null,
    authExpiresAt: null,
    sessions: null,
    lastActivity: null,
    quota: null,
    tokensUsed: null,
    api: null,
    usage: null,
    spend: null,
    accounts,
    notes: [],
  };
}

describe("shortAccountHandle", () => {
  test("extracts email local part, strips tool prefixes, and truncates past 18 chars", () => {
    expect(shortAccountHandle("alice@example.com")).toBe("alice");
    expect(shortAccountHandle("codex:abc")).toBe("abc");
    expect(shortAccountHandle("claude-code:bob@example.com")).toBe("bob");
    expect(shortAccountHandle("antigravity:dir:/tmp/profile")).toBe("/tmp/profile");
    expect(shortAccountHandle("123456789012345678")).toBe("123456789012345678");
    const truncated = shortAccountHandle("very-long-account-handle@example.com");
    expect(truncated.length).toBe(18);
    expect(truncated.endsWith("…")).toBe(true);
    expect(shortAccountHandle("  ")).toBe("");
  });
});

describe("collectUpcomingEvents — resets and deduplication", () => {
  test("groups meters resetting within 2 minutes per account and merges labels", () => {
    const claude = makeTool("claude-code", [
      makeAccount({
        id: "claude-code:a",
        email: "alice@example.com",
        quota: [
          { window: "5h", usedPercent: 100, resetsAt: isoAfter(3 * HOUR + 21 * MINUTE) },
          { window: "weekly", usedPercent: 30, resetsAt: isoAfter(2 * DAY) },
          {
            window: "weekly · Fable",
            usedPercent: 40,
            resetsAt: isoAfter(2 * DAY + 45_000),
          },
        ],
      }),
    ]);

    const cursor = makeTool("cursor", [
      makeAccount({
        id: "cursor:b",
        email: "bob@example.com",
        usage: {
          cycleStart: isoAfter(-25 * DAY),
          cycleEnd: isoAfter(5 * DAY),
          totalPercentUsed: 80,
          firstPartyPercentUsed: 50,
          apiPercentUsed: 95,
          includedLimitCents: null,
        },
      }),
    ]);

    const events = collectUpcomingEvents([claude, cursor], [], NOW);
    expect(events).toHaveLength(3);

    expect(events[0]).toMatchObject({
      kind: "reset",
      tool: "claude-code",
      accountShort: "alice",
      label: "5-hour resets",
      tone: "danger",
      tag: "0% left",
    });
    expect(events[0]?.detail).toBe("5-hour limit is at 0% left and resets in 3h 21m.");

    expect(events[1]).toMatchObject({
      kind: "reset",
      tool: "claude-code",
      accountShort: "alice",
      label: "Weekly + Fable reset",
      tone: "neutral",
    });
    expect(events[1]?.tag).toBeUndefined();

    expect(events[2]).toMatchObject({
      kind: "reset",
      tool: "cursor",
      accountShort: "bob",
      label: "Monthly cycle resets",
      tone: "warn",
      tag: "5% left",
    });
  });

  test("formats 3+ non-monthly grouped meters as first + N more reset", () => {
    const tool = makeTool("antigravity", [
      makeAccount({
        id: "antigravity:a",
        email: "alex@example.com",
        quota: [
          { window: "5h", usedPercent: 20, resetsAt: isoAfter(2 * HOUR) },
          { window: "5h · Claude/GPT", usedPercent: 10, resetsAt: isoAfter(2 * HOUR + 30_000) },
          { window: "weekly", usedPercent: 10, resetsAt: isoAfter(2 * HOUR + 90_000) },
        ],
      }),
    ]);

    const events = collectUpcomingEvents([tool], [], NOW);
    expect(events).toHaveLength(1);
    expect(events[0]?.label).toBe("5-hour + 2 more reset");
  });

  test("ignores past resets and signed-out accounts with no active meters or hits", () => {
    const tool = makeTool("codex", [
      makeAccount({
        id: "codex:out",
        email: "signedout@example.com",
        loggedIn: false,
        resets: [
          {
            kind: "full",
            label: "Promo",
            left: 1,
            total: 1,
            expiresAt: isoAfter(DAY),
            usableNow: true,
            unavailableReason: null,
          },
        ],
      }),
      makeAccount({
        id: "codex:past",
        email: "past@example.com",
        loggedIn: true,
        quota: [{ window: "5h", usedPercent: 50, resetsAt: isoAfter(-MINUTE) }],
      }),
    ]);

    expect(collectUpcomingEvents([tool], [], NOW)).toEqual([]);
  });
});

describe("collectUpcomingEvents — limit hits, grants, and ordering", () => {
  test("includes matched and fallback unmatched limit hits as danger blocked events", () => {
    const tool = makeTool("antigravity", [
      makeAccount({
        id: "antigravity:a",
        email: "a@example.com",
      }),
    ]);

    const hits: LimitHit[] = [
      {
        tool: "antigravity",
        accountId: "antigravity:a",
        pool: "gemini",
        hitAt: isoAfter(-10 * MINUTE),
        resetsAt: isoAfter(45 * MINUTE),
        resetEstimated: false,
        source: "harn run",
      },
      {
        tool: "codex",
        accountId: "codex:orphan",
        pool: "account",
        hitAt: isoAfter(-5 * MINUTE),
        resetsAt: null,
        resetEstimated: true,
        source: "harn run",
      },
      {
        tool: "codex",
        accountId: "codex:expired",
        pool: "account",
        hitAt: isoAfter(-2 * HOUR),
        resetsAt: isoAfter(-MINUTE),
        resetEstimated: false,
        source: "harn run",
      },
    ];

    const events = collectUpcomingEvents([tool], hits, NOW);
    expect(events).toHaveLength(2);
    expect(events[0]).toMatchObject({
      kind: "limit-hit",
      tool: "codex",
      accountShort: "orphan",
      label: "account limit clears",
      tone: "danger",
      tag: "blocked",
    });
    expect(events[1]).toMatchObject({
      kind: "limit-hit",
      tool: "antigravity",
      accountEmail: "a@example.com",
      accountShort: "a",
      label: "Gemini limit clears",
      tone: "danger",
      tag: "blocked",
    });
  });

  test("collects expiring grants within grantWindowMs with 3-day urgency threshold", () => {
    const tool = makeTool("claude-code", [
      makeAccount({
        id: "claude-code:a",
        email: "a@example.com",
        resets: [
          {
            kind: "full",
            label: "Monthly grant",
            left: 1,
            total: 1,
            expiresAt: isoAfter(2 * DAY),
            usableNow: true,
            unavailableReason: null,
          },
          {
            kind: "fable",
            label: "Fable bonus",
            left: 2,
            total: 2,
            expiresAt: isoAfter(5 * DAY),
            usableNow: true,
            unavailableReason: null,
          },
          {
            kind: "full",
            label: "Later grant",
            left: 1,
            total: 1,
            expiresAt: isoAfter(10 * DAY),
            usableNow: true,
            unavailableReason: null,
          },
          {
            kind: "full",
            label: "Used grant",
            left: 0,
            total: 1,
            expiresAt: isoAfter(DAY),
            usableNow: false,
            unavailableReason: null,
          },
        ],
      }),
    ]);

    const events = collectUpcomingEvents([tool], [], NOW);
    expect(events).toHaveLength(2);
    expect(events[0]).toMatchObject({
      kind: "grant-expiry",
      label: "1 full reset expires",
      tone: "warn",
      tag: "expiring",
    });
    expect(events[1]).toMatchObject({
      kind: "grant-expiry",
      label: "2 Fable resets expire",
      tone: "accent",
    });
    expect(events[1]?.tag).toBeUndefined();

    const wider = collectUpcomingEvents([tool], [], NOW, { grantWindowMs: 14 * DAY });
    expect(wider).toHaveLength(3);
  });

  test("breaks timestamp ties by limit-hit > danger reset > grant-expiry > other and slices to maxItems", () => {
    const at = isoAfter(HOUR);
    const tool = makeTool("claude-code", [
      makeAccount({
        id: "claude-code:a",
        email: "a@example.com",
        quota: [{ window: "5h", usedPercent: 10, resetsAt: at }],
        resets: [
          {
            kind: "full",
            label: "Bonus",
            left: 1,
            total: 1,
            expiresAt: at,
            usableNow: true,
            unavailableReason: null,
          },
        ],
      }),
      makeAccount({
        id: "claude-code:b",
        email: "b@example.com",
        quota: [{ window: "5h", usedPercent: 100, resetsAt: at }],
      }),
      makeAccount({
        id: "claude-code:c",
        email: "c@example.com",
        quota: [{ window: "weekly", usedPercent: 5, resetsAt: isoAfter(2 * HOUR) }],
      }),
    ]);

    const hits: LimitHit[] = [
      {
        tool: "claude-code",
        accountId: "claude-code:a",
        pool: "fable",
        hitAt: isoAfter(-10 * MINUTE),
        resetsAt: at,
        resetEstimated: false,
        source: "harn run",
      },
    ];

    const all = collectUpcomingEvents([tool], hits, NOW, { maxItems: 10 });
    expect(all.map((e) => `${e.kind}:${e.tone}`)).toEqual([
      "limit-hit:danger",
      "reset:danger",
      "grant-expiry:warn",
      "reset:neutral",
      "reset:neutral",
    ]);

    const capped = collectUpcomingEvents([tool], hits, NOW, { maxItems: 3 });
    expect(capped).toHaveLength(3);
    expect(capped.map((e) => e.kind)).toEqual(["limit-hit", "reset", "grant-expiry"]);
  });
});

describe("UpcomingTimeline rendering", () => {
  test("returns empty markup when there are no upcoming events", () => {
    const html = renderToStaticMarkup(
      createElement(UpcomingTimeline, { tools: [], limitHits: [], now: NOW }),
    );
    expect(html).toBe("");
  });

  test("renders compact timeline strip without native title attributes and includes formatted tooltip", () => {
    const tool = makeTool("claude-code", [
      makeAccount({
        id: "claude-code:a",
        email: "alice@example.com",
        quota: [{ window: "5h", usedPercent: 100, resetsAt: isoAfter(2 * HOUR + 15 * MINUTE) }],
      }),
    ]);

    const html = renderToStaticMarkup(
      createElement(UpcomingTimeline, { tools: [tool], limitHits: [], now: NOW }),
    );
    expect(html).toContain("Next up");
    expect(html).toContain("alice");
    expect(html).toContain("5-hour resets");
    expect(html).toContain("0% left");
    expect(html).toContain("in 2h 15m");
    expect(html).not.toMatch(/\stitle="/);

    const events = collectUpcomingEvents([tool], [], NOW);
    const tipHtml = renderToStaticMarkup(
      createElement(UpcomingEventTooltip, { event: events[0]! }),
    );
    expect(tipHtml).toContain("Claude Code · alice@example.com");
    expect(tipHtml).toContain("5-hour limit is at 0% left and resets in 2h 15m.");
    expect(tipHtml).toContain(`dateTime="${isoAfter(2 * HOUR + 15 * MINUTE)}"`);
  });
});
