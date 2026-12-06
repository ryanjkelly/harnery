import { describe, expect, test } from "bun:test";
import {
  compareTextSizes,
  parseTextScaleFactor,
  parseTextScaleSource,
  TEXT_SCALE_MIN_CHECK_FACTOR,
  type TextSizeSnapshot,
} from "./text-scale.ts";

const rect = { x: 0, y: 0, width: 10, height: 10 };

function snapshot(
  root: number,
  sizes: Array<[string, number]>,
  truncated = false,
): TextSizeSnapshot {
  return {
    rootFontSizePx: root,
    textScaleMeta: null,
    elements: sizes.map(([selector, fontSizePx]) => ({
      selector,
      text: selector,
      fontSizePx,
      rect,
    })),
    truncated,
  };
}

const args = { selector: null, factor: 2, source: "browser" as const, maxFindings: 10 };

describe("compareTextSizes", () => {
  test("classifies scaled, partial and fixed text and fails on fixed text", () => {
    const result = compareTextSizes(
      snapshot(16, [
        ["#a", 16],
        ["#b", 40],
        ["#c", 16],
      ]),
      snapshot(32, [
        ["#a", 32],
        ["#b", 56],
        ["#c", 16],
      ]),
      args,
    );
    expect(result.counts).toEqual({ scaled: 1, partial: 1, fixed: 1, total: 3 });
    expect(result.outcome).toBe("fail");
    expect(result.findings.map((f) => [f.selector, f.outcome])).toEqual([
      ["#c", "fixed"],
      ["#b", "partial"],
    ]);
    expect(result.rootAfterPx).toBe(32);
  });

  test("partial growth alone passes; a truncated sample is unknown", () => {
    const before = snapshot(16, [["#h", 40]]);
    const after = snapshot(32, [["#h", 60]]);
    expect(compareTextSizes(before, after, args).outcome).toBe("pass");
    expect(
      compareTextSizes(snapshot(16, [["#h", 40]], true), snapshot(32, [["#h", 80]]), args).outcome,
    ).toBe("unknown");
  });

  test("content that changes between samples is skipped, not mismatched", () => {
    const result = compareTextSizes(
      snapshot(16, [
        ["#a", 16],
        ["#b", 16],
        ["#gone", 16],
      ]),
      snapshot(32, [
        ["#new", 32],
        ["#a", 32],
        ["#b", 16],
      ]),
      args,
    );
    expect(result.counts).toEqual({ scaled: 1, partial: 0, fixed: 1, total: 2 });
    expect(result.unmatched).toBe(2);
    expect(result.outcome).toBe("fail");
  });

  test("a page that mostly changed is unknown", () => {
    const result = compareTextSizes(
      snapshot(16, [
        ["#a", 16],
        ["#b", 16],
        ["#c", 16],
      ]),
      snapshot(32, [
        ["#a", 32],
        ["#x", 32],
        ["#y", 32],
      ]),
      args,
    );
    expect(result.outcome).toBe("unknown");
  });

  test("factor 1 cannot show growth", () => {
    const result = compareTextSizes(snapshot(16, [["#a", 16]]), snapshot(16, [["#a", 16]]), {
      ...args,
      factor: 1,
    });
    expect(result.outcome).toBe("unknown");
  });

  test("a factor too small to separate growth from rounding never passes unchanged text", () => {
    for (const factor of [1.03, 1.05, 1.1, 1.2]) {
      const result = compareTextSizes(snapshot(16, [["#a", 16]]), snapshot(16, [["#a", 16]]), {
        ...args,
        factor,
      });
      expect(result.outcome).toBe("unknown");
    }
    const result = compareTextSizes(snapshot(16, [["#a", 16]]), snapshot(20, [["#a", 16]]), {
      ...args,
      factor: TEXT_SCALE_MIN_CHECK_FACTOR,
    });
    expect(result.outcome).toBe("fail");
  });
});

describe("text-scale option parsing", () => {
  test("accepts 1 to 4 and the two sources", () => {
    expect(parseTextScaleFactor("2")).toBe(2);
    expect(parseTextScaleFactor("1.5")).toBe(1.5);
    expect(() => parseTextScaleFactor("0.5")).toThrow("--text-scale");
    expect(() => parseTextScaleFactor("five")).toThrow("--text-scale");
    expect(parseTextScaleSource("os")).toBe("os");
    expect(() => parseTextScaleSource("zoom")).toThrow("--text-scale-source");
  });
});
