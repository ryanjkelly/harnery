import { describe, expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { AccountUsage, ToolStatus } from "@/lib/devtools-reader";
import {
  accountLimitHits,
  accountMeters,
  DAY,
  evenPaceIso,
  HOUR,
  humanizeDuration,
  LimitHitTooltip,
  limitHitLabel,
  type Meter,
  mostAtRisk,
  nextPickHint,
  PaceExplanation,
  PaceTag,
  paceGap,
  paceOf,
  pickNextAccounts,
  ResetTimestamp,
  riskOf,
  runOutIso,
  timeTicks,
  unusedAtReset,
  windowDuration,
} from "./UsageBoard";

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

  test("pickNextAccounts selects the Antigravity account with more weekly room for the same reset", () => {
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
    expect(picks.get("antigravity:antigravity:b")).toEqual({
      left: 100,
      kind: "weekly",
      resetsAt: "2099-01-08T00:00:00.000Z",
    });
    expect(picks.has("antigravity:antigravity:a")).toBe(false);
  });
});

const NOW = Date.parse("2099-01-01T00:00:00.000Z");

/** A meter whose window has run `elapsedPct` percent, with `usedPct` used. */
function meter(
  durationMs: number,
  elapsedPct: number,
  usedPct: number,
  extra: Partial<Meter> = {},
): Meter {
  const remainingMs = durationMs * (1 - elapsedPct / 100);
  return {
    label: "Weekly",
    left: 100 - usedPct,
    resetsAt: new Date(NOW + remainingMs).toISOString(),
    durationMs,
    slot: 1,
    ...extra,
  };
}

describe("UsageBoard — use next", () => {
  const tool = (
    accounts: AccountUsage[],
    name: ToolStatus["tool"] = "claude-code",
  ): ToolStatus => ({
    tool: name,
    installed: true,
    loggedIn: true,
    account: null,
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
  });
  const account = (id: string, quota: AccountUsage["quota"]): AccountUsage => ({
    ...antigravityAccount(id, `${id}@example.com`, 0, 0),
    quota,
  });
  const at = (ms: number) => new Date(NOW + ms).toISOString();
  const roomy = account("roomy", [
    { window: "5h", usedPercent: 20, resetsAt: at(1.2 * HOUR) },
    { window: "weekly", usedPercent: 20, resetsAt: at(5 * DAY + 22 * HOUR) },
  ]);
  const expiring = account("expiring", [
    { window: "5h", usedPercent: 42, resetsAt: at(1.2 * HOUR) },
    { window: "weekly", usedPercent: 88, resetsAt: at(3.5 * HOUR) },
  ]);

  test("tags the account whose allowance expires soon, not the one with the most left", () => {
    const picks = pickNextAccounts([tool([roomy, expiring])], NOW);
    expect([...picks.keys()]).toEqual(["claude-code:expiring"]);
    const pick = picks.get("claude-code:expiring");
    expect(pick).toEqual({ left: 12, kind: "weekly", resetsAt: at(3.5 * HOUR) });
    if (!pick) throw new Error("no pick");
    expect(nextPickHint("claude-code", pick, NOW)).toContain(
      "12% left on its weekly limit, which resets in 3h 30m",
    );
  });

  test("a usage-limit hit moves the tag to the other account", () => {
    const hit = {
      tool: "claude-code" as const,
      accountId: "expiring",
      pool: "account" as const,
      hitAt: at(-60_000),
      resetsAt: at(2 * HOUR),
      resetEstimated: false,
      source: "test",
    };
    const quotaBefore = [{ ...expiring, asOf: at(-HOUR) }, roomy];
    const picks = pickNextAccounts([tool(quotaBefore)], NOW, [hit]);
    expect([...picks.keys()]).toEqual(["claude-code:roomy"]);
  });

  test("no tag for a single account", () => {
    expect(pickNextAccounts([tool([expiring])], NOW).size).toBe(0);
  });
});

describe("UsageBoard — risk tiers", () => {
  test("colour follows how much of the rest-of-window allowance was spent early", () => {
    expect(riskOf(meter(7 * DAY, 10, 12), NOW)?.severity).toBe("normal");
    expect(riskOf(meter(7 * DAY, 80, 82), NOW)?.severity).toBe("watch");
    expect(riskOf(meter(7 * DAY, 90, 95), NOW)?.severity).toBe("critical");
    expect(riskOf(meter(7 * DAY, 90, 90), NOW)?.severity).toBe("normal");
    expect(riskOf(meter(7 * DAY, 50, 70), NOW)?.severity).toBe("warning");
  });

  test("a limit that is low only because its window is nearly over stays calm", () => {
    const r = riskOf(meter(7 * DAY, 99, 92), NOW);
    expect(r?.severity).toBe("normal");
    expect(r?.reason).toBe("pace");
  });

  test("the near-empty floor applies even on pace", () => {
    expect(riskOf(meter(7 * DAY, 99.5, 96), NOW)).toMatchObject({
      severity: "watch",
      reason: "capacity",
    });
    expect(riskOf(meter(7 * DAY, 99.5, 100), NOW)?.severity).toBe("critical");
  });

  test("without a reset window, plain percent used decides", () => {
    const m: Meter = {
      label: "5h Claude/GPT",
      left: 20,
      resetsAt: null,
      durationMs: 5 * HOUR,
      slot: 2,
    };
    expect(riskOf(m, NOW)).toMatchObject({
      severity: "warning",
      reason: "percent",
      pressure: null,
    });
  });

  test("the big number picks the riskiest limit, not just the lowest", () => {
    const calmLow = meter(7 * DAY, 99, 92);
    const hot = meter(5 * HOUR, 20, 60, { label: "5-hour", slot: 0 });
    expect(mostAtRisk([calmLow, hot], NOW)).toBe(hot);
  });
});

describe("UsageBoard — pace gap in window time", () => {
  test("ten points ahead is 30 minutes of a 5-hour window and 16h 48m of a week", () => {
    expect(paceGap(meter(5 * HOUR, 50, 60), NOW)).toBeCloseTo(-0.5 * HOUR, 0);
    expect(paceGap(meter(7 * DAY, 50, 40), NOW)).toBeCloseTo(16.8 * HOUR, 0);
  });

  test("no gap without a usable window", () => {
    expect(paceGap({ ...meter(7 * DAY, 50, 40), resetsAt: null }, NOW)).toBeNull();
  });
});

describe("UsageBoard — unused at reset", () => {
  test("projects what an under-pace weekly limit will leave unused", () => {
    const m = meter(7 * DAY, 50, 20);
    expect(unusedAtReset(m, paceOf(m, NOW), NOW)).toBe(60);
  });

  test("uses the recent rate when the history has one", () => {
    const m = meter(7 * DAY, 50, 20, {
      recent: { ratePerHour: 0.5, lookbackMs: DAY, sinceMs: DAY, points: [] },
    });
    // 80 left, 84h remaining at 0.5/h = 42 used, 38 unused.
    expect(unusedAtReset(m, paceOf(m, NOW), NOW)).toBe(38);
  });

  test("nothing for short windows or limits that will run out first", () => {
    const short = meter(5 * HOUR, 50, 20);
    expect(unusedAtReset(short, paceOf(short, NOW), NOW)).toBeNull();
    const hot = meter(7 * DAY, 50, 80);
    expect(unusedAtReset(hot, paceOf(hot, NOW), NOW)).toBeNull();
  });
});

describe("UsageBoard — time ticks and durations", () => {
  test("hour ticks under a day, day ticks for a week, week ticks for a month", () => {
    expect(timeTicks(5 * HOUR)).toEqual([20, 40, 60, 80]);
    expect(timeTicks(7 * DAY)).toHaveLength(6);
    expect(timeTicks(30 * DAY)).toHaveLength(4);
    expect(timeTicks(null)).toEqual([]);
    expect(timeTicks(45 * 60_000)).toEqual([]);
  });

  test("durations over a day keep their hours", () => {
    expect(humanizeDuration(2 * DAY + 14 * HOUR + 5 * 60_000)).toBe("2d 14h");
    expect(humanizeDuration(3 * DAY)).toBe("3d");
    expect(humanizeDuration(5 * HOUR + 24 * 60_000)).toBe("5h 24m");
  });

  test("runOutIso and evenPaceIso resolve durations to exact instants", () => {
    const hot = meter(5 * HOUR, 50, 60, {
      recent: { ratePerHour: 20, lookbackMs: 90 * 60_000, sinceMs: NOW - HOUR, points: [] },
    });
    // 40% left at 20%/h -> runs out in 2h
    expect(runOutIso(paceOf(hot, NOW), NOW)).toBe(new Date(NOW + 2 * HOUR).toISOString());
    // 10 points behind even pace in a 5h window -> even pace catches up in 30m
    expect(evenPaceIso(hot, NOW)).toBe(new Date(NOW + 30 * 60_000).toISOString());

    const ahead = meter(7 * DAY, 50, 40);
    // 10 points ahead of even pace in a 7d window -> even pace was here 16.8h ago
    expect(evenPaceIso(ahead, NOW)).toBe(new Date(NOW - 16.8 * HOUR).toISOString());
    expect(runOutIso(paceOf(ahead, NOW), NOW)).toBeNull();
    expect(evenPaceIso({ ...ahead, resetsAt: null }, NOW)).toBeNull();
  });
});

describe("UsageBoard — usage-limit hits", () => {
  const now = Date.parse("2099-01-01T01:00:00.000Z");
  const base = {
    tool: "antigravity" as const,
    pool: "gemini" as const,
    hitAt: "2099-01-01T00:50:00.000Z",
    resetsAt: "2099-01-01T03:00:00.000Z",
    resetEstimated: false,
    source: "harn run",
  };

  test("matches hits by account id or by a folder holding one of its stores", () => {
    const a = {
      ...antigravityAccount("antigravity:a", "a@example.com", 10, 2),
      stores: [
        {
          kind: "antigravity-acp" as const,
          path: "/home/u/.t3/p/abc/state.json",
          loggedIn: true,
          authExpiresAt: null,
        },
      ],
    };
    const hits = [
      { ...base, accountId: "antigravity:a" },
      { ...base, accountId: "antigravity:dir:/home/u/.t3/p/abc", pool: "claude-gpt" as const },
      { ...base, accountId: "antigravity:dir:/home/u/.t3/p/ab" },
      { ...base, accountId: "antigravity:b" },
      { ...base, tool: "codex" as const, accountId: "antigravity:a" },
    ];
    expect(accountLimitHits("antigravity", a, hits).map((h) => h.pool)).toEqual([
      "gemini",
      "claude-gpt",
    ]);
  });

  test("labels the pool and the reset time", () => {
    const { label, hint } = limitHitLabel({ ...base, accountId: "antigravity:a" }, now);
    expect(label).toBe("limit hit · Gemini · resets in 2h");
    expect(hint).toContain("the Gemini pool");
    const est = limitHitLabel(
      { ...base, accountId: "antigravity:a", resetsAt: null, resetEstimated: true },
      now,
    );
    expect(est.label).toBe("limit hit · Gemini · resets in 20m");
    expect(est.hint).toContain("assumed");
  });

  test("tooltip content includes formatted datetimes for resets, run-out, even-pace, and limit hits", () => {
    const hot = meter(5 * HOUR, 50, 60, {
      recent: { ratePerHour: 20, lookbackMs: 90 * 60_000, sinceMs: NOW - HOUR, points: [] },
    });
    const gap = paceGap(hot, NOW);
    const pace = paceOf(hot, NOW);
    const explanationHtml = renderToStaticMarkup(
      createElement(PaceExplanation, { meter: hot, now: NOW, gap, pace, unused: null }),
    );
    expect(explanationHtml).toContain(`dateTime="${hot.resetsAt}"`);
    expect(explanationHtml).toContain(`dateTime="${runOutIso(pace, NOW)}"`);
    expect(explanationHtml).toContain(`dateTime="${evenPaceIso(hot, NOW)}"`);
    expect(explanationHtml).toContain("Even pace catches up");
    expect(explanationHtml).toContain("runs out around");
    expect(explanationHtml).toContain("Burn rate: 20%/hr (recent)");

    const resetHtml = renderToStaticMarkup(
      createElement(ResetTimestamp, { resetsAt: hot.resetsAt!, now: NOW }),
    );
    expect(resetHtml).toContain("cursor-help");
    expect(resetHtml).toContain("resets in 2h 30m");

    const paceTagHtml = renderToStaticMarkup(createElement(PaceTag, { meter: hot, now: NOW }));
    expect(paceTagHtml).toContain("30m over pace");
    expect(paceTagHtml).toContain("out in ~2h");
    expect(paceTagHtml).toContain("cursor-help");

    const hitHtml = renderToStaticMarkup(
      createElement(LimitHitTooltip, {
        hit: {
          tool: "antigravity",
          accountId: "antigravity:a",
          pool: "gemini",
          hitAt: "2099-01-01T00:50:00.000Z",
          resetsAt: "2099-01-01T03:00:00.000Z",
          resetEstimated: false,
          source: "harn run",
        },
        now: Date.parse("2099-01-01T01:00:00.000Z"),
      }),
    );
    expect(hitHtml).toContain('dateTime="2099-01-01T00:50:00.000Z"');
    expect(hitHtml).toContain('dateTime="2099-01-01T03:00:00.000Z"');
  });
});
