import { describe, expect, test } from "bun:test";
import { assessBlockedResponse } from "./blocked.ts";

const page = (title: string, body = "<p>content</p>") =>
  `<html><head><title>${title}</title></head><body>${body}</body></html>`;

describe("assessBlockedResponse", () => {
  test("flags a challenge by header, title, or challenge script, on any status", () => {
    expect(
      assessBlockedResponse({ status: 403, headers: { "cf-mitigated": "challenge" }, body: "" })
        ?.kind,
    ).toBe("bot-challenge");
    expect(
      assessBlockedResponse({ status: 503, headers: {}, body: page("Just a moment...") })?.kind,
    ).toBe("bot-challenge");
    expect(
      assessBlockedResponse({
        status: 200,
        headers: {},
        body: page(
          "Loading",
          '<script src="/cdn-cgi/challenge-platform/h/b/orchestrate"></script>',
        ),
      })?.kind,
    ).toBe("bot-challenge");
  });

  test("classifies HTTP error statuses", () => {
    const kind = (status: number, headers: Record<string, string> = {}) =>
      assessBlockedResponse({ status, headers, body: page("Error") });
    expect(kind(401)?.kind).toBe("auth");
    expect(kind(403)?.kind).toBe("auth");
    const limited = kind(429, { "retry-after": "30" });
    expect(limited?.kind).toBe("rate-limit");
    expect(limited?.reason).toContain("Retry-After: 30");
    expect(kind(404)?.kind).toBe("not-found");
    expect(kind(400)?.kind).toBe("client-error");
    expect(kind(502)?.kind).toBe("server-error");
  });

  test("leaves an ordinary page alone", () => {
    expect(assessBlockedResponse({ status: 200, headers: {}, body: page("Docs home") })).toBeNull();
    expect(assessBlockedResponse({ status: 301, headers: {}, body: "" })).toBeNull();
  });
});
