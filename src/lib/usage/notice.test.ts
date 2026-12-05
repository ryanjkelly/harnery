import { describe, expect, test } from "bun:test";
import { isUsageLimitText, parseLimitNotice, parseLimitResetAt } from "./notice.ts";

describe("isUsageLimitText", () => {
  test("recognises subscription usage-limit replies", () => {
    for (const reply of [
      "You've hit your session limit · resets 11am (America/Chicago)",
      "You've hit your usage limit. Upgrade to Pro",
      "You've reached your weekly limit",
      "Usage limit reached for this account",
      "RESOURCE_EXHAUSTED: quota for this model",
    ]) {
      expect(isUsageLimitText(reply)).toBe(true);
    }
    expect(
      isUsageLimitText('[{"severity":"low","description":"text exceeds the card limit"}]'),
    ).toBe(false);
  });

  test("a 429 error envelope is a usage limit whatever its wording", () => {
    const envelope = (fields: Record<string, unknown>) =>
      JSON.stringify({
        type: "result",
        subtype: "success",
        result: "Plan capacity paused",
        ...fields,
      });
    expect(isUsageLimitText(envelope({ is_error: true, api_error_status: 429 }))).toBe(true);
    expect(
      isUsageLimitText(`{"type":"system"}\n${envelope({ is_error: true, api_error_status: 429 })}`),
    ).toBe(true);
    expect(isUsageLimitText(envelope({ is_error: true, api_error_status: 500 }))).toBe(false);
    expect(isUsageLimitText(envelope({ is_error: false, api_error_status: 429 }))).toBe(false);
  });
});

describe("parseLimitResetAt", () => {
  // Monday, Oct 26, 2026, 6:17 AM CDT.
  const now = Date.UTC(2026, 9, 26, 11, 17);

  test("reads a same-day reset in the named zone", () => {
    expect(
      parseLimitResetAt("You've hit your session limit · resets 11am (America/Chicago)", now),
    ).toBe(Date.UTC(2026, 9, 26, 16, 0));
    expect(parseLimitResetAt("resets 11:10am (America/Chicago)", now)).toBe(
      Date.UTC(2026, 9, 26, 16, 10),
    );
  });

  test("a time already past today means tomorrow", () => {
    expect(parseLimitResetAt("resets 6am (America/Chicago)", now)).toBe(
      Date.UTC(2026, 9, 27, 11, 0),
    );
  });

  test("reads a dated reset and crosses daylight-saving time correctly", () => {
    // Nov 2 is after the Nov 1 fall-back, so Chicago is UTC-6.
    expect(
      parseLimitResetAt(
        "You've reached your weekly limit · resets Nov 2, 9am (America/Chicago)",
        now,
      ),
    ).toBe(Date.UTC(2026, 10, 2, 15, 0));
  });

  test("reads a relative retry delay", () => {
    expect(parseLimitResetAt("Try again in 2 hours 13 minutes.", now)).toBe(
      now + (2 * 60 + 13) * 60_000,
    );
    expect(parseLimitResetAt("try again in 45 min", now)).toBe(now + 45 * 60_000);
  });

  test("returns undefined for no reset, an unknown zone, or a reset too far away", () => {
    expect(parseLimitResetAt("You've hit your session limit", now)).toBeUndefined();
    expect(parseLimitResetAt("resets 11am (Not/AZone)", now)).toBeUndefined();
    expect(parseLimitResetAt("resets Dec 25, 9am (America/Chicago)", now)).toBeUndefined();
  });
});

describe("parseLimitNotice", () => {
  const now = Date.UTC(2026, 9, 26, 11, 17);

  test("null for an ordinary reply", () => {
    expect(parseLimitNotice("All good, here is the review.", now)).toBeNull();
  });

  test("a stated reset is not estimated", () => {
    const n = parseLimitNotice(
      "working…\nYou've hit your session limit · resets 11am (America/Chicago)\n",
      now,
    );
    expect(n).toEqual({
      resetsAt: new Date(Date.UTC(2026, 9, 26, 16, 0)).toISOString(),
      resetEstimated: false,
      summary: "You've hit your session limit · resets 11am (America/Chicago)",
    });
  });

  test("no stated reset leaves resetsAt null and estimated", () => {
    const n = parseLimitNotice("Usage limit reached for this account", now);
    expect(n?.resetsAt).toBeNull();
    expect(n?.resetEstimated).toBe(true);
  });

  test("a 429 envelope's result becomes the summary", () => {
    const n = parseLimitNotice(
      JSON.stringify({ is_error: true, api_error_status: 429, result: "Plan capacity\npaused" }),
      now,
    );
    expect(n?.summary).toBe("Plan capacity paused");
  });

  test("a long notice is trimmed to one short line", () => {
    const n = parseLimitNotice(`You've hit your usage limit ${"x".repeat(1000)}`, now);
    expect(n?.summary.length).toBeLessThanOrEqual(300);
    expect(n?.summary.includes("\n")).toBe(false);
  });
});
