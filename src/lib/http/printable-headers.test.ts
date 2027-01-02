import { describe, expect, test } from "bun:test";
import { printableHeaders, printableHeaderValue } from "./printable-headers.ts";

describe("printableHeaders", () => {
  test("splits joined Set-Cookie values without breaking on the Expires comma", () => {
    const joined =
      "a=one; Expires=Wed, 21 Oct 2037 07:28:00 GMT; Path=/, b=two; HttpOnly; Odd=three";
    expect(printableHeaderValue("Set-Cookie", joined)).toBe(
      "a=‹redacted›; Expires=Wed, 21 Oct 2037 07:28:00 GMT; Path=/, b=‹redacted›; HttpOnly; Odd=‹redacted›",
    );
    expect(printableHeaderValue("set-cookie", "a=one\nb=two")).toBe("a=‹redacted›, b=‹redacted›");
  });

  test("keeps a cleared cookie visibly empty", () => {
    expect(printableHeaderValue("set-cookie", "a=; Max-Age=0")).toBe("a=; Max-Age=0");
  });

  test("masks request cookies and credentials, and leaves ordinary headers and the input alone", () => {
    const headers = {
      Cookie: "a=one; b=two=",
      "Proxy-Authorization": "Basic dXNlcjpwYXNz",
      "x-api-key": "plain",
      etag: '"0123456789abcdef0123456789abcdef1"',
      "www-authenticate": 'Bearer realm="docs"',
    };
    const before = { ...headers };
    expect(printableHeaders(headers)).toEqual({
      ...headers,
      Cookie: "a=‹redacted›; b=‹redacted›",
      "Proxy-Authorization": "Basic ‹redacted›",
      "x-api-key": "‹redacted›",
    });
    expect(headers).toEqual(before);
  });
});
