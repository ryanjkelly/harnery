import { afterEach, describe, expect, test } from "bun:test";
import { fetchWithJar } from "./client.ts";
import {
  charsetFromContentType,
  decodeTextBody,
  detectBinaryContent,
  sniffHtmlCharset,
} from "./content.ts";

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

const enc = (s: string) => new TextEncoder().encode(s);

describe("charset-aware decoding", () => {
  test("parses the charset parameter, quoted or bare", () => {
    expect(charsetFromContentType("text/html; charset=ISO-8859-1")).toBe("ISO-8859-1");
    expect(charsetFromContentType('text/html;charset="shift_jis"')).toBe("shift_jis");
    expect(charsetFromContentType("text/html")).toBeNull();
    expect(charsetFromContentType(undefined)).toBeNull();
  });

  test("decodes windows-1252 and iso-8859-1 from the header", () => {
    // “café” in windows-1252: 0x93 c a f 0xE9 0x94
    const bytes = Uint8Array.from([0x93, 0x63, 0x61, 0x66, 0xe9, 0x94]);
    const w = decodeTextBody(bytes, "text/html; charset=windows-1252");
    expect(w.text).toBe("“café”");
    expect(w.source).toBe("header");
    expect(
      decodeTextBody(Uint8Array.from([0x63, 0x61, 0x66, 0xe9]), "text/plain; charset=iso-8859-1")
        .text,
    ).toBe("café");
  });

  test("decodes shift_jis named by a <meta charset> sniff", () => {
    const head = enc('<html><head><meta charset="shift_jis"><title>');
    const sjis = Uint8Array.from([0x93, 0xfa, 0x96, 0x7b]); // 日本
    const tail = enc("</title></head><body></body></html>");
    const bytes = new Uint8Array([...head, ...sjis, ...tail]);
    expect(sniffHtmlCharset(bytes)).toBe("shift_jis");
    const decoded = decodeTextBody(bytes, "text/html");
    expect(decoded.text).toContain("<title>日本</title>");
    expect(decoded.source).toBe("meta");
  });

  test("reads the http-equiv content-type form", () => {
    const bytes = enc(
      '<meta http-equiv="Content-Type" content="text/html; charset=windows-1252"><p>x</p>',
    );
    expect(sniffHtmlCharset(bytes)).toBe("windows-1252");
  });

  test("falls back to UTF-8 on an unknown label", () => {
    const decoded = decodeTextBody(enc("café"), "text/html; charset=x-made-up");
    expect(decoded.text).toBe("café");
    expect(decoded.encoding).toBe("utf-8");
  });

  test("fetchWithJar text mode honours the declared charset", async () => {
    globalThis.fetch = (async () =>
      new Response(Uint8Array.from([0x63, 0x61, 0x66, 0xe9]), {
        headers: { "content-type": "text/plain; charset=windows-1252" },
      })) as unknown as typeof fetch;
    const result = await fetchWithJar("https://example.com/");
    expect(result.body).toBe("café");
  });
});

describe("binary detection", () => {
  test("recognizes magic bytes regardless of Content-Type", () => {
    expect(detectBinaryContent(enc("%PDF-1.7\n..."), "text/html")?.kind).toBe("PDF document");
    expect(detectBinaryContent(Uint8Array.from([0x50, 0x4b, 0x03, 0x04, 0x14]))?.extension).toBe(
      "zip",
    );
    expect(
      detectBinaryContent(Uint8Array.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1, 0x00]))
        ?.kind,
    ).toContain("legacy Office");
    expect(
      detectBinaryContent(Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))?.kind,
    ).toBe("PNG image");
    expect(detectBinaryContent(Uint8Array.from([0x1f, 0x8b, 0x08, 0x00]))?.kind).toContain("gzip");
  });

  test("refuses binary Content-Types only when the body is not textual", () => {
    const junk = Uint8Array.from([0x00, 0x01, 0x02, 0x03, 0xff, 0xfe]);
    expect(detectBinaryContent(junk, "application/pdf")?.evidence).toBe("content-type");
    expect(detectBinaryContent(junk, "image/webp")?.kind).toBe("image");
    // A mislabeled HTML page still reads.
    expect(
      detectBinaryContent(enc("<html><body>ok</body></html>"), "application/octet-stream"),
    ).toBeNull();
  });

  test("passes text, JSON, XML, markdown, and SVG through", () => {
    expect(detectBinaryContent(enc('{"a":1}'), "application/json")).toBeNull();
    expect(detectBinaryContent(enc("<?xml version='1.0'?><a/>"), "application/xml")).toBeNull();
    expect(detectBinaryContent(enc("# Title\n"), "text/markdown")).toBeNull();
    expect(detectBinaryContent(enc("<svg xmlns='x'/>"), "image/svg+xml")).toBeNull();
    expect(detectBinaryContent(enc("plain"), "text/plain")).toBeNull();
    expect(detectBinaryContent(new Uint8Array(), undefined)).toBeNull();
  });
});
