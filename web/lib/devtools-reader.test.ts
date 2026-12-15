import { describe, expect, test } from "bun:test";

import { createLastGoodReport, type DevtoolsReport, type ToolStatus } from "./devtools-reader";

const good = (generatedAt: string): DevtoolsReport => ({
  ok: true,
  generatedAt,
  windowDays: null,
  tools: [{ tool: "codex" } as ToolStatus],
});
const failed: DevtoolsReport = {
  ok: false,
  generatedAt: "2026-01-01T00:05:00.000Z",
  windowDays: null,
  tools: [],
  error: "boom",
};

describe("last good devtools report", () => {
  test("a failed read keeps the last good figures, their time, and the error", () => {
    const withLastGood = createLastGoodReport();
    withLastGood(good("2026-01-01T00:00:00.000Z"));
    const latest = good("2026-01-01T00:01:00.000Z");
    withLastGood(latest);
    expect(withLastGood(failed)).toEqual({ ...latest, ok: false, error: "boom" });
    const recovered = good("2026-01-01T00:06:00.000Z");
    expect(withLastGood(recovered)).toBe(recovered);
  });

  test("with no earlier read, the failure is returned as it is", () => {
    expect(createLastGoodReport()(failed)).toBe(failed);
  });
});
