import { describe, expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  BurnHistoryChart,
  effectiveRatePerHour,
  formatBurnRate,
  InteractiveSparkline,
  type InteractiveSparklineProps,
  nearestSampleIndex,
} from "./InteractiveSparkline";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const NOW = Date.parse("2099-01-05T12:00:00.000Z");

describe("effectiveRatePerHour", () => {
  test("prefers finite recent ratePerHour and clamps negative values to 0", () => {
    const res = effectiveRatePerHour(
      {
        left: 60,
        resetsAt: new Date(NOW + 2 * HOUR).toISOString(),
        durationMs: 5 * HOUR,
        recent: { ratePerHour: 14.5 },
      },
      NOW,
    );
    expect(res).toEqual({ ratePerHour: 14.5, basis: "recent" });

    const clamped = effectiveRatePerHour(
      {
        left: 60,
        resetsAt: null,
        durationMs: null,
        recent: { ratePerHour: -3 },
      },
      NOW,
    );
    expect(clamped).toEqual({ ratePerHour: 0, basis: "recent" });
  });

  test("falls back to window average when recent rate is absent or non-finite", () => {
    // 5h window, 2h remaining => 3h elapsed (60% >= 3%), 30% used => 10%/hr
    const res = effectiveRatePerHour(
      {
        left: 70,
        resetsAt: new Date(NOW + 2 * HOUR).toISOString(),
        durationMs: 5 * HOUR,
        recent: { ratePerHour: null },
      },
      NOW,
    );
    expect(res?.basis).toBe("average");
    expect(res?.ratePerHour).toBeCloseTo(10, 6);

    const fromNaN = effectiveRatePerHour(
      {
        left: 50,
        resetsAt: new Date(NOW + 5 * DAY).toISOString(),
        durationMs: 7 * DAY,
        recent: { ratePerHour: Number.NaN },
      },
      NOW,
    );
    expect(fromNaN?.basis).toBe("average");
    expect(fromNaN?.ratePerHour).toBeCloseTo(50 / 48, 6);
  });

  test("returns null in the first 3% of a window or with missing/expired reset", () => {
    // Only 2% elapsed of a 5h window
    expect(
      effectiveRatePerHour(
        {
          left: 90,
          resetsAt: new Date(NOW + 0.98 * 5 * HOUR).toISOString(),
          durationMs: 5 * HOUR,
        },
        NOW,
      ),
    ).toBeNull();

    // Expired reset
    expect(
      effectiveRatePerHour(
        {
          left: 50,
          resetsAt: new Date(NOW - HOUR).toISOString(),
          durationMs: 5 * HOUR,
        },
        NOW,
      ),
    ).toBeNull();

    // Missing duration or left
    expect(
      effectiveRatePerHour(
        {
          left: null,
          resetsAt: new Date(NOW + HOUR).toISOString(),
          durationMs: 5 * HOUR,
        },
        NOW,
      ),
    ).toBeNull();
    expect(
      effectiveRatePerHour(
        {
          left: 50,
          resetsAt: new Date(NOW + HOUR).toISOString(),
          durationMs: null,
        },
        NOW,
      ),
    ).toBeNull();
  });
});

describe("formatBurnRate", () => {
  test("formats zero and near-zero rates cleanly", () => {
    expect(formatBurnRate(0, 5 * HOUR)).toBe("0%/hr");
    expect(formatBurnRate(0.004, 7 * DAY)).toBe("0%/hr");
    expect(formatBurnRate(-1, 7 * DAY)).toBe("0%/hr");
    expect(formatBurnRate(Number.NaN, 7 * DAY)).toBe("0%/hr");
  });

  test("formats >=10, >=1, and <1 rates with appropriate precision", () => {
    expect(formatBurnRate(57.3, 5 * HOUR)).toBe("57.3%/hr");
    expect(formatBurnRate(12, 5 * HOUR)).toBe("12%/hr");
    expect(formatBurnRate(1.5, 5 * HOUR)).toBe("1.5%/hr");
    expect(formatBurnRate(0.46, 5 * HOUR)).toBe("0.46%/hr");
    expect(formatBurnRate(0.5, null)).toBe("0.50%/hr");
  });

  test("appends approximate %/day for slow rates on day-or-longer windows", () => {
    expect(formatBurnRate(0.46, 7 * DAY)).toBe("0.46%/hr (~11%/day)");
    expect(formatBurnRate(1.5, 7 * DAY)).toBe("1.5%/hr (~36%/day)");
    expect(formatBurnRate(1.5, DAY)).toBe("1.5%/hr (~36%/day)");
    // >= 5%/hr does not append daily hint
    expect(formatBurnRate(5, 7 * DAY)).toBe("5%/hr");
    expect(formatBurnRate(8.2, 7 * DAY)).toBe("8.2%/hr");
  });
});

describe("nearestSampleIndex", () => {
  test("handles empty and single-point arrays", () => {
    expect(nearestSampleIndex([], 0.5)).toBe(-1);
    expect(nearestSampleIndex([[1000, 20]], 0.5)).toBe(0);
  });

  test("maps fractionX onto the time span and picks the closest sample", () => {
    const pts: Array<[number, number]> = [
      [0, 10],
      [100, 20],
      [1000, 50],
    ];
    expect(nearestSampleIndex(pts, 0)).toBe(0);
    expect(nearestSampleIndex(pts, 0.1)).toBe(1);
    expect(nearestSampleIndex(pts, 0.5)).toBe(1);
    expect(nearestSampleIndex(pts, 0.6)).toBe(2);
    expect(nearestSampleIndex(pts, 1)).toBe(2);
  });

  test("clamps out-of-range and non-finite fractions", () => {
    const pts: Array<[number, number]> = [
      [10, 5],
      [20, 10],
      [30, 15],
    ];
    expect(nearestSampleIndex(pts, -2)).toBe(0);
    expect(nearestSampleIndex(pts, 3)).toBe(2);
    expect(nearestSampleIndex(pts, Number.NaN)).toBe(0);
  });
});

describe("InteractiveSparkline & BurnHistoryChart rendering", () => {
  const baseProps: InteractiveSparklineProps = {
    accountLabel: "a@example.com",
    meterLabel: "Weekly",
    left: 60,
    resetsAt: new Date(NOW + 3 * DAY).toISOString(),
    durationMs: 7 * DAY,
    points: [
      [NOW - 4 * DAY, 5],
      [NOW - 2 * DAY, 22],
      [NOW - DAY, 31],
      [NOW, 40],
    ],
    ratePerHour: 0.46,
    lookbackMs: DAY,
    now: NOW,
    hue: 95,
    runOutAt: null,
    unusedPct: 27,
  };

  test("returns empty markup when fewer than 3 points are provided", () => {
    const html = renderToStaticMarkup(
      createElement(InteractiveSparkline, {
        ...baseProps,
        points: [
          [NOW - HOUR, 10],
          [NOW, 20],
        ],
      }),
    );
    expect(html).toBe("");
  });

  test("renders accessible compact 56x14 sparkline trigger button without native title", () => {
    const html = renderToStaticMarkup(createElement(InteractiveSparkline, baseProps));
    expect(html).toContain("<button");
    expect(html).toContain('type="button"');
    expect(html).toContain('aria-label="Inspect a@example.com Weekly burn history"');
    expect(html).toContain('viewBox="0 0 56 14"');
    expect(html).toContain("<polyline");
    expect(html).not.toContain(' title="');
  });

  test("renders expanded burn history chart with metrics, even pace, Now marker, and unused projection", () => {
    const html = renderToStaticMarkup(createElement(BurnHistoryChart, baseProps));
    expect(html).toContain('viewBox="0 0 560 200"');
    expect(html).toContain("60%");
    expect(html).toContain("0.46%/hr (~11%/day)");
    expect(html).toContain("~27%");
    expect(html).toContain("Even pace");
    expect(html).toContain("Now");
    expect(html).toContain(`dateTime="${baseProps.resetsAt}"`);
    expect(html).toContain("oklch(0.72 0.17 var(--h))");
  });

  test("renders run-out projection when runOutAt is present", () => {
    const runOutAt = new Date(NOW + 2 * HOUR).toISOString();
    const html = renderToStaticMarkup(
      createElement(BurnHistoryChart, {
        ...baseProps,
        meterLabel: "5-hour",
        durationMs: 5 * HOUR,
        resetsAt: new Date(NOW + 3 * HOUR).toISOString(),
        points: [
          [NOW - 2 * HOUR, 10],
          [NOW - HOUR, 35],
          [NOW, 60],
        ],
        left: 40,
        ratePerHour: 20,
        runOutAt,
        unusedPct: null,
      }),
    );
    expect(html).toContain("Projected run-out");
    expect(html).toContain(`dateTime="${runOutAt}"`);
    expect(html).toContain("20%/hr");
  });
});
