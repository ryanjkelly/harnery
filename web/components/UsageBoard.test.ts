import { describe, expect, test } from "bun:test";
import type { AccountUsage, ToolStatus } from "@/lib/devtools-reader";
import {
  accountMeters,
  DAY,
  HOUR,
  humanizeDuration,
  type Meter,
  mostAtRisk,
  paceGap,
  paceOf,
  pickNextAccounts,
  riskOf,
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
});
