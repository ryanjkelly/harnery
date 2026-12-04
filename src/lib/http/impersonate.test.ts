import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { removeDir } from "../../../tests/helpers/remove-dir.ts";
import { CookieJar } from "../cookies/index.ts";
import { fetchWithJar } from "./client.ts";
import {
  createImpersonateTransport,
  resolveImpersonateProfile,
  type WreqModuleLike,
} from "./impersonate.ts";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) removeDir(root);
});

describe("resolveImpersonateProfile", () => {
  const profiles = [
    "safari_15.5",
    "safari_18.5",
    "safari_26.1",
    "safari_26.4",
    "safari_ios_26.5",
    "chrome_131",
    "chrome_149",
    "chrome_99_android",
    "firefox_148",
    "firefox_151",
  ];

  test("resolves browser family aliases to the newest desktop profile", () => {
    expect(resolveImpersonateProfile("safari", profiles)).toBe("safari_26.4");
    expect(resolveImpersonateProfile("chrome", profiles)).toBe("chrome_149");
    expect(resolveImpersonateProfile("firefox", profiles)).toBe("firefox_151");
  });

  test("resolves exact names and compact shorthands", () => {
    expect(resolveImpersonateProfile("safari_18.5", profiles)).toBe("safari_18.5");
    expect(resolveImpersonateProfile("chrome149", profiles)).toBe("chrome_149");
    expect(resolveImpersonateProfile("safari_ios_26.5", profiles)).toBe("safari_ios_26.5");
  });

  test("throws an actionable error on unknown profiles", () => {
    expect(() => resolveImpersonateProfile("netscape", profiles)).toThrow(
      /Unknown TLS impersonation profile/,
    );
  });
});

describe("createImpersonateTransport: mocked loader", () => {
  test("propagates missing-package errors cleanly", async () => {
    const transport = createImpersonateTransport({
      loader: async () => {
        throw new Error('Cannot find package "wreq-js"');
      },
    });
    await expect(
      transport({ url: "https://example.com/", method: "GET", headers: {}, impersonate: "safari" }),
    ).rejects.toThrow(/wreq-js/);
  });

  test("maps family alias and preserves Set-Cookie headers separately", async () => {
    const seen: Array<{ url: string; browser?: string; redirect?: string }> = [];
    const fakeWreq: WreqModuleLike = {
      getProfiles: () => ["safari_18.5", "safari_26.4"],
      fetch: async (url, init) => {
        seen.push({ url, browser: init?.browser, redirect: init?.redirect });
        const headers = new Headers({ "content-type": "text/plain" });
        headers.append("set-cookie", "a=1; Path=/");
        headers.append("set-cookie", "b=2; Path=/; HttpOnly");
        return {
          status: 200,
          statusText: "OK",
          url,
          headers,
          arrayBuffer: async () => new TextEncoder().encode("ok").buffer,
        };
      },
    };
    const transport = createImpersonateTransport({ loader: async () => fakeWreq });
    const res = await transport({
      url: "https://example.com/a",
      method: "GET",
      headers: {},
      impersonate: "safari",
    });

    expect(seen).toEqual([
      { url: "https://example.com/a", browser: "safari_26.4", redirect: "manual" },
    ]);
    expect(res.setCookies).toEqual(["a=1; Path=/", "b=2; Path=/; HttpOnly"]);
    expect(res.headers["set-cookie"]).toBeUndefined();
    expect(new TextDecoder().decode(res.body)).toBe("ok");
  });
});

describe("createImpersonateTransport: real wreq-js against loopback server", () => {
  test("sends Safari and Chrome headers, follows redirects via fetchWithJar, decompresses gzip, and saves cookies", async () => {
    const seen: Array<{
      path: string;
      method: string;
      ua: string | null;
      cookie: string | null;
      body: string;
    }> = [];
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch(req) {
        const url = new URL(req.url);
        const body = await req.text();
        seen.push({
          path: url.pathname,
          method: req.method,
          ua: req.headers.get("user-agent"),
          cookie: req.headers.get("cookie"),
          body,
        });
        if (url.pathname === "/start") {
          const headers = new Headers({ location: "/final" });
          headers.append("set-cookie", "first=one; Path=/");
          headers.append("set-cookie", "second=two; Path=/; Expires=Wed, 21 Oct 2035 07:28:00 GMT");
          return new Response(null, { status: 302, headers });
        }
        if (url.pathname === "/final") {
          const compressed = gzipSync("hello from wreq safari");
          return new Response(compressed, {
            status: 200,
            headers: {
              "content-type": "text/plain; charset=utf-8",
              "content-encoding": "gzip",
              "content-length": String(compressed.byteLength),
            },
          });
        }
        return new Response(`echo:${req.method}:${body}`, { status: 200 });
      },
    });

    const root = mkdtempSync(join(tmpdir(), "harnery-wreq-"));
    roots.push(root);
    const jar = new CookieJar({ path: join(root, "cookies.json") });
    const transport = createImpersonateTransport();

    try {
      const result = await fetchWithJar(`${server.url}start`, {
        jar,
        transport,
        impersonate: "safari",
        responseType: "bytes",
      });

      expect(result.status).toBe(200);
      expect(result.url).toBe(`${server.url}final`);
      expect(new TextDecoder().decode(result.body)).toBe("hello from wreq safari");
      expect(result.headers["content-encoding"]).toBeUndefined();
      expect(result.cookiesSaved).toBe(2);
      expect(seen).toHaveLength(2);
      expect(seen[0]?.ua).toContain("Safari/");
      expect(seen[1]?.cookie).toContain("first=one");
      expect(seen[1]?.cookie).toContain("second=two");

      const post = await fetchWithJar(`${server.url}post`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: '{"ok":true}',
        transport,
        impersonate: "chrome",
      });
      expect(post.body).toBe('echo:POST:{"ok":true}');
      expect(seen[2]?.ua).toContain("Chrome/");
    } finally {
      server.stop(true);
    }
  });
});
