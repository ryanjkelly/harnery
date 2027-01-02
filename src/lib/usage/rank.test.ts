import { describe, expect, test } from "bun:test";
import {
  type AccountStanding,
  accountStanding,
  type LimitReading,
  nextAccount,
  type RankableAccount,
  resetsIn,
} from "./rank.ts";
import type { LimitHit, UsageTool } from "./types.ts";

const NOW = Date.parse("2026-12-04T12:00:00Z");
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** A limit with `left` percent that resets `inMs` from now. */
function limit(window: string, left: number | null, inMs: number | null): LimitReading {
  return {
    window,
    usedPercent: left == null ? null : 100 - left,
    resetsAt: inMs == null ? null : new Date(NOW + inMs).toISOString(),
  };
}

function acct(
  id: string,
  quota: LimitReading[] | null,
  extra: Partial<RankableAccount> = {},
): RankableAccount {
  return {
    id,
    loggedIn: true,
    stores: [`/h/${id}`],
    quota,
    asOf: new Date(NOW - MINUTE).toISOString(),
    stale: false,
    ...extra,
  };
}

function next(
  accounts: RankableAccount[],
  opts: { tool?: UsageTool; model?: string; limitHits?: LimitHit[] } = {},
): string | null {
  return nextAccount(accounts, { tool: "claude-code", now: NOW, ...opts })?.account.id ?? null;
}

function standing(a: RankableAccount, tool: UsageTool = "claude-code"): AccountStanding {
  const s = accountStanding(a, { tool, now: NOW });
  if (!s) throw new Error("no standing");
  return s;
}

/** Order must never decide the answer. */
function bothWays(a: RankableAccount, b: RankableAccount, tool?: UsageTool): string | null {
  const first = next([a, b], { tool });
  expect(next([b, a], { tool })).toBe(first);
  return first;
}

describe("allowance about to expire goes first", () => {
  const shortWindow = HOUR + 11 * MINUTE;
  const roomy = acct("roomy", [
    limit("5h", 80, shortWindow),
    limit("weekly", 80, 5 * DAY + 22 * HOUR),
    limit("weekly · Fable", 98, 5 * DAY + 22 * HOUR),
  ]);
  const expiring = acct("expiring", [
    limit("5h", 58, shortWindow),
    limit("weekly", 12, 3 * HOUR + 31 * MINUTE),
    limit("weekly · Fable", 68, 3 * HOUR + 31 * MINUTE),
  ]);

  test("12% that resets in hours beats 80% that is over pace with days to go", () => {
    expect(bothWays(roomy, expiring)).toBe("expiring");
    expect(standing(roomy).pace).toBeLessThan(1);
    expect(standing(expiring).pace).toBeGreaterThan(5);
    expect(standing(expiring).limit).toMatchObject({ window: "weekly", left: 12 });
  });

  test("accounts with the same kind of week: under pace beats over pace", () => {
    const over = acct("over", [limit("weekly", 74, 5 * DAY + 21 * HOUR)]);
    const under = acct("under", [limit("weekly", 100, 6 * DAY + 15 * HOUR)]);
    expect(bothWays(over, under, "codex")).toBe("under");
  });

  test("two untouched accounts: the sooner reset", () => {
    const quota = (weekly: number) => [
      limit("5h", 100, 5 * HOUR),
      limit("weekly", 100, weekly),
      limit("5h · Claude/GPT", 100, null),
      limit("weekly · Claude/GPT", 100, null),
    ];
    const sooner = acct("sooner", quota(2 * DAY + 14 * HOUR));
    const later = acct("later", quota(5 * DAY + 8 * HOUR));
    expect(bothWays(sooner, later, "antigravity")).toBe("sooner");
  });

  test("an account with plenty for a sooner reset beats a full one", () => {
    const some = acct("some", [limit("weekly", 60, DAY)]);
    const full = acct("full", [limit("weekly", 100, 3.5 * DAY)]);
    expect(bothWays(some, full)).toBe("some");
  });

  test("both over pace: the one least over", () => {
    const low = acct("low", [limit("weekly", 12, 3.5 * DAY)]);
    const high = acct("high", [limit("weekly", 80, 6 * DAY)]);
    expect(bothWays(low, high)).toBe("high");
  });
});

describe("accounts without useful room are never picked", () => {
  const full = acct("full", [limit("5h", 90, 4 * HOUR), limit("weekly", 50, 5 * DAY)]);

  test("a nearly empty 5-hour limit rules an expiring account out", () => {
    const blocked = acct("blocked", [limit("5h", 4, 2 * HOUR), limit("weekly", 40, 4 * HOUR)]);
    expect(bothWays(blocked, full)).toBe("full");
  });

  test("the same 5-hour limit counts again once it is about to reset", () => {
    const soon = acct("soon", [limit("5h", 4, 15 * MINUTE), limit("weekly", 40, 4 * HOUR)]);
    expect(bothWays(soon, full)).toBe("soon");
  });

  test("a small weekly remainder must last an hour or until the reset", () => {
    expect(standing(acct("a", [limit("weekly", 2, 4 * HOUR)])).usable).toBe(false);
    expect(standing(acct("a", [limit("weekly", 2, 20 * MINUTE)])).usable).toBe(true);
    expect(standing(acct("a", [limit("weekly", 12, 3.5 * HOUR)])).usable).toBe(true);
    expect(standing(acct("a", [limit("weekly", 0, MINUTE)])).usable).toBe(false);
  });

  test("no pick when every account is empty", () => {
    const a = acct("a", [limit("weekly", 0, DAY)]);
    const b = acct("b", [limit("5h", 1, 3 * HOUR), limit("weekly", 90, DAY)]);
    expect(bothWays(a, b)).toBeNull();
  });

  const hit: LimitHit = {
    tool: "claude-code",
    accountId: "expiring",
    pool: "account",
    hitAt: new Date(NOW - 30_000).toISOString(),
    resetsAt: new Date(NOW + 2 * HOUR).toISOString(),
    resetEstimated: false,
    source: "test",
  };
  const expiring = acct("expiring", [limit("weekly", 12, 3.5 * HOUR)]);

  test("a usage-limit hit newer than the reading blocks the account, by id or folder", () => {
    expect(next([expiring, full], { limitHits: [hit] })).toBe("full");
    const byFolder = { ...hit, accountId: "claude-code:dir:/h/expiring" };
    expect(next([expiring, full], { limitHits: [byFolder] })).toBe("full");
    const older = { ...hit, hitAt: new Date(NOW - HOUR).toISOString() };
    expect(next([expiring, full], { limitHits: [older] })).toBe("expiring");
  });

  test("a hit on one model's pool blocks only that model", () => {
    const fable = { ...hit, pool: "fable" as const };
    expect(next([expiring, full], { limitHits: [fable] })).toBe("expiring");
    expect(next([expiring, full], { limitHits: [fable], model: "claude-fable-5-2" })).toBe("full");
  });

  test("with no model an Antigravity hit counts on the Gemini pool", () => {
    const a = acct("expiring", [limit("weekly", 90, DAY)]);
    const b = acct("other", [limit("weekly", 90, 5 * DAY)]);
    const on = (pool: LimitHit["pool"]) => [{ ...hit, tool: "antigravity" as const, pool }];
    expect(next([a, b], { tool: "antigravity", limitHits: on("gemini") })).toBe("other");
    expect(next([a, b], { tool: "antigravity", limitHits: on("claude-gpt") })).toBe("expiring");
  });
});

describe("missing, old and odd readings", () => {
  const steady = acct("steady", [limit("weekly", 80, 6 * DAY)]);

  test("no pick without two signed-in accounts that report limits", () => {
    expect(next([])).toBeNull();
    expect(next([steady])).toBeNull();
    expect(next([steady, acct("none", null)])).toBeNull();
    expect(next([steady, acct("blank", [limit("weekly", null, DAY)])])).toBeNull();
    const out = acct("out", [limit("weekly", 90, DAY)], { loggedIn: false });
    expect(next([steady, out])).toBeNull();
  });

  test("a reset already past means a full limit at an even pace", () => {
    const refilled = acct("refilled", [limit("weekly", 3, -HOUR)]);
    expect(standing(refilled)).toMatchObject({ usable: true, pace: 1 });
    expect(standing(refilled).limit).toEqual({ window: "weekly", left: 100, resetsAt: null });
    expect(bothWays(refilled, steady)).toBe("refilled");
    const expiring = acct("expiring", [limit("weekly", 30, 6 * HOUR)]);
    expect(bothWays(refilled, expiring)).toBe("expiring");
  });

  test("an unknown reset never looks about to expire", () => {
    const unknown = acct("unknown", [limit("weekly", 90, null)]);
    expect(standing(unknown).pace).toBeCloseTo(0.9);
    const invalid = acct("bad", [{ window: "weekly", usedPercent: 10, resetsAt: "soon" }]);
    expect(standing(invalid).pace).toBeCloseTo(0.9);
    expect(bothWays(unknown, acct("under", [limit("weekly", 90, 6 * DAY)]))).toBe("under");
  });

  test("an old reading is discounted for work since then", () => {
    const stale = (hours: number | null) => ({
      stale: true,
      asOf: hours == null ? null : new Date(NOW - hours * HOUR).toISOString(),
    });
    const quota = [limit("weekly", 12, 3.5 * HOUR)];
    expect(bothWays(acct("old", quota, stale(0.5)), steady)).toBe("old");
    expect(bothWays(acct("old", quota, stale(5)), steady)).toBe("steady");
    expect(bothWays(acct("old", quota, stale(null)), steady)).toBe("steady");
    // A little age does not push a full account behind a nearly spent one.
    const fullOld = acct("old", [limit("weekly", 100, 6 * DAY)], stale(2));
    expect(bothWays(fullOld, acct("spent", [limit("weekly", 12, 5 * DAY)]))).toBe("old");
  });

  test("a short limit alone never outranks an even weekly pace", () => {
    const shortOnly = acct("short", [limit("5h", 90, HOUR)]);
    expect(standing(shortOnly).pace).toBe(1);
    expect(bothWays(shortOnly, acct("under", [limit("weekly", 90, 5 * DAY)]))).toBe("under");
  });

  test("ties go to the sooner reset, then to more left, then to the first listed", () => {
    const early = acct("early", [limit("weekly", 25, 1.75 * DAY)]);
    const late = acct("late", [limit("weekly", 50, 3.5 * DAY)]);
    expect(bothWays(early, late)).toBe("early");
    const more = acct("more", [limit("5h", 90, HOUR), limit("weekly", 50, 3.5 * DAY)]);
    const less = acct("less", [limit("5h", 30, HOUR), limit("weekly", 50, 3.5 * DAY)]);
    expect(bothWays(more, less)).toBe("more");
    const twin = acct("twin", [limit("weekly", 50, 3.5 * DAY)]);
    expect(next([late, twin])).toBe("late");
    expect(next([twin, late])).toBe("twin");
  });

  test("a model's own limit counts only for that model", () => {
    const a = acct("a", [limit("weekly", 60, DAY), limit("weekly · Fable", 0, DAY)]);
    expect(next([a, steady])).toBe("a");
    expect(next([a, steady], { model: "claude-fable-5-2" })).toBe("steady");
  });
});

test("resetsIn", () => {
  const at = (ms: number) => resetsIn(new Date(NOW + ms).toISOString(), NOW);
  expect(at(3 * HOUR + 28 * MINUTE)).toBe("resets in 3h 28m");
  expect(at(5 * DAY + 22 * HOUR + MINUTE)).toBe("resets in 5d 22h");
  expect(at(2 * HOUR)).toBe("resets in 2h");
  expect(at(10_000)).toBe("resets in 1m");
  expect(at(-HOUR)).toBeNull();
  expect(resetsIn(null, NOW)).toBeNull();
});
