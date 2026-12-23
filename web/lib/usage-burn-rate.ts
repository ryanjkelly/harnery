/**
 * Pure burn-rate and sparkline-scrubbing helpers shared by server-rendered
 * UsageBoard explanations and the client InteractiveSparkline component.
 */

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

/**
 * Effective burn rate in percent-per-hour for a meter. Prefers the recent
 * history rate when finite; otherwise falls back to the window average once at
 * least 3% of the window has elapsed.
 */
export function effectiveRatePerHour(
  meter: {
    left: number | null;
    resetsAt: string | null;
    durationMs: number | null;
    recent?: { ratePerHour: number | null };
  },
  now: number,
): { ratePerHour: number; basis: "recent" | "average" } | null {
  const recentRate = meter.recent?.ratePerHour;
  if (recentRate != null && Number.isFinite(recentRate)) {
    return { ratePerHour: Math.max(0, recentRate), basis: "recent" };
  }
  if (meter.left != null && meter.resetsAt && meter.durationMs && meter.durationMs > 0) {
    const remainingMs = Date.parse(meter.resetsAt) - now;
    if (!Number.isFinite(remainingMs) || remainingMs <= 0) return null;
    const elapsedMs = meter.durationMs - remainingMs;
    if (elapsedMs / meter.durationMs >= 0.03) {
      return {
        ratePerHour: Math.max(0, (100 - meter.left) / (elapsedMs / HOUR)),
        basis: "average",
      };
    }
  }
  return null;
}

/**
 * Format a burn rate in %/hr, adding an approximate %/day hint for slow burn
 * rates on day-or-longer windows.
 */
export function formatBurnRate(ratePerHour: number, durationMs: number | null): string {
  if (!Number.isFinite(ratePerHour) || ratePerHour < 0.005) {
    return "0%/hr";
  }
  const value =
    ratePerHour >= 1 ? ratePerHour.toFixed(1).replace(/\.0$/, "") : ratePerHour.toFixed(2);
  const base = `${value}%/hr`;
  if (durationMs != null && durationMs >= DAY && ratePerHour > 0 && ratePerHour < 5) {
    return `${base} (~${Math.round(ratePerHour * 24)}%/day)`;
  }
  return base;
}

/**
 * Map a normalized X-fraction `[0, 1]` onto `[t0, tLast]` and return the index
 * of the sample closest in time (`0` for 1 point, `-1` when empty).
 */
export function nearestSampleIndex(
  points: ReadonlyArray<[number, number]>,
  fractionX: number,
): number {
  if (points.length === 0) return -1;
  if (points.length === 1) return 0;
  const clamped = Math.max(0, Math.min(1, Number.isFinite(fractionX) ? fractionX : 0));
  const t0 = points[0][0];
  const tLast = points[points.length - 1][0];
  const targetT = t0 + clamped * (tLast - t0);
  let bestIdx = 0;
  let bestDist = Math.abs(points[0][0] - targetT);
  for (let i = 1; i < points.length; i++) {
    const dist = Math.abs(points[i][0] - targetT);
    if (dist < bestDist) {
      bestDist = dist;
      bestIdx = i;
    }
  }
  return bestIdx;
}
