/**
 * How much room an account has, and which account to use next. ADR 0318.
 *
 * The one ranking behind the dashboard's "use next" tag, `devtools pick` and
 * the session hooks' usage line, so they cannot name different accounts for
 * the same question.
 *
 * Unused allowance is lost when its limit resets, so the account to use next
 * is the one with the most allowance for the time it has left: the share of
 * the allowance still there divided by the share of the window still to run.
 * 1 is an even pace, above 1 some will be lost unless use speeds up, below 1
 * the account is over pace. 12% left with 2% of the week to go (6) therefore
 * beats 80% left with 85% of the week to go (0.94).
 *
 * Toolkit tier: depends only on `node:*`, never on `src/core/`, and never on
 * the usage reader, because the dashboard bundles this module.
 */
import { isAbsolute, relative } from "node:path";
import { blockingLimitHit, limitHitResetMs } from "./limit-hits.ts";
import {
  CURSOR_API_WINDOW,
  CURSOR_AUTO_WINDOW,
  LIMIT_POOL_LABELS,
  poolWindowMatches,
  windowDurationMs,
} from "./pools.ts";
import type { LimitHit, UsageTool } from "./types.ts";

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;

export interface RouteThresholds {
  /** Percent used at which a limit shorter than a day makes an account tight. */
  shortTightUsed: number;
  /** Percent used at which a day-or-longer limit makes an account tight. */
  longTightUsed: number;
  /** Extra percentage points left a sibling needs before a switch is suggested. */
  minGain: number;
}

export const DEFAULT_ROUTE_THRESHOLDS: RouteThresholds = {
  shortTightUsed: 80,
  longTightUsed: 85,
  minGain: 15,
};

/**
 * Percentage points one hour of ordinary work spends, rounded up from recorded
 * usage: a median busy hour took 5 to 12 points of a 5-hour limit and 1 to 3
 * points of a weekly or monthly one.
 */
const SHORT_POINTS_PER_HOUR = 10;
const LONG_POINTS_PER_HOUR = 3;

/** One limit as a usage reader reports it. */
export interface LimitReading {
  window: string;
  usedPercent: number | null;
  resetsAt: string | null;
}

/**
 * An account's limits as quota windows. Cursor reports billing-cycle usage
 * instead, which becomes three windows: `monthly` (all included usage),
 * `CURSOR_API_WINDOW` (named models such as Gemini or Grok) and
 * `CURSOR_AUTO_WINDOW` (Cursor's own models), each resetting at the cycle end.
 */
export function accountLimits(a: {
  quota: readonly LimitReading[] | null;
  usage: {
    cycleEnd: string | null;
    totalPercentUsed: number | null;
    apiPercentUsed: number | null;
    firstPartyPercentUsed: number | null;
  } | null;
}): LimitReading[] | null {
  const out: LimitReading[] =
    a.quota?.map((q) => ({ window: q.window, usedPercent: q.usedPercent, resetsAt: q.resetsAt })) ??
    [];
  const u = a.usage;
  if (u) {
    const cycle: [string, number | null][] = [
      ["monthly", u.totalPercentUsed],
      [CURSOR_API_WINDOW, u.apiPercentUsed],
      [CURSOR_AUTO_WINDOW, u.firstPartyPercentUsed],
    ];
    for (const [window, usedPercent] of cycle) {
      if (usedPercent != null) out.push({ window, usedPercent, resetsAt: u.cycleEnd });
    }
  }
  return a.quota === null && out.length === 0 ? null : out;
}

// ---------------------------------------------------------------------------
// room
// ---------------------------------------------------------------------------

export interface AccountRoom {
  /** Percent left on the most-used relevant limit, 0-100. */
  left: number;
  /** That limit's label (`weekly`, `5h`, `weekly · Fable`). */
  window: string;
  /** ISO reset time of that limit, when known. */
  resetsAt: string | null;
  /** Any relevant limit is at or past its tight threshold. */
  tight: boolean;
}

/** Options for `accountRoom`. */
export interface AccountRoomOptions {
  model?: string;
  now?: number;
  thresholds?: RouteThresholds;
  /**
   * The account's tool. With it, window matching follows the tool's pools
   * (Cursor's API and Auto windows are kept apart); without it, an unscoped
   * window always applies and a scoped one when it names the model.
   */
  tool?: UsageTool;
  /** The usage reader's account id, needed to apply `limitHits`. */
  accountId?: string;
  /**
   * Usage-limit hits (the record `harnery/lib/usage` keeps). An active hit on
   * a pool that blocks this launch makes the room zero until it resets, unless
   * the figures were read after the hit (`quotaReadAt`) and still show room.
   */
  limitHits?: readonly LimitHit[];
  /** When the quota figures were read (ISO or epoch ms). */
  quotaReadAt?: string | number | null;
}

interface RelevantLimit {
  window: string;
  left: number;
  resetsAt: string | null;
  durationMs: number | null;
  /** Time until the reset, or null when it is unknown or already past. */
  remainingMs: number | null;
}

/** The limits with a figure that apply to `model`. */
function relevantLimits(
  quota: readonly LimitReading[] | null | undefined,
  opts: { tool?: UsageTool; model?: string; now: number },
): RelevantLimit[] {
  const out: RelevantLimit[] = [];
  for (const q of quota ?? []) {
    if (q.usedPercent == null || !Number.isFinite(q.usedPercent)) continue;
    if (!poolWindowMatches(opts.tool, q.window, opts.model)) continue;
    const resetMs = q.resetsAt ? Date.parse(q.resetsAt) : Number.NaN;
    const known = Number.isFinite(resetMs);
    // A window whose reset has passed has refilled since the figure was read.
    const used = known && resetMs <= opts.now ? 0 : clamp(q.usedPercent);
    out.push({
      window: q.window,
      left: 100 - used,
      resetsAt: q.resetsAt,
      durationMs: windowDurationMs(q.window),
      remainingMs: known && resetMs > opts.now ? resetMs - opts.now : null,
    });
  }
  return out;
}

const isShort = (l: RelevantLimit) => l.durationMs != null && l.durationMs < DAY_MS;

/**
 * How much room an account has for `model`: the least left across the limits
 * that apply to it (see `AccountRoomOptions.tool`). Null when no relevant
 * limit reports a percentage and no limit hit applies.
 */
export function accountRoom(
  quota: readonly LimitReading[] | null | undefined,
  opts: AccountRoomOptions = {},
): AccountRoom | null {
  const now = opts.now ?? Date.now();
  const t = opts.thresholds ?? DEFAULT_ROUTE_THRESHOLDS;
  let room: AccountRoom | null = null;
  let tight = false;
  for (const l of relevantLimits(quota, { tool: opts.tool, model: opts.model, now })) {
    if (100 - l.left >= (isShort(l) ? t.shortTightUsed : t.longTightUsed)) tight = true;
    if (!room || l.left < room.left) {
      room = { left: l.left, window: l.window, resetsAt: l.resetsAt, tight: false };
    }
  }
  if (room) room.tight = tight;
  const hit =
    opts.limitHits?.length && opts.tool && opts.accountId
      ? blockingLimitHit(opts.limitHits, {
          tool: opts.tool,
          accountId: opts.accountId,
          model: opts.model,
          // With no model Antigravity runs its default Gemini model, as in `poolWindowMatches`.
          pool: opts.tool === "antigravity" && !opts.model?.trim() ? "gemini" : undefined,
          now,
        })
      : null;
  if (!hit) return room;
  // A reading taken after the hit that still shows room supersedes it.
  const readMs =
    typeof opts.quotaReadAt === "number"
      ? opts.quotaReadAt
      : opts.quotaReadAt
        ? Date.parse(opts.quotaReadAt)
        : Number.NaN;
  if (room && room.left > 0 && Number.isFinite(readMs) && readMs > Date.parse(hit.hitAt)) {
    return room;
  }
  return {
    left: 0,
    window: LIMIT_POOL_LABELS[hit.pool],
    resetsAt: new Date(limitHitResetMs(hit)).toISOString(),
    tight: true,
  };
}

function clamp(n: number): number {
  return Math.max(0, Math.min(100, Math.round(n * 10) / 10));
}

// ---------------------------------------------------------------------------
// ranking
// ---------------------------------------------------------------------------

/** The slice of an account that ranking needs. */
export interface RankableAccount {
  id: string;
  loggedIn: boolean;
  /** Credential files and folders the account was read from. */
  stores: readonly string[];
  quota: readonly LimitReading[] | null;
  /** When the figures were read. */
  asOf?: string | null;
  /** The figures are older than a live read. */
  stale: boolean;
}

export interface RankOptions {
  tool: UsageTool;
  model?: string;
  now?: number;
  thresholds?: RouteThresholds;
  limitHits?: readonly LimitHit[];
}

export interface AccountStanding {
  room: AccountRoom;
  /**
   * Every limit that applies has an hour of ordinary work left, or enough to
   * last until it resets when that is sooner, and no limit hit blocks it.
   */
  usable: boolean;
  /**
   * Share of the allowance left over share of the window left, on `limit`.
   * 1 is an even pace. An old reading counts as lower than it shows.
   */
  pace: number;
  /** The limit that set `pace`. */
  limit: { window: string; left: number; resetsAt: string | null };
}

/** Hits recorded for an account: by its id, or by a `<tool>:dir:<path>` key whose folder holds one of its stores. */
export function accountHits(
  tool: UsageTool,
  account: { id: string; stores: readonly string[] },
  hits: readonly LimitHit[],
): LimitHit[] {
  const dirPrefix = `${tool}:dir:`;
  return hits.filter((h) => {
    if (h.tool !== tool) return false;
    if (h.accountId === account.id) return true;
    if (!h.accountId.startsWith(dirPrefix)) return false;
    const dir = h.accountId.slice(dirPrefix.length);
    return account.stores.some((s) => {
      const rel = relative(dir, s);
      return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
    });
  });
}

/** Where an account stands for ranking, or null when nothing about its limits is known. */
export function accountStanding(
  account: RankableAccount,
  opts: RankOptions,
): AccountStanding | null {
  const now = opts.now ?? Date.now();
  const room = accountRoom(account.quota, {
    tool: opts.tool,
    model: opts.model,
    now,
    thresholds: opts.thresholds,
    accountId: account.id,
    limitHits: accountHits(opts.tool, account, opts.limitHits ?? []).map((h) => ({
      ...h,
      accountId: account.id,
    })),
    quotaReadAt: account.stale ? null : account.asOf,
  });
  if (!room) return null;
  const readMs = account.asOf ? Date.parse(account.asOf) : Number.NaN;
  const limits = relevantLimits(account.quota, { tool: opts.tool, model: opts.model, now }).map(
    (l) => ({ ...l, likelyLeft: account.stale ? discounted(l, readMs, now) : l.left }),
  );
  // A short limit refills several times a day, so it can rule an account out
  // but never makes its allowance worth chasing.
  const long = limits.filter((l) => !isShort(l));
  let worst: { limit: RankedLimit; pace: number } | null = null;
  for (const limit of long.length ? long : limits) {
    const pace = long.length ? paceOf(limit) : Math.min(1, paceOf(limit));
    if (!worst || pace < worst.pace) worst = { limit, pace };
  }
  return {
    room,
    usable: room.left > 0 && limits.every(hasUsefulRoom),
    pace: worst?.pace ?? 0,
    limit: worst
      ? {
          window: worst.limit.window,
          left: worst.limit.left,
          // A reset already past says nothing about the next one.
          resetsAt: worst.limit.remainingMs == null ? null : worst.limit.resetsAt,
        }
      : { window: room.window, left: room.left, resetsAt: room.resetsAt },
  };
}

interface RankedLimit extends RelevantLimit {
  /** `left`, less what ordinary work could have spent since an old reading. */
  likelyLeft: number;
}

const pointsPerHour = (l: RelevantLimit) =>
  isShort(l) ? SHORT_POINTS_PER_HOUR : LONG_POINTS_PER_HOUR;

/**
 * What an old reading still vouches for: one hour of ordinary work is taken
 * off for every hour since it, or since the reset when that came later. A
 * reading of unknown age vouches for nothing.
 */
function discounted(l: RelevantLimit, readMs: number, now: number): number {
  if (!Number.isFinite(readMs)) return 0;
  const resetMs = l.resetsAt ? Date.parse(l.resetsAt) : Number.NaN;
  const since = resetMs <= now ? Math.max(readMs, resetMs) : readMs;
  const hours = Math.max(0, now - since) / HOUR_MS;
  return Math.max(0, l.left - hours * pointsPerHour(l));
}

/** With no usable reset time the whole window counts as ahead, so the limit never looks about to expire. */
function paceOf(l: RankedLimit): number {
  const timeLeft =
    l.remainingMs != null && l.durationMs ? Math.min(1, l.remainingMs / l.durationMs) : 1;
  return l.likelyLeft / 100 / timeLeft;
}

/** Under 1% is below what the vendors report reliably, whatever the time left. */
function hasUsefulRoom(l: RankedLimit): boolean {
  const hours = l.remainingMs == null ? 1 : Math.min(1, l.remainingMs / HOUR_MS);
  return l.likelyLeft >= Math.max(1, hours * pointsPerHour(l));
}

/**
 * Sort order for "use next", best first: usable accounts, then the most
 * allowance for the time left. Ties go to the sooner reset, then to more left.
 */
export function compareStandings(a: AccountStanding, b: AccountStanding): number {
  return (
    Number(b.usable) - Number(a.usable) ||
    b.pace - a.pace ||
    resetOrder(a) - resetOrder(b) ||
    b.room.left - a.room.left
  );
}

function resetOrder(s: AccountStanding): number {
  const ms = s.limit.resetsAt ? Date.parse(s.limit.resetsAt) : Number.NaN;
  return Number.isFinite(ms) ? ms : Number.MAX_SAFE_INTEGER;
}

/**
 * The account to use next among one tool's accounts. Null when fewer than two
 * signed-in accounts report their limits, or when none of them is usable.
 */
export function nextAccount<T extends RankableAccount>(
  accounts: readonly T[],
  opts: RankOptions,
): { account: T; standing: AccountStanding } | null {
  const ranked: { account: T; standing: AccountStanding }[] = [];
  for (const account of accounts) {
    if (!account.loggedIn) continue;
    const standing = accountStanding(account, opts);
    if (standing) ranked.push({ account, standing });
  }
  if (ranked.length < 2) return null;
  ranked.sort((a, b) => compareStandings(a.standing, b.standing));
  const best = ranked[0];
  return best?.standing.usable ? best : null;
}

/** "resets in 3h 28m", or null when the reset time is unknown or past. */
export function resetsIn(resetsAt: string | null, now: number): string | null {
  const ms = resetsAt ? Date.parse(resetsAt) - now : Number.NaN;
  if (!Number.isFinite(ms) || ms <= 0) return null;
  const minutes = Math.max(1, Math.floor(ms / 60_000));
  const [d, h, m] = [Math.floor(minutes / 1440), Math.floor(minutes / 60) % 24, minutes % 60];
  const parts = d ? [`${d}d`, h ? `${h}h` : ""] : [h ? `${h}h` : "", m ? `${m}m` : ""];
  return `resets in ${parts.filter(Boolean).join(" ")}`;
}
