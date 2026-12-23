"use client";

import * as React from "react";
import { createPortal } from "react-dom";
import { FormattedDateTime } from "@/components/FormattedDateTime";
import { Dialog, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { cn } from "@/lib/cn";
import { TONE } from "@/lib/tone";

const MINUTE = 60_000;
const HOUR = 3_600_000;
const DAY = 24 * HOUR;

const HUE_TEXT = "text-[oklch(0.52_0.15_var(--h))] dark:text-[oklch(0.8_0.14_var(--h))]";

function hueVar(h: number | null): React.CSSProperties | undefined {
  return h == null ? undefined : ({ "--h": h } as React.CSSProperties);
}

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

function formatLookback(ms: number): string {
  if (ms < 2 * HOUR) return `${Math.max(1, Math.round(ms / MINUTE))}m`;
  if (ms < 2 * DAY) return `${Math.round(ms / HOUR)}h`;
  return `${Math.round(ms / DAY)}d`;
}

export interface InteractiveSparklineProps {
  accountLabel: string;
  meterLabel: string;
  left: number | null;
  resetsAt: string | null;
  durationMs: number | null;
  points: Array<[number, number]>;
  ratePerHour: number | null;
  lookbackMs: number | null;
  now: number;
  hue: number | null;
  runOutAt: string | null;
  unusedPct: number | null;
}

interface AnchorRect {
  centerX: number;
  top: number;
  bottom: number;
}

const SPARK_W = 56;
const SPARK_H = 14;
const SPARK_PAD = 1.5;

const CHART_W = 560;
const CHART_H = 200;
const PAD_LEFT = 42;
const PAD_RIGHT = 16;
const PAD_TOP = 14;
const PAD_BOTTOM = 24;
const PLOT_W = CHART_W - PAD_LEFT - PAD_RIGHT;
const PLOT_H = CHART_H - PAD_TOP - PAD_BOTTOM;
const Y_TICKS = [0, 25, 50, 75, 100] as const;

/**
 * Expanded burn-history chart body rendered inside the InteractiveSparkline
 * modal dialog. Exported for direct testing as well.
 */
export function BurnHistoryChart({
  accountLabel,
  meterLabel,
  left,
  resetsAt,
  durationMs,
  points,
  ratePerHour,
  lookbackMs,
  now,
  hue,
  runOutAt,
  unusedPct,
}: InteractiveSparklineProps) {
  const clipId = React.useId();
  const [hoverIdx, setHoverIdx] = React.useState<number | null>(null);

  const rate = effectiveRatePerHour(
    {
      left,
      resetsAt,
      durationMs,
      recent: { ratePerHour },
    },
    now,
  );

  const firstT = points[0]?.[0] ?? now;
  const lastPoint = points[points.length - 1];
  const lastT = lastPoint?.[0] ?? now;
  const lastLeft = lastPoint ? Math.max(0, Math.min(100, 100 - lastPoint[1])) : (left ?? 0);

  const resetsMs = resetsAt ? Date.parse(resetsAt) : Number.NaN;
  const hasValidReset = Number.isFinite(resetsMs);
  const hasValidWindow = hasValidReset && durationMs != null && durationMs > 0;
  const windowStart = hasValidWindow ? resetsMs - durationMs : null;

  const xStart = windowStart != null && windowStart < firstT ? windowStart : firstT;
  const xEndBase = hasValidReset && resetsMs > now ? resetsMs : lastT;
  const xEnd = Math.max(xEndBase, lastT);
  const xSpan = xEnd - xStart || 1;

  const xForTime = (t: number) => PAD_LEFT + ((t - xStart) / xSpan) * PLOT_W;
  const yForPct = (pct: number) => PAD_TOP + (1 - Math.max(0, Math.min(100, pct)) / 100) * PLOT_H;

  const sampleCoords = points.map(([t, used]) => {
    const rem = Math.max(0, Math.min(100, 100 - used));
    return { t, used, leftPct: rem, x: xForTime(t), y: yForPct(rem) };
  });
  const polylinePoints = sampleCoords.map((p) => `${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(" ");

  const runOutMs = runOutAt ? Date.parse(runOutAt) : Number.NaN;
  const hasRunOutProjection = Number.isFinite(runOutMs) && runOutMs >= lastT;
  const hasUnusedProjection =
    !hasRunOutProjection && unusedPct != null && hasValidReset && resetsMs >= lastT;

  const showNowMarker = hasValidReset && resetsMs > now && now >= xStart && now <= xEnd;
  const nowX = showNowMarker ? xForTime(now) : null;

  const showEvenPace = hasValidWindow && windowStart != null && resetsMs > xStart;
  const evenStartX = windowStart != null ? xForTime(windowStart) : PAD_LEFT;
  const evenEndX = hasValidReset ? xForTime(resetsMs) : PAD_LEFT + PLOT_W;
  const evenMidX = Math.max(
    PAD_LEFT + 34,
    Math.min(PAD_LEFT + PLOT_W - 34, (evenStartX + evenEndX) / 2),
  );
  const evenMidPct =
    windowStart != null && durationMs
      ? Math.max(
          10,
          Math.min(
            90,
            100 *
              (1 - (xStart + ((evenMidX - PAD_LEFT) / PLOT_W) * xSpan - windowStart) / durationMs),
          ),
        )
      : 50;

  const curveColor = hue != null ? "oklch(0.72 0.17 var(--h))" : "currentColor";

  const onChartMouseMove = React.useCallback(
    (e: React.MouseEvent<SVGSVGElement>) => {
      if (points.length === 0) return;
      const rect = e.currentTarget.getBoundingClientRect();
      if (rect.width <= 0) return;
      const svgX = ((e.clientX - rect.left) / rect.width) * CHART_W;
      const plotFrac = Math.max(0, Math.min(1, (svgX - PAD_LEFT) / PLOT_W));
      const hoverT = xStart + plotFrac * xSpan;
      const sampleSpan = lastT - firstT;
      const sampleFrac = sampleSpan > 0 ? (hoverT - firstT) / sampleSpan : 0;
      const idx = nearestSampleIndex(points, sampleFrac);
      setHoverIdx(idx >= 0 ? idx : null);
    },
    [points, xStart, xSpan, firstT, lastT],
  );

  const activeSample = hoverIdx != null ? sampleCoords[hoverIdx] : null;

  const basisLabel =
    rate?.basis === "recent"
      ? lookbackMs != null && lookbackMs > 0
        ? `Recent (${formatLookback(lookbackMs)})`
        : "Recent"
      : rate?.basis === "average"
        ? "Window average"
        : "Insufficient history";

  return (
    <div className="space-y-3" style={hueVar(hue)}>
      <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
        <div className="rounded-md border border-border bg-muted/30 px-3 py-2">
          <div className="text-[11px] font-medium text-muted-foreground">Left now</div>
          <div
            className={cn(
              "mt-0.5 text-lg font-semibold tabular-nums leading-tight",
              left != null && hue != null ? HUE_TEXT : "text-foreground",
            )}
          >
            {left != null ? `${left}%` : "?"}
          </div>
        </div>

        <div className="rounded-md border border-border bg-muted/30 px-3 py-2">
          <div className="text-[11px] font-medium text-muted-foreground">Burn rate</div>
          <div className="mt-0.5 text-sm font-semibold tabular-nums leading-tight text-foreground">
            {rate ? formatBurnRate(rate.ratePerHour, durationMs) : "—"}
          </div>
          <div className="mt-0.5 text-[11px] text-subtle-foreground">{basisLabel}</div>
        </div>

        <div className="rounded-md border border-border bg-muted/30 px-3 py-2">
          <div className="text-[11px] font-medium text-muted-foreground">
            {runOutAt ? "Projected run-out" : unusedPct != null ? "Unused at reset" : "Projection"}
          </div>
          <div
            className={cn(
              "mt-0.5 text-xs font-medium leading-snug",
              runOutAt ? TONE.danger.text : "text-foreground",
            )}
          >
            {runOutAt ? (
              <FormattedDateTime iso={runOutAt} />
            ) : unusedPct != null ? (
              `~${unusedPct}%`
            ) : (
              "—"
            )}
          </div>
        </div>

        <div className="rounded-md border border-border bg-muted/30 px-3 py-2">
          <div className="text-[11px] font-medium text-muted-foreground">Resets</div>
          <div className="mt-0.5 text-xs font-medium leading-snug text-foreground">
            {hasValidReset && resetsAt ? <FormattedDateTime iso={resetsAt} /> : "—"}
          </div>
        </div>
      </div>

      <div className="rounded-md border border-border bg-card p-3">
        <div className="mb-2 flex flex-wrap items-center justify-between gap-2 text-xs">
          <div className="min-h-4 font-medium tabular-nums text-foreground">
            {activeSample ? (
              <span>
                {`${Math.round(activeSample.leftPct)}% left (${Math.round(activeSample.used)}% used) · `}
                <FormattedDateTime
                  iso={new Date(activeSample.t).toISOString()}
                  className="font-normal text-muted-foreground"
                />
              </span>
            ) : (
              <span className="font-normal text-muted-foreground">
                {`Hover chart to inspect samples (${points.length} recorded)`}
              </span>
            )}
          </div>
          <div className="text-[11px] text-subtle-foreground">
            Press Esc or click outside to close
          </div>
        </div>

        <svg
          viewBox={`0 0 ${CHART_W} ${CHART_H}`}
          className="h-auto w-full select-none"
          role="img"
          aria-label={`${accountLabel} ${meterLabel} burn history chart`}
          onMouseMove={onChartMouseMove}
          onMouseLeave={() => setHoverIdx(null)}
        >
          <title>{`${accountLabel} ${meterLabel} burn history chart`}</title>
          <defs>
            <clipPath id={clipId}>
              <rect x={PAD_LEFT} y={PAD_TOP - 4} width={PLOT_W} height={PLOT_H + 8} />
            </clipPath>
          </defs>

          {Y_TICKS.map((tick) => {
            const y = yForPct(tick);
            return (
              <g key={tick}>
                <line
                  x1={PAD_LEFT}
                  x2={PAD_LEFT + PLOT_W}
                  y1={y}
                  y2={y}
                  stroke="var(--border)"
                  strokeWidth={1}
                  strokeDasharray="3 3"
                />
                <text
                  x={PAD_LEFT - 6}
                  y={y + 3}
                  textAnchor="end"
                  fontSize={10}
                  fill="var(--muted-foreground)"
                >
                  {`${tick}%`}
                </text>
              </g>
            );
          })}

          <g clipPath={`url(#${clipId})`}>
            {showEvenPace ? (
              <g>
                <line
                  x1={evenStartX}
                  y1={yForPct(100)}
                  x2={evenEndX}
                  y2={yForPct(0)}
                  stroke="var(--muted-foreground)"
                  strokeWidth={1}
                  strokeDasharray="4 4"
                  strokeOpacity={0.7}
                />
                <text
                  x={evenMidX}
                  y={yForPct(evenMidPct) - 5}
                  textAnchor="middle"
                  fontSize={10}
                  fill="var(--subtle-foreground)"
                >
                  Even pace
                </text>
              </g>
            ) : null}

            {nowX != null ? (
              <line
                x1={nowX}
                x2={nowX}
                y1={PAD_TOP}
                y2={PAD_TOP + PLOT_H}
                stroke="var(--muted-foreground)"
                strokeWidth={1}
                strokeDasharray="2 3"
                strokeOpacity={0.65}
              />
            ) : null}

            {hasRunOutProjection ? (
              <g>
                <line
                  x1={xForTime(lastT)}
                  y1={yForPct(lastLeft)}
                  x2={xForTime(runOutMs)}
                  y2={yForPct(0)}
                  stroke="var(--destructive)"
                  strokeWidth={1.5}
                  strokeDasharray="4 3"
                />
                <circle cx={xForTime(runOutMs)} cy={yForPct(0)} r={3} fill="var(--destructive)" />
              </g>
            ) : hasUnusedProjection ? (
              <g>
                <line
                  x1={xForTime(lastT)}
                  y1={yForPct(lastLeft)}
                  x2={xForTime(resetsMs)}
                  y2={yForPct(unusedPct)}
                  stroke={curveColor}
                  strokeWidth={1.5}
                  strokeDasharray="4 3"
                  strokeOpacity={0.75}
                />
                <circle
                  cx={xForTime(resetsMs)}
                  cy={yForPct(unusedPct)}
                  r={3}
                  fill="var(--card)"
                  stroke={curveColor}
                  strokeWidth={1.5}
                />
              </g>
            ) : null}

            {activeSample ? (
              <line
                x1={activeSample.x}
                x2={activeSample.x}
                y1={PAD_TOP}
                y2={PAD_TOP + PLOT_H}
                stroke="var(--foreground)"
                strokeWidth={1}
                strokeOpacity={0.35}
              />
            ) : null}

            <polyline
              points={polylinePoints}
              fill="none"
              stroke={curveColor}
              strokeWidth={2}
              strokeLinejoin="round"
              strokeLinecap="round"
            />

            {sampleCoords.map((pt, i) => {
              const active = i === hoverIdx;
              return (
                <circle
                  key={`${pt.t}:${pt.used}`}
                  cx={pt.x}
                  cy={pt.y}
                  r={active ? 4.5 : 2.5}
                  fill={curveColor}
                  stroke={active ? "var(--card)" : "none"}
                  strokeWidth={active ? 1.5 : 0}
                />
              );
            })}
          </g>

          {nowX != null ? (
            <text
              x={Math.max(PAD_LEFT + 14, Math.min(PAD_LEFT + PLOT_W - 14, nowX))}
              y={PAD_TOP + PLOT_H + 15}
              textAnchor="middle"
              fontSize={10}
              fill="var(--subtle-foreground)"
            >
              Now
            </text>
          ) : null}
        </svg>

        <div className="mt-1 flex items-center justify-between gap-2 text-[11px] text-muted-foreground">
          <FormattedDateTime iso={new Date(xStart).toISOString()} />
          <FormattedDateTime iso={new Date(xEnd).toISOString()} />
        </div>
      </div>
    </div>
  );
}

/**
 * Interactive 56x14 sparkline with hover scrubbing (via portal tooltip) and
 * click-to-expand burn-history modal chart. Needs at least 3 points to render.
 */
export function InteractiveSparkline(props: InteractiveSparklineProps) {
  const { accountLabel, meterLabel, left, resetsAt, durationMs, points, ratePerHour, now, hue } =
    props;

  const [open, setOpen] = React.useState(false);
  const [hoverIdx, setHoverIdx] = React.useState<number | null>(null);
  const [anchor, setAnchor] = React.useState<AnchorRect | null>(null);
  const [popupPos, setPopupPos] = React.useState<{ top: number; left: number } | null>(null);
  const popupRef = React.useRef<HTMLDivElement | null>(null);

  React.useLayoutEffect(() => {
    if (hoverIdx == null || !anchor) {
      setPopupPos(null);
      return;
    }
    const popW = popupRef.current?.offsetWidth ?? 210;
    const popH = popupRef.current?.offsetHeight ?? 68;
    const margin = 6;
    let top = anchor.top - popH - margin;
    if (top < 4) {
      top = anchor.bottom + margin;
    }
    let leftPos = anchor.centerX - popW / 2;
    leftPos = Math.max(4, Math.min(leftPos, window.innerWidth - popW - 4));
    top = Math.max(4, Math.min(top, window.innerHeight - popH - 4));
    setPopupPos({ top, left: leftPos });
  }, [hoverIdx, anchor]);

  if (points.length < 3) return null;

  const t0 = points[0][0];
  const span = points[points.length - 1][0] - t0 || 1;
  const vals = points.map(([, used]) => 100 - used);
  let lo = Math.min(...vals);
  let hi = Math.max(...vals);
  if (hi - lo < 4) {
    const mid = (hi + lo) / 2;
    lo = mid - 2;
    hi = mid + 2;
  }

  const coords = points.map(([t, used]) => {
    const x = SPARK_PAD + ((t - t0) / span) * (SPARK_W - 2 * SPARK_PAD);
    const y = SPARK_PAD + (1 - (100 - used - lo) / (hi - lo)) * (SPARK_H - 2 * SPARK_PAD);
    return { t, used, x, y };
  });
  const polyline = coords.map((p) => `${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(" ");

  const rate = effectiveRatePerHour(
    {
      left,
      resetsAt,
      durationMs,
      recent: { ratePerHour },
    },
    now,
  );

  const activePoint = hoverIdx != null ? coords[hoverIdx] : null;

  const handleMouseMove = (e: React.MouseEvent<HTMLButtonElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    const frac = rect.width > 0 ? (e.clientX - rect.left) / rect.width : 0;
    const idx = nearestSampleIndex(points, frac);
    if (idx >= 0) {
      setHoverIdx(idx);
      setAnchor({
        centerX: rect.left + rect.width / 2,
        top: rect.top,
        bottom: rect.bottom,
      });
    }
  };

  const handleMouseLeave = () => {
    setHoverIdx(null);
    setAnchor(null);
  };

  const handleClick = (e: React.MouseEvent<HTMLButtonElement>) => {
    e.stopPropagation();
    setHoverIdx(null);
    setAnchor(null);
    setOpen(true);
  };

  const activeStroke = hue != null ? "oklch(0.72 0.17 var(--h))" : "currentColor";

  return (
    <>
      <button
        type="button"
        aria-label={`Inspect ${accountLabel} ${meterLabel} burn history`}
        onMouseMove={handleMouseMove}
        onMouseLeave={handleMouseLeave}
        onBlur={handleMouseLeave}
        onClick={handleClick}
        style={hueVar(hue)}
        className="inline-flex shrink-0 items-center rounded-sm px-0.5 py-0.5 -mx-0.5 -my-0.5 text-muted-foreground transition-colors hover:bg-muted/70 hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-ring"
      >
        <svg
          width={SPARK_W}
          height={SPARK_H}
          viewBox={`0 0 ${SPARK_W} ${SPARK_H}`}
          className="shrink-0"
          aria-hidden="true"
        >
          <polyline
            points={polyline}
            fill="none"
            stroke="currentColor"
            strokeWidth={1.25}
            strokeLinejoin="round"
            strokeLinecap="round"
          />
          {activePoint ? (
            <circle cx={activePoint.x} cy={activePoint.y} r={2.2} fill={activeStroke} />
          ) : null}
        </svg>
      </button>

      {activePoint &&
        typeof document !== "undefined" &&
        createPortal(
          <div
            ref={popupRef}
            role="tooltip"
            style={{
              position: "fixed",
              top: popupPos?.top ?? 0,
              left: popupPos?.left ?? 0,
              zIndex: 210,
              visibility: popupPos ? "visible" : "hidden",
            }}
            className="pointer-events-none max-w-xs whitespace-normal rounded-md border border-border bg-popover px-2.5 py-1.5 text-[11px] leading-relaxed text-popover-foreground shadow-lg"
          >
            <div className="font-medium tabular-nums">
              {`${Math.round(100 - activePoint.used)}% left (${Math.round(activePoint.used)}% used)`}
            </div>
            <div className="text-muted-foreground">
              <FormattedDateTime iso={new Date(activePoint.t).toISOString()} />
            </div>
            {rate ? (
              <div className="text-muted-foreground tabular-nums">
                {`Burn rate: ${formatBurnRate(rate.ratePerHour, durationMs)} (${rate.basis})`}
              </div>
            ) : null}
            <div className="mt-0.5 text-subtle-foreground">Click for full burn chart</div>
          </div>,
          document.body,
        )}

      <Dialog open={open} onOpenChange={setOpen} size="xl">
        <DialogHeader>
          <div className="flex items-start justify-between gap-3">
            <DialogTitle>{`${accountLabel} · ${meterLabel} burn history`}</DialogTitle>
            <button
              type="button"
              aria-label="Close burn history"
              onClick={() => setOpen(false)}
              className="rounded-sm px-1.5 py-0.5 text-sm leading-none text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-ring"
            >
              ×
            </button>
          </div>
        </DialogHeader>
        <BurnHistoryChart {...props} />
      </Dialog>
    </>
  );
}
