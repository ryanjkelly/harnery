// Shared usage board and formatting helpers for the Usage and Tools pages.

import { limitHitResetMs } from "harnery/lib/usage/limit-hits";
import { LIMIT_POOL_LABELS, windowDurationMs } from "harnery/lib/usage/pools";
import type { LimitHit } from "harnery/lib/usage/types";
import type * as React from "react";
import { BrandLogo } from "@/components/BrandLogo";
import { FormattedDateTime } from "@/components/FormattedDateTime";
import { Section } from "@/components/layout/Section";
import { Badge } from "@/components/ui/badge";
import { Tooltip } from "@/components/ui/tooltip";
import { AccountActiveAgents } from "@/components/usage/AccountActiveAgents";
import { InteractiveSparkline } from "@/components/usage/InteractiveSparkline";
import { cn } from "@/lib/cn";
import type {
  AccountUsage,
  RecentRate,
  ResetGrant,
  ToolStatus,
  UsageSource,
} from "@/lib/devtools-reader";
import { TONE, type Tone } from "@/lib/tone";
import type { ActiveAccountAgent } from "@/lib/usage-active-agents";
import { effectiveRatePerHour, formatBurnRate } from "@/lib/usage-burn-rate";

export const TOOL_LABELS: Record<ToolStatus["tool"], string> = {
  "claude-code": "Claude Code",
  codex: "Codex",
  cursor: "Cursor",
  antigravity: "Antigravity",
};

export const SOURCE_LABELS: Record<UsageSource, { label: string; hint: string }> = {
  direct: {
    label: "direct",
    hint: "Read from the vendor's usage endpoint with the account's own stored token.",
  },
  "oauth-refresh": {
    label: "OAuth refresh",
    hint: "Minted a short-lived in-memory access token via Google's non-rotating refresh token; nothing was written to disk.",
  },
  "agy-usage": {
    label: "agy usage",
    hint: "Read by Antigravity itself (agy usage) from a temporary copy of the account's sign-in.",
  },
  "codex-app-server": {
    label: "codex app-server",
    hint: "Read by Codex itself (codex app-server), which refreshes its own token.",
  },
  cliproxy: {
    label: "CLI Proxy",
    hint: "Read through the local CLI Proxy API server with the token it holds for this account.",
  },
  snapshot: {
    label: "snapshot",
    hint: "The last rate-limit snapshot a local Codex session wrote. It ages until the next turn.",
  },
};

// ---------------------------------------------------------------------------
// usage board: one row per account, showing what is LEFT so it reads at a glance
// ---------------------------------------------------------------------------

/** Board columns: 0 = short window (5-hour), 1 = weekly / monthly, 2-3 = other limits. */
export type Slot = 0 | 1 | 2 | 3;

export interface Meter {
  label: string;
  /** Percent of the allowance still available, 0-100, or null when unknown. */
  left: number | null;
  resetsAt: string | null;
  /** Full length of the window, for pace. Null when unknown. */
  durationMs: number | null;
  slot: Slot;
  /** Recent burn rate and trend points from the usage history, when recorded. */
  recent?: RecentRate;
}

export type PaceState = "under" | "on" | "over";

export interface Pace {
  /** Percent that would be left right now at an even burn across the window, when its length is known. */
  expectedLeft: number | null;
  state: PaceState;
  /** At the current burn rate, ms until the limit runs out, when that is before the reset. */
  runOutMs: number | null;
  /** `recent`: the rate over the history lookback; `average`: the average since the window opened. */
  basis: "recent" | "average";
  /** The lookback behind a recent rate. */
  lookbackMs: number | null;
}

export const MINUTE = 60_000;
export const HOUR = 3_600_000;
export const DAY = 24 * HOUR;
/** Points either side of an even burn that still count as "on pace". */
export const PACE_TOLERANCE = 5;

/**
 * Hue for a remaining percentage, sliding from red (0% left) through orange
 * and yellow to green (100% left), so a bar's colour shows how close it is to
 * running out rather than jumping at fixed thresholds.
 */
export function leftHue(left: number | null): number | null {
  return left == null ? null : 25 + 1.25 * Math.max(0, Math.min(100, left));
}

/** Inline style that feeds a hue to the `--h` custom property the classes below read. */
export function hueStyle(left: number | null): React.CSSProperties | undefined {
  return hueVar(leftHue(left));
}

/** Inline style for an explicit hue on the same oklch scale as `leftHue`. */
export function hueVar(h: number | null): React.CSSProperties | undefined {
  return h == null ? undefined : ({ "--h": h } as React.CSSProperties);
}
export const HUE_TEXT = "text-[oklch(0.52_0.15_var(--h))] dark:text-[oklch(0.8_0.14_var(--h))]";
export const HUE_BG = "bg-[oklch(0.72_0.17_var(--h))]";

export function windowName(window: string): string {
  if (window === "5h") return "5-hour";
  const w = window.replace(/\s*·\s*/g, " ");
  return w.charAt(0).toUpperCase() + w.slice(1);
}

/** Window length from its label: one definition shared with routing (`lib/usage/pools`). */
export const windowDuration = windowDurationMs;

export function toLeft(usedPercent: number | null): number | null {
  if (usedPercent == null) return null;
  return 100 - Math.max(0, Math.min(100, Math.round(usedPercent)));
}

/** Every limit an account reports, as remaining percentages placed in board columns. */
export function accountMeters(a: AccountUsage): Meter[] {
  const out: Meter[] = [];
  let extra: Slot = 2;
  const nextExtra = (): Slot => {
    const s = extra;
    if (extra < 3) extra = 3;
    return s;
  };
  for (const q of a.quota ?? []) {
    const durationMs = windowDuration(q.window);
    const scoped = q.window.includes("·");
    const slot: Slot =
      !scoped && durationMs != null && durationMs < DAY
        ? 0
        : /^weekly$/i.test(q.window)
          ? 1
          : nextExtra();
    out.push({
      label: windowName(q.window),
      left: toLeft(q.usedPercent),
      resetsAt: q.resetsAt,
      durationMs,
      slot,
      recent: q.recent,
    });
  }
  if (a.usage) {
    const u = a.usage;
    const reset = u.cycleEnd;
    const span =
      u.cycleStart && u.cycleEnd ? Date.parse(u.cycleEnd) - Date.parse(u.cycleStart) : NaN;
    const durationMs = Number.isFinite(span) && span > 0 ? span : 30 * DAY;
    if (u.totalPercentUsed != null)
      out.push({
        label: "Monthly",
        left: toLeft(u.totalPercentUsed),
        resetsAt: reset,
        durationMs,
        slot: 1,
        recent: u.recent?.total,
      });
    if (u.firstPartyPercentUsed != null)
      out.push({
        label: "Auto (Cursor models)",
        left: toLeft(u.firstPartyPercentUsed),
        resetsAt: reset,
        durationMs,
        slot: nextExtra(),
        recent: u.recent?.auto,
      });
    if (u.apiPercentUsed != null)
      out.push({
        label: "API (other models)",
        left: toLeft(u.apiPercentUsed),
        resetsAt: reset,
        durationMs,
        slot: nextExtra(),
        recent: u.recent?.api,
      });
  }
  return out;
}

/** Percent an even burn would leave now, or null when the window length is unknown. */
export function evenLeft(m: Meter, remainingMs: number): number | null {
  if (!m.durationMs || remainingMs > m.durationMs) return null;
  return 100 * (remainingMs / m.durationMs);
}

/**
 * Pace. With a recent rate from the usage history, compare it with the rate
 * that would last exactly until the reset (within 10% counts as on pace).
 * Without one, compare what is left with an even burn across the window; that
 * average is null when the window length or reset is unknown, or in the first
 * 3% of a window, where one burst of work would read as wildly over pace.
 */
export function paceOf(m: Meter, now: number): Pace | null {
  if (m.left == null || !m.resetsAt) return null;
  const remainingMs = Date.parse(m.resetsAt) - now;
  if (!Number.isFinite(remainingMs) || remainingMs <= 0) return null;
  const expectedLeft = evenLeft(m, remainingMs);
  const recentRate = m.recent?.ratePerHour;
  if (recentRate != null && m.recent) {
    const sustainable = m.left / (remainingMs / HOUR);
    const state: PaceState =
      recentRate <= 0 || recentRate < sustainable * 0.9
        ? "under"
        : recentRate > sustainable * 1.1
          ? "over"
          : "on";
    const runOut = recentRate > 0 && m.left > 0 ? (m.left / recentRate) * HOUR : null;
    return {
      expectedLeft,
      state,
      runOutMs: runOut != null && runOut < remainingMs ? runOut : null,
      basis: "recent",
      lookbackMs: m.recent.lookbackMs,
    };
  }
  if (expectedLeft == null || !m.durationMs) return null;
  const elapsed = 1 - remainingMs / m.durationMs;
  if (elapsed < 0.03) return null;
  const diff = m.left - expectedLeft;
  const state: PaceState = diff > PACE_TOLERANCE ? "under" : diff < -PACE_TOLERANCE ? "over" : "on";
  const used = 100 - m.left;
  const rate = used / (elapsed * m.durationMs);
  const runOut = rate > 0 && m.left > 0 ? m.left / rate : null;
  return {
    expectedLeft,
    state,
    runOutMs: runOut != null && runOut < remainingMs ? runOut : null,
    basis: "average",
    lookbackMs: null,
  };
}

// ---------------------------------------------------------------------------
// risk, pace gap, projection and time ticks
// ---------------------------------------------------------------------------

export type Severity = "normal" | "watch" | "warning" | "critical";

export const SEVERITY_RANK: Record<Severity, number> = {
  normal: 0,
  watch: 1,
  warning: 2,
  critical: 3,
};

/** Hue per tier on the `leftHue` scale: green, yellow, orange, red. */
export const SEVERITY_HUE: Record<Severity, number> = {
  normal: 150,
  watch: 95,
  warning: 60,
  critical: 25,
};

export interface Risk {
  severity: Severity;
  /**
   * Share (0-1) of the allowance meant for the rest of the window that was
   * already spent ahead of an even pace. Null when the window is unusable.
   */
  pressure: number | null;
  /** What set the tier: pace pressure, the near-empty floor, or plain percent used. */
  reason: "pace" | "capacity" | "percent";
}

function tierAt(value: number, watch: number, warning: number, critical: number): Severity {
  return value >= critical
    ? "critical"
    : value >= warning
      ? "warning"
      : value >= watch
        ? "watch"
        : "normal";
}

/** Milliseconds left in the meter's window, when its reset falls inside a known window. */
function windowRemaining(m: Meter, now: number): number | null {
  if (!m.resetsAt || !m.durationMs) return null;
  const remainingMs = Date.parse(m.resetsAt) - now;
  if (!Number.isFinite(remainingMs) || remainingMs <= 0 || remainingMs > m.durationMs) return null;
  return remainingMs;
}

/**
 * How at risk a limit is. The colour follows how much of the allowance for the
 * rest of the window was already spent ahead of an even pace (10% watch, 25%
 * warning, 50% critical), so a limit that is low only because its window is
 * nearly over stays calm. A near-empty floor applies regardless (95% used is
 * at least watch, 99% warning, 100% critical). Without a usable window, plain
 * percent used decides (50 / 75 / 90).
 */
export function riskOf(m: Meter, now: number): Risk | null {
  if (m.left == null) return null;
  const used = 100 - m.left;
  const floor = tierAt(used, 95, 99, 100);
  const remainingMs = windowRemaining(m, now);
  let severity: Severity;
  let pressure: number | null = null;
  let reason: Risk["reason"];
  if (remainingMs == null || !m.durationMs) {
    severity = tierAt(used, 50, 75, 90);
    reason = "percent";
  } else {
    const elapsed = 100 * (1 - remainingMs / m.durationMs);
    pressure = Math.max(0, (used - elapsed) / (100 - elapsed));
    severity = tierAt(pressure, 0.1, 0.25, 0.5);
    reason = "pace";
  }
  if (SEVERITY_RANK[floor] > SEVERITY_RANK[severity]) {
    severity = floor;
    reason = "capacity";
  }
  return { severity, pressure, reason };
}

/** One sentence on why a limit has its tier, for the hover text. */
export function riskReason(r: Risk, m: Meter): string {
  const tier = r.severity.charAt(0).toUpperCase() + r.severity.slice(1);
  if (r.reason === "capacity") return `${tier}: ${100 - (m.left ?? 0)}% of this limit is used.`;
  if (r.reason === "percent")
    return `${tier}: ${100 - (m.left ?? 0)}% used (no reset window to pace against).`;
  return `${tier}: ${Math.round((r.pressure ?? 0) * 100)}% of what is meant for the rest of this window was spent ahead of an even pace.`;
}

/**
 * How far what is left sits from an even pace, in window time: positive is
 * time to spare, negative is time over. Ten points in a 5-hour window is 30
 * minutes; in a weekly window it is 16h 48m. Null without a usable window.
 */
export function paceGap(m: Meter, now: number): number | null {
  const remainingMs = windowRemaining(m, now);
  if (remainingMs == null || m.left == null || !m.durationMs) return null;
  const expected = 100 * (remainingMs / m.durationMs);
  return ((m.left - expected) / 100) * m.durationMs;
}

/** Points either side of an even pace that read as "on pace" in the gap label. */
export const GAP_TOLERANCE_POINTS = 1;

/**
 * Percent of the limit projected to be left unused when it resets, at the
 * pace's rate. Only for day-or-longer windows, where unused allowance is lost
 * value; null when the limit is projected to run out first or no rate is known.
 */
export function unusedAtReset(m: Meter, pace: Pace | null, now: number): number | null {
  if (!pace || pace.runOutMs != null || m.left == null || !m.resetsAt) return null;
  if (!m.durationMs || m.durationMs < DAY) return null;
  const remainingMs = Date.parse(m.resetsAt) - now;
  if (!Number.isFinite(remainingMs) || remainingMs <= 0) return null;
  let ratePerMs: number;
  const recentRate = m.recent?.ratePerHour;
  if (pace.basis === "recent" && recentRate != null) {
    ratePerMs = Math.max(0, recentRate) / HOUR;
  } else {
    const elapsedMs = m.durationMs - remainingMs;
    if (elapsedMs <= 0) return null;
    ratePerMs = (100 - m.left) / elapsedMs;
  }
  return Math.max(0, Math.round(m.left - ratePerMs * remainingMs));
}

/** Projected unused share at or above which the board calls it out. */
export const UNUSED_CALLOUT = 10;

/**
 * Bar positions (percent from the left, matching the fill) of hour ticks for
 * windows under a day, day ticks up to about a week, and week ticks beyond,
 * counted back from the reset. Empty when the window is unknown or too short.
 */
export function timeTicks(durationMs: number | null): number[] {
  if (!durationMs) return [];
  const unit = durationMs < DAY ? HOUR : durationMs <= 8 * DAY ? DAY : 7 * DAY;
  const out: number[] = [];
  for (let k = 1; k * unit < durationMs && out.length < 40; k++) {
    const p = (100 * k * unit) / durationMs;
    if (p < 99.5) out.push(p);
  }
  return out;
}

/** "Based on your last 24 hours" / "Based on the average since this window started". */
export function paceBasis(p: Pace): string {
  if (p.basis === "average" || p.lookbackMs == null) {
    return "Based on the average since this window started.";
  }
  const ms = p.lookbackMs;
  const span =
    ms < 2 * HOUR
      ? `${Math.round(ms / MINUTE)} minutes`
      : ms < 2 * DAY
        ? `${Math.round(ms / HOUR)} hours`
        : `${Math.round(ms / DAY)} days`;
  return `Based on your last ${span}.`;
}

/** The limit that decides how much room an account has, for the "use next" pick. */
export function limitingMeter(meters: Meter[]): Meter | null {
  const known = meters.filter((m) => m.left != null);
  if (!known.length) return null;
  const isShort = (m: Meter) => m.durationMs != null && m.durationMs < DAY;
  const min = (ms: Meter[]) => ms.reduce((a, b) => ((b.left ?? 101) < (a.left ?? 101) ? b : a));
  const shortLow = known.filter((m) => isShort(m) && (m.left ?? 101) <= 10);
  if (shortLow.length) return min(shortLow);
  const long = known.filter((m) => !isShort(m));
  return min(long.length ? long : known);
}

export interface UseNextPick {
  left: number;
  /** "weekly", "monthly", "5-hour", … for the hint. */
  kind: string;
}

/**
 * Per tool with two or more signed-in accounts reporting usage, the account
 * with the most room: the lowest left across its day-or-longer limits, unless
 * a short limit is down to 10% or less. A tie goes to the later run-out.
 */
export function pickNextAccounts(tools: ToolStatus[], now: number): Map<string, UseNextPick> {
  const picks = new Map<string, UseNextPick>();
  for (const t of tools) {
    const scored = t.accounts
      .filter((a) => a.loggedIn)
      .map((a) => ({ a, m: limitingMeter(accountMeters(a)) }))
      .filter((x): x is { a: AccountUsage; m: Meter } => x.m != null);
    if (scored.length < 2) continue;
    const runOut = (m: Meter) => paceOf(m, now)?.runOutMs ?? Number.POSITIVE_INFINITY;
    const best = scored.reduce((a, b) => {
      const la = a.m.left ?? 0;
      const lb = b.m.left ?? 0;
      if (lb !== la) return lb > la ? b : a;
      return runOut(b.m) > runOut(a.m) ? b : a;
    });
    const left = best.m.left ?? 0;
    if (left <= 0) continue;
    const d = best.m.durationMs;
    const kind =
      d === 7 * DAY
        ? "weekly"
        : d != null && d >= 28 * DAY
          ? "monthly"
          : best.m.label.replace(/\s*\(.*\)/, "").toLowerCase();
    picks.set(`${t.tool}:${best.a.id}`, { left, kind });
  }
  return picks;
}

export const PACE_LABEL: Record<
  PaceState,
  { text: string; icon: string; tone: Tone; hint: string }
> = {
  under: {
    text: "under pace",
    icon: "▼",
    tone: "done",
    hint: "Using less than an even share of this window so far.",
  },
  on: {
    text: "on pace",
    icon: "●",
    tone: "neutral",
    hint: "Using about an even share of this window.",
  },
  over: {
    text: "over pace",
    icon: "▲",
    tone: "warn",
    hint: "Using more than an even share of this window so far.",
  },
};

export const BOARD_GRID =
  "md:grid-cols-[minmax(14rem,19rem)_7.5rem_repeat(4,minmax(0,1fr))] md:items-center";

/**
 * Active usage-limit hits recorded for one account: by its id, or by a
 * `<tool>:dir:<path>` key whose folder holds one of the account's stores.
 */
export function accountLimitHits(
  tool: ToolStatus["tool"],
  a: AccountUsage,
  hits: readonly LimitHit[],
): LimitHit[] {
  const dirPrefix = `${tool}:dir:`;
  return hits.filter((h) => {
    if (h.tool !== tool) return false;
    if (h.accountId === a.id) return true;
    if (!h.accountId.startsWith(dirPrefix)) return false;
    const dir = h.accountId.slice(dirPrefix.length).replace(/\/+$/, "");
    return a.stores.some((s) => s.path === dir || s.path.startsWith(`${dir}/`));
  });
}

/** Badge text and hint for one limit hit. */
export function limitHitLabel(hit: LimitHit, now: number): { label: string; hint: string } {
  const pool = LIMIT_POOL_LABELS[hit.pool];
  const reset = new Date(limitHitResetMs(hit)).toISOString();
  const scope = hit.pool === "account" ? "the whole account" : `the ${pool} pool`;
  const when = hit.resetEstimated
    ? `The reply named no reset time, so it is assumed to clear ${relLabel(reset, now)}.`
    : `It clears ${relLabel(reset, now)}.`;
  return {
    label: `limit hit · ${pool} · ${resetLabel(reset, now)}`,
    hint: `A launch by ${hit.source} hit the usage limit on ${scope} ${relLabel(hit.hitAt, now)}. ${when}${hit.summary ? ` Reply: ${hit.summary}` : ""}`,
  };
}

/** Rich hover tooltip for a limit-hit badge, with formatted hit and reset datetimes. */
export function LimitHitTooltip({ hit, now }: { hit: LimitHit; now: number }) {
  const pool = LIMIT_POOL_LABELS[hit.pool];
  const reset = new Date(limitHitResetMs(hit)).toISOString();
  const scope = hit.pool === "account" ? "the whole account" : `the ${pool} pool`;
  return (
    <div className="space-y-0.5">
      <div>
        {`A launch by ${hit.source} hit the usage limit on ${scope} (`}
        <FormattedDateTime iso={hit.hitAt} />
        {`, ${relLabel(hit.hitAt, now)}).`}
      </div>
      <div className="opacity-80">
        {hit.resetEstimated
          ? "The reply named no reset time, so it is assumed to clear "
          : "Clears "}
        <FormattedDateTime iso={reset} />
        {` (${relLabel(reset, now)}).`}
      </div>
      {hit.summary ? <div className="opacity-80">{`Reply: ${hit.summary}`}</div> : null}
    </div>
  );
}

export function UsageBoard({
  tools,
  now,
  limitHits = [],
  activeAgentsByAccount = {},
}: {
  tools: ToolStatus[];
  now: number;
  /** Active usage-limit hits from the shared record. */
  limitHits?: readonly LimitHit[];
  /** Live agents attributed per `${tool}:${account.id}` key. */
  activeAgentsByAccount?: Record<string, ActiveAccountAgent[]>;
}) {
  const rows = tools.flatMap((t) => t.accounts.map((a) => ({ tool: t.tool, account: a })));
  if (!rows.length) return null;
  const picks = pickNextAccounts(tools, now);
  return (
    <Section
      title="Usage left"
      hint="What each account has left. The big number is the limit most at risk right now. Colour shows risk: how much of the allowance for the rest of the window was already spent early. The thin mark on each bar is where an even pace would be; the faint ticks are hours, days or weeks back from the reset."
    >
      <div className="overflow-hidden rounded-lg border border-border bg-card">
        <div
          className={cn(
            "hidden gap-x-5 border-b border-l-4 border-border border-l-transparent bg-muted/40 px-4 py-1.5 text-[11px] font-medium uppercase tracking-wide text-muted-foreground md:grid",
            BOARD_GRID,
          )}
        >
          <div>Account</div>
          <div>Tightest</div>
          <div>5-hour</div>
          <div>Weekly · monthly</div>
          <div className="col-span-2">Other limits</div>
        </div>
        {rows.map(({ tool, account }) => {
          const rowKey = `${tool}:${account.id}`;
          return (
            <UsageRow
              key={rowKey}
              tool={tool}
              account={account}
              now={now}
              pick={picks.get(rowKey) ?? null}
              limitHits={accountLimitHits(tool, account, limitHits)}
              activeAgents={activeAgentsByAccount[rowKey]}
            />
          );
        })}
      </div>
    </Section>
  );
}

export function UsageRow({
  tool,
  account: a,
  now,
  pick,
  limitHits = [],
  activeAgents,
}: {
  tool: ToolStatus["tool"];
  account: AccountUsage;
  now: number;
  pick: UseNextPick | null;
  /** Active usage-limit hits for this account. */
  limitHits?: readonly LimitHit[];
  /** Live agents attributed to this account. */
  activeAgents?: readonly ActiveAccountAgent[];
}) {
  const meters = accountMeters(a);
  const known = meters.filter((m) => m.left != null);
  const tightest = mostAtRisk(known, now);
  const tightRisk = tightest ? riskOf(tightest, now) : null;
  const tightHue = tightRisk ? SEVERITY_HUE[tightRisk.severity] : null;
  const source = a.source ? SOURCE_LABELS[a.source] : null;
  const bySlot = new Map(meters.map((m) => [m.slot, m] as const));
  const signedOut = !a.loggedIn && !known.length;
  const accountLabel = a.email ?? a.id.replace(/^[^:]+:/, "");
  return (
    <div
      className={cn(
        "grid grid-cols-2 gap-x-5 gap-y-3 border-b border-l-4 border-border px-4 py-3 last:border-b-0",
        BOARD_GRID,
        signedOut ? TONE.danger.accentBorder : tightest ? "" : TONE.neutral.accentBorder,
      )}
      style={tightHue != null ? { borderLeftColor: `oklch(0.72 0.17 ${tightHue})` } : undefined}
    >
      <div className="col-span-2 flex min-w-0 items-center gap-3 md:col-span-1">
        <BrandLogo brand={tool} className="size-6 shrink-0" />
        <div className="min-w-0">
          <div className="flex items-center gap-1.5 text-[11px] font-medium uppercase tracking-wide text-muted-foreground">
            <span className="truncate">
              {TOOL_LABELS[tool]}
              {a.plan ? ` · ${titleize(a.plan)}` : ""}
            </span>
            {pick ? (
              <Badge
                tone="act"
                title={`Most room of your ${TOOL_LABELS[tool]} accounts: ${pick.left}% left on its tightest ${pick.kind} limit.`}
              >
                use next
              </Badge>
            ) : null}
          </div>
          <div className="truncate font-medium">{accountLabel}</div>
          <AccountChips tool={tool} account={a} activeAgents={activeAgents} />
          {limitHits.length ? (
            <div className="mt-1 flex flex-wrap gap-1">
              {limitHits.map((h) => {
                const { label } = limitHitLabel(h, now);
                return (
                  <Badge
                    key={`${h.pool}:${h.hitAt}`}
                    tone="warn"
                    title={<LimitHitTooltip hit={h} now={now} />}
                  >
                    {label}
                  </Badge>
                );
              })}
            </div>
          ) : null}
          {a.stale || (source && a.source !== "direct") ? (
            <div className="mt-1">
              <Badge tone={a.stale ? "warn" : "accent"} title={source?.hint}>
                {a.stale ? `${source?.label ?? "snapshot"} · stale` : `via ${source?.label}`}
              </Badge>
            </div>
          ) : null}
        </div>
      </div>

      <div className="col-span-2 md:col-span-1">
        {tightest ? (
          <div style={hueVar(tightHue)}>
            <div className={cn("text-3xl font-semibold leading-none tabular-nums", HUE_TEXT)}>
              {tightest.left}%
            </div>
            <div className="mt-1 text-xs text-muted-foreground">
              left · {tightest.label.replace(/\s*\(.*\)/, "").toLowerCase()}
              {tightRisk && SEVERITY_RANK[tightRisk.severity] >= SEVERITY_RANK.warning ? (
                <SeverityLabel severity={tightRisk.severity} className="ml-1.5" />
              ) : null}
            </div>
            <PaceTag meter={tightest} now={now} className="mt-0.5" stacked />
          </div>
        ) : (
          <div className={cn("text-sm font-medium", TONE[signedOut ? "danger" : "neutral"].text)}>
            {signedOut ? "signed out" : "no usage data"}
          </div>
        )}
      </div>

      {([0, 1, 2, 3] as const).map((slot) => {
        const m = bySlot.get(slot);
        return m ? (
          <LeftMeter key={slot} meter={m} now={now} accountLabel={accountLabel} />
        ) : (
          <div key={slot} className="hidden md:block" aria-hidden />
        );
      })}
    </div>
  );
}

/** The known meter most at risk: highest tier first, then least left. */
export function mostAtRisk(meters: Meter[], now: number): Meter | null {
  let best: { m: Meter; rank: number } | null = null;
  for (const m of meters) {
    if (m.left == null) continue;
    const rank = SEVERITY_RANK[riskOf(m, now)?.severity ?? "normal"];
    if (
      !best ||
      rank > best.rank ||
      (rank === best.rank && (m.left ?? 101) < (best.m.left ?? 101))
    ) {
      best = { m, rank };
    }
  }
  return best?.m ?? null;
}

export function SeverityLabel({ severity, className }: { severity: Severity; className?: string }) {
  return (
    <span
      className={cn("text-[11px] font-semibold", HUE_TEXT, className)}
      style={hueVar(SEVERITY_HUE[severity])}
    >
      {severity.charAt(0).toUpperCase() + severity.slice(1)}
    </span>
  );
}

/** Projected ISO instant when a limit runs out at the current rate, or null. */
export function runOutIso(pace: Pace | null, now: number): string | null {
  if (pace?.runOutMs == null || !Number.isFinite(pace.runOutMs) || pace.runOutMs < 0) return null;
  return new Date(now + pace.runOutMs).toISOString();
}

/**
 * ISO instant when an even pace across the window matches the current remaining
 * level (`now - paceGap`). In the future when over pace (when an even pace
 * catches up); in the past when under pace (when an even pace was here).
 */
export function evenPaceIso(m: Meter, now: number): string | null {
  const gap = paceGap(m, now);
  if (gap == null || !Number.isFinite(gap)) return null;
  return new Date(now - gap).toISOString();
}

/**
 * Relative reset label ("resets in 3h 21m" / "last window 2mo ago") with a
 * hover tooltip showing the exact formatted reset datetime.
 */
export function ResetTimestamp({
  resetsAt,
  now,
  className,
}: {
  resetsAt: string;
  now: number;
  className?: string;
}) {
  const text = resetLabel(resetsAt, now);
  const ms = Date.parse(resetsAt);
  if (!Number.isFinite(ms)) return <span className={className}>{text}</span>;
  return (
    <Tooltip
      side="top"
      triggerClassName="inline"
      content={
        <div>
          {ms >= now ? "Resets " : "Last window ended "}
          <FormattedDateTime iso={resetsAt} />
        </div>
      }
    >
      <span className={cn("cursor-help", className)}>{text}</span>
    </Tooltip>
  );
}

/**
 * The pace line under a limit: how far it sits from an even pace in window
 * time, then either when it runs out at the current rate or how much is on
 * track to go unused at the reset.
 */
export function PaceTag({
  meter: m,
  now,
  className,
  stacked,
}: {
  meter: Meter;
  now: number;
  className?: string;
  stacked?: boolean;
}) {
  const gap = paceGap(m, now);
  const pace = paceOf(m, now);
  const risk = riskOf(m, now);
  if (gap == null && !pace) return null;
  const unused = unusedAtReset(m, pace, now);
  const points = gap != null && m.durationMs ? (100 * gap) / m.durationMs : 0;
  const onPace = gap != null && Math.abs(points) < GAP_TOLERANCE_POINTS;
  const over = gap != null && !onPace && gap < 0;
  const gapText =
    gap == null
      ? null
      : onPace
        ? "● on pace"
        : over
          ? `▲ ${humanizeDuration(-gap)} over pace`
          : `▼ ${humanizeDuration(gap)} to spare`;
  // A small overage on a calm limit stays quiet; amber is for a real gap or any risk tier.
  const overTone =
    risk?.severity === "critical"
      ? TONE.danger.text
      : risk?.severity !== "normal" || Math.abs(points) >= PACE_TOLERANCE
        ? TONE.warn.text
        : "text-muted-foreground";
  const gapTone = onPace || gap == null ? TONE.neutral.text : over ? overTone : TONE.act.text;
  const runOutAt = runOutIso(pace, now);
  const burnRate = effectiveRatePerHour(m, now);
  const gapEl = gapText ? (
    <Tooltip
      side="top"
      triggerClassName="inline"
      content={<PaceExplanation meter={m} now={now} gap={gap} pace={pace} unused={unused} />}
    >
      <span className={cn("cursor-help", gapTone)}>{gapText}</span>
    </Tooltip>
  ) : null;
  const tailEl =
    pace?.runOutMs != null && runOutAt ? (
      <Tooltip
        side="top"
        triggerClassName="inline"
        content={
          <div className="space-y-0.5">
            <div>
              {"Runs out around "}
              <FormattedDateTime iso={runOutAt} />
            </div>
            {burnRate ? (
              <div className="opacity-80 tabular-nums">
                {`Burn rate: ${formatBurnRate(burnRate.ratePerHour, m.durationMs)} (${burnRate.basis})`}
              </div>
            ) : null}
            <div className="opacity-80">
              {`At this rate, ~${humanizeDuration(pace.runOutMs)} left before it resets. ${paceBasis(pace)}`}
            </div>
            {m.resetsAt ? (
              <div className="opacity-80">
                {"Resets "}
                <FormattedDateTime iso={m.resetsAt} />
              </div>
            ) : null}
          </div>
        }
      >
        <span className={cn("cursor-help", TONE.danger.text)}>
          {`out in ~${humanizeDuration(pace.runOutMs)}`}
          {pace.basis === "recent" ? (
            <span className="font-normal text-muted-foreground"> (recent)</span>
          ) : null}
        </span>
      </Tooltip>
    ) : unused != null && unused >= UNUSED_CALLOUT ? (
      <Tooltip
        side="top"
        triggerClassName="inline"
        content={
          <div className="space-y-0.5">
            <div>{`About ${unused}% projected unused at reset`}</div>
            {m.resetsAt ? (
              <div className="opacity-80">
                {"Resets "}
                <FormattedDateTime iso={m.resetsAt} />
              </div>
            ) : null}
            {pace ? <div className="opacity-80">{paceBasis(pace)}</div> : null}
          </div>
        }
      >
        <span className="cursor-help font-normal text-muted-foreground">
          {`~${unused}% unused at reset`}
        </span>
      </Tooltip>
    ) : null;
  if (!gapEl && !tailEl) return null;
  if (stacked) {
    return (
      <div className={cn("text-[11px] font-medium", className)}>
        {gapEl ? <div>{gapEl}</div> : null}
        {tailEl ? <div>{tailEl}</div> : null}
      </div>
    );
  }
  return (
    <div className={cn("text-[11px] font-medium", className)}>
      {gapEl}
      {gapEl && tailEl ? <span className="font-normal text-muted-foreground"> · </span> : null}
      {tailEl}
    </div>
  );
}

/** Hover text for a limit: amount left, the even-pace comparison, risk, rate and reset. */
export function PaceExplanation({
  meter: m,
  now,
  gap,
  pace,
  unused,
}: {
  meter: Meter;
  now: number;
  gap: number | null;
  pace: Pace | null;
  unused: number | null;
}) {
  const risk = riskOf(m, now);
  const remainingMs = m.resetsAt ? Date.parse(m.resetsAt) - now : NaN;
  const expected =
    m.durationMs && Number.isFinite(remainingMs) && remainingMs > 0
      ? evenLeft(m, remainingMs)
      : null;
  const points = gap != null && m.durationMs ? Math.round((100 * gap) / m.durationMs) : null;
  const evenAt = evenPaceIso(m, now);
  const runOutAt = runOutIso(pace, now);
  const burnRate = effectiveRatePerHour(m, now);
  return (
    <div className="space-y-0.5">
      <div>
        {m.left != null ? `${m.left}% of the ${m.label.toLowerCase()} limit left` : "unknown"}
      </div>
      {burnRate ? (
        <div className="opacity-80 tabular-nums">
          {`Burn rate: ${formatBurnRate(burnRate.ratePerHour, m.durationMs)} (${burnRate.basis})`}
        </div>
      ) : null}
      {expected != null ? (
        <div className="opacity-80">
          {`An even pace would leave ${Math.round(expected)}% now (the thin mark)`}
          {points != null && points !== 0 && gap != null ? (
            <>
              {`, so this is ${Math.abs(points)} points ${points > 0 ? "ahead" : "behind"}: about ${humanizeDuration(Math.abs(gap))} of this window.`}
              {evenAt ? (
                <>
                  {gap < 0 ? " Even pace catches up " : " Even pace was here "}
                  <FormattedDateTime iso={evenAt} />.
                </>
              ) : null}
            </>
          ) : (
            "."
          )}
        </div>
      ) : null}
      {risk && risk.severity !== "normal" ? (
        <div className="opacity-80">{riskReason(risk, m)}</div>
      ) : null}
      {pace?.runOutMs != null && runOutAt ? (
        <div className="opacity-80">
          {"At this rate it runs out around "}
          <FormattedDateTime iso={runOutAt} />
          {` (in about ${humanizeDuration(pace.runOutMs)}), before it resets. ${paceBasis(pace)}`}
        </div>
      ) : unused != null && unused >= UNUSED_CALLOUT && pace ? (
        <div className="opacity-80">
          {`At this rate about ${unused}% will still be unused when it resets. ${paceBasis(pace)}`}
        </div>
      ) : null}
      {m.resetsAt ? (
        <div className="opacity-80">
          {Number.isFinite(remainingMs) && remainingMs < 0 ? "Last window ended " : "Resets "}
          <FormattedDateTime iso={m.resetsAt} />
        </div>
      ) : null}
    </div>
  );
}

export function LeftMeter({
  meter: m,
  now,
  accountLabel = "",
}: {
  meter: Meter;
  now: number;
  accountLabel?: string;
}) {
  const gap = paceGap(m, now);
  const pace = paceOf(m, now);
  const risk = riskOf(m, now);
  const hue = risk ? SEVERITY_HUE[risk.severity] : null;
  const ticks = m.resetsAt ? timeTicks(m.durationMs) : [];
  const unused = unusedAtReset(m, pace, now);
  const runOutAt = runOutIso(pace, now);
  const explanation = <PaceExplanation meter={m} now={now} gap={gap} pace={pace} unused={unused} />;
  return (
    <div className="w-full" style={hueVar(hue)}>
      <div className="flex items-center justify-between gap-2 text-xs">
        <Tooltip
          side="top"
          triggerClassName="flex min-w-0 flex-1 items-baseline gap-1.5"
          content={explanation}
        >
          <span className="flex min-w-0 cursor-help items-baseline gap-1.5">
            <span className="truncate text-muted-foreground">{m.label}</span>
            {risk && SEVERITY_RANK[risk.severity] >= SEVERITY_RANK.warning ? (
              <SeverityLabel severity={risk.severity} />
            ) : null}
          </span>
        </Tooltip>
        <span className="flex shrink-0 items-center gap-1.5">
          {m.recent ? (
            <InteractiveSparkline
              accountLabel={accountLabel}
              meterLabel={m.label}
              left={m.left}
              resetsAt={m.resetsAt}
              durationMs={m.durationMs}
              points={m.recent.points}
              ratePerHour={m.recent.ratePerHour}
              lookbackMs={m.recent.lookbackMs}
              now={now}
              hue={hue}
              runOutAt={runOutAt}
              unusedPct={unused != null && unused >= UNUSED_CALLOUT ? unused : null}
            />
          ) : null}
          <Tooltip side="top" triggerClassName="inline-flex" content={explanation}>
            <span
              className={cn(
                "cursor-help font-semibold tabular-nums",
                m.left != null ? HUE_TEXT : "",
              )}
            >
              {m.left != null ? `${m.left}%` : "?"}
            </span>
          </Tooltip>
        </span>
      </div>
      <Tooltip side="top" triggerClassName="block w-full" content={explanation}>
        <div className="relative mt-1.5 h-2 w-full cursor-help rounded-full bg-muted">
          <div
            className={cn("h-full rounded-full", m.left != null ? HUE_BG : TONE.neutral.dot)}
            style={{ width: `${m.left ?? 0}%` }}
          />
          {ticks.map((p) => (
            <div
              key={p}
              className="absolute inset-y-0 w-px bg-background/70"
              style={{ left: `${p}%` }}
              aria-hidden
            />
          ))}
          {gap != null && pace?.expectedLeft != null ? (
            <div
              className="absolute -top-1 h-4 w-0.5 -translate-x-1/2 rounded-full bg-foreground/80"
              style={{ left: `${pace.expectedLeft}%` }}
              aria-hidden
            />
          ) : null}
        </div>
      </Tooltip>
      <div className="mt-1 flex flex-wrap items-baseline gap-x-1.5 text-[11px] text-muted-foreground">
        <PaceTag meter={m} now={now} />
        {m.resetsAt ? <ResetTimestamp resetsAt={m.resetsAt} now={now} /> : null}
      </div>
    </div>
  );
}

/** Remaining-percent trend over the recent lookback: a tiny line, no fill. Needs 3+ points. */
export function Sparkline({ points }: { points: Array<[number, number]> }) {
  if (points.length < 3) return null;
  const W = 56;
  const H = 14;
  const P = 1.5;
  const t0 = points[0]?.[0] ?? 0;
  const span = (points[points.length - 1]?.[0] ?? t0) - t0 || 1;
  const vals = points.map(([, used]) => 100 - used);
  let lo = Math.min(...vals);
  let hi = Math.max(...vals);
  // A floor on the vertical range, so a one-point wobble stays a near-flat line.
  if (hi - lo < 4) {
    const mid = (hi + lo) / 2;
    lo = mid - 2;
    hi = mid + 2;
  }
  const d = points
    .map(([t, used]) => {
      const x = P + ((t - t0) / span) * (W - 2 * P);
      const y = P + (1 - (100 - used - lo) / (hi - lo)) * (H - 2 * P);
      return `${x.toFixed(1)},${y.toFixed(1)}`;
    })
    .join(" ");
  return (
    <svg
      width={W}
      height={H}
      viewBox={`0 0 ${W} ${H}`}
      className="shrink-0 text-muted-foreground"
      aria-hidden="true"
    >
      <polyline
        points={d}
        fill="none"
        stroke="currentColor"
        strokeWidth={1.25}
        strokeLinejoin="round"
        strokeLinecap="round"
      />
    </svg>
  );
}

export const CHIP =
  "inline-flex cursor-help items-center gap-1 whitespace-nowrap rounded-full border px-1.5 py-px text-[11px] font-medium";

/** What a reset kind does, for its hover hint. */
export const RESET_KIND_HINT: Record<ResetGrant["kind"], string> = {
  full: "Clears the 5-hour and weekly limits.",
  fable: "Refills the 5-hour limit and gives back what Fable used on the weekly limit.",
};

/** Available resets grouped by kind, soonest expiry first within each. */
export function groupResets(resets: ResetGrant[]) {
  const kinds: ResetGrant["kind"][] = ["full", "fable"];
  return kinds
    .map((kind) => {
      const grants = resets
        .filter((g) => g.kind === kind && g.left > 0)
        .sort((a, b) => (a.expiresAt ?? "9").localeCompare(b.expiresAt ?? "9"));
      const expiries = new Set(grants.map((g) => g.expiresAt?.slice(0, 10) ?? null));
      return {
        kind,
        grants,
        count: grants.reduce((n, g) => n + g.left, 0),
        soonest: grants[0]?.expiresAt ?? null,
        severalDates: expiries.size > 1,
      };
    })
    .filter((g) => g.count > 0);
}

/** Resets, credits, active sessions and extra-usage spend under the account's email on the board. */
export function AccountChips({
  tool,
  account: a,
  activeAgents,
}: {
  tool: ToolStatus["tool"];
  account: AccountUsage;
  activeAgents?: readonly ActiveAccountAgent[];
}) {
  const groups = groupResets(a.resets ?? []);
  const credits =
    a.credits?.hasCredits && (a.credits.unlimited || (a.credits.balance ?? 0) > 0)
      ? a.credits
      : null;
  const spend = tool === "claude-code" && a.spend?.limitCents != null ? a.spend : null;
  if (!groups.length && !credits && !spend && !activeAgents?.length) return null;
  return (
    <div className="mt-1 flex flex-wrap gap-1">
      <AccountActiveAgents agents={activeAgents} />
      {groups.map((g) => (
        <Tooltip
          key={g.kind}
          side="top"
          content={
            <div className="space-y-0.5">
              {g.grants.map((r) => (
                <div key={`${r.label}:${r.expiresAt ?? ""}`}>
                  {r.left > 1 ? `${r.left}× ` : ""}
                  {r.label}
                  {r.expiresAt ? (
                    <span className="opacity-80">
                      {" · expires "}
                      <FormattedDateTime iso={r.expiresAt} />
                    </span>
                  ) : null}
                  {r.usableNow === false ? (
                    <span className="opacity-80">
                      {` · not usable yet${r.unavailableReason ? ` (${r.unavailableReason.replace(/_/g, " ")})` : ""}`}
                    </span>
                  ) : null}
                </div>
              ))}
              <div className="opacity-80">{RESET_KIND_HINT[g.kind]}</div>
            </div>
          }
        >
          <span className={cn(CHIP, TONE.accent.pill)}>
            {`↻ ${g.count} ${g.kind === "fable" ? "Fable" : "full"} reset${g.count === 1 ? "" : "s"}`}
            {g.soonest ? (
              <>
                {g.severalDates ? " · next exp " : " · exp "}
                <FormattedDateTime iso={g.soonest} template="MMM D" />
              </>
            ) : null}
          </span>
        </Tooltip>
      ))}
      {credits ? (
        <Tooltip side="top" content="Codex credits available beyond the plan's windows.">
          <span className={cn(CHIP, TONE.neutral.pill)}>
            {credits.unlimited
              ? "unlimited credits"
              : `${fmtCompact(credits.balance ?? 0)} credits`}
          </span>
        </Tooltip>
      ) : null}
      {spend ? (
        <Tooltip
          side="top"
          content="Extra usage spent this cycle, against your cap. Billed only after the plan's limits run out."
        >
          <span className={cn(CHIP, TONE.neutral.pill)}>
            {`extra ${fmtUsd(spend.usedCents ?? 0)} / ${fmtUsd(spend.limitCents ?? 0)}`}
          </span>
        </Tooltip>
      ) : null}
    </div>
  );
}

// ---------------------------------------------------------------------------
// formatting helpers
// ---------------------------------------------------------------------------

/** Cents → "$X.XX". */
export function fmtUsd(cents: number): string {
  return `$${(cents / 100).toFixed(2)}`;
}

/** Compact large counts for a narrow card: 4_929_355 → "4.9M", 1.38e10 → "13.8B". */
export function fmtCompact(n: number): string {
  const abs = Math.abs(n);
  if (abs >= 1e9) return `${(n / 1e9).toFixed(1)}B`;
  if (abs >= 1e6) return `${(n / 1e6).toFixed(1)}M`;
  if (abs >= 1e3) return `${(n / 1e3).toFixed(1)}K`;
  return n.toLocaleString();
}

/**
 * Turn a machine token into a human label: strip a leading "default_", split on
 * underscores, title-case each word, and render a "5x"-style multiplier as "5×".
 * e.g. "pro_plus" → "Pro Plus", "default_claude_max_5x" → "Claude Max 5×".
 */
export function titleize(raw: string): string {
  return raw
    .replace(/^default_/, "")
    .split(/[_\s]+/)
    .filter(Boolean)
    .map((w) => {
      const mult = w.match(/^(\d+)x$/i);
      if (mult) return `${mult[1]}×`;
      return w.charAt(0).toUpperCase() + w.slice(1);
    })
    .join(" ");
}

/** "in 5h 24m" for a future instant, "2mo ago" for a past one. */
export function relLabel(iso: string, now: number): string {
  const diff = Date.parse(iso) - now;
  if (Number.isNaN(diff)) return iso;
  const human = humanizeDuration(Math.abs(diff));
  return diff >= 0 ? `in ${human}` : `${human} ago`;
}

/** Token expiry: "in 7h 32m" while valid, "expired 5d ago" once past. */
export function expiryLabel(iso: string, now: number): string {
  const diff = Date.parse(iso) - now;
  if (Number.isNaN(diff)) return iso;
  const human = humanizeDuration(Math.abs(diff));
  return diff >= 0 ? `in ${human}` : `expired ${human} ago`;
}

/** Quota reset: "resets in 3h" while live, "last window 2mo ago" when the snapshot is old. */
export function resetLabel(iso: string, now: number): string {
  const diff = Date.parse(iso) - now;
  if (Number.isNaN(diff)) return `resets ${iso}`;
  const human = humanizeDuration(Math.abs(diff));
  return diff >= 0 ? `resets in ${human}` : `last window ${human} ago`;
}

/** Compact duration: two units under a day (5h 24m), one unit above (3d, 2mo, 1y). */
export function humanizeDuration(ms: number): string {
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  const rm = m % 60;
  if (h < 24) return rm ? `${h}h ${rm}m` : `${h}h`;
  const d = Math.floor(h / 24);
  const rh = h % 24;
  if (d < 30) return rh ? `${d}d ${rh}h` : `${d}d`;
  const mo = Math.floor(d / 30);
  if (mo < 12) return `${mo}mo`;
  return `${Math.floor(mo / 12)}y`;
}
