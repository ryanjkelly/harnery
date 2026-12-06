import { describe, expect, test } from "bun:test";
import {
  compareTextSizes,
  parseTextScaleFactor,
  parseTextScaleSource,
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

  test("a DOM that changed between samples is not compared", () => {
    const result = compareTextSizes(
      snapshot(16, [["#a", 16]]),
      snapshot(32, [
        ["#a", 32],
        ["#new", 32],
      ]),
      args,
    );
    expect(result.outcome).toBe("unknown");
    expect(result.counts.total).toBe(0);
  });

  test("factor 1 cannot show growth", () => {
    const result = compareTextSizes(snapshot(16, [["#a", 16]]), snapshot(16, [["#a", 16]]), {
      ...args,
      factor: 1,
    });
    expect(result.outcome).toBe("unknown");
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
