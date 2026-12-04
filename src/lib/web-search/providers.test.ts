import { describe, expect, test } from "bun:test";
import type { fetchWithJar } from "../http/index.ts";
import { decodeDuckDuckGoHref, parseDuckDuckGoHtml } from "./duckduckgo.ts";
import { formatWebSearchText, resolveWebSearchProvider, runWebSearch } from "./providers.ts";

function fakeFetch(
  handler: (url: string, opts?: Record<string, unknown>) => { status?: number; body: string },
): typeof fetchWithJar {
  return (async (url: string, opts?: Record<string, unknown>) => {
    const res = handler(url, opts);
    return {
      status: res.status ?? 200,
      statusText: "OK",
      url,
      headers: {},
      body: res.body,
      cookiesSaved: 0,
    };
  }) as unknown as typeof fetchWithJar;
}

describe("resolveWebSearchProvider", () => {
  test("auto prefers hosted API keys, then SearXNG URL, then keyless duckduckgo", () => {
    expect(resolveWebSearchProvider("auto", {})).toBe("duckduckgo");
    expect(resolveWebSearchProvider("auto", { HARNERY_SEARXNG_URL: "http://127.0.0.1:8888" })).toBe(
      "searxng",
    );
    expect(
      resolveWebSearchProvider("auto", {
        SERPER_API_KEY: "k",
        HARNERY_SEARXNG_URL: "http://127.0.0.1:8888",
      }),
    ).toBe("serper");
    expect(resolveWebSearchProvider("auto", { EXA_API_KEY: "k", SERPER_API_KEY: "k" })).toBe("exa");
    expect(resolveWebSearchProvider("auto", { TAVILY_API_KEY: "k", EXA_API_KEY: "k" })).toBe(
      "tavily",
    );
    expect(resolveWebSearchProvider("auto", { BRAVE_API_KEY: "k", TAVILY_API_KEY: "k" })).toBe(
      "brave",
    );
  });

  test("explicit provider requires its credentials or URL", () => {
    expect(() => resolveWebSearchProvider("brave", {})).toThrow(/BRAVE_API_KEY/);
    expect(() => resolveWebSearchProvider("tavily", {})).toThrow(/TAVILY_API_KEY/);
    expect(() => resolveWebSearchProvider("exa", {})).toThrow(/EXA_API_KEY/);
    expect(() => resolveWebSearchProvider("serper", {})).toThrow(/SERPER_API_KEY/);
    expect(() => resolveWebSearchProvider("searxng", {})).toThrow(/HARNERY_SEARXNG_URL/);
    expect(resolveWebSearchProvider("duckduckgo", {})).toBe("duckduckgo");
  });
});

describe("DuckDuckGo HTML parsing", () => {
  test("unwraps uddg redirects and drops ad links", () => {
    expect(
      decodeDuckDuckGoHref(
        "//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.com%2Fdocs%3Fa%3D1&rut=abc",
      ),
    ).toBe("https://example.com/docs?a=1");
    expect(decodeDuckDuckGoHref("https://duckduckgo.com/y.js?ad_domain=foo")).toBeNull();
    expect(decodeDuckDuckGoHref("javascript:alert(1)")).toBeNull();
    expect(decodeDuckDuckGoHref("https://bun.sh/")).toBe("https://bun.sh/");
  });

  test("extracts organic results, skips ads, and deduplicates URLs", async () => {
    const html = `<!doctype html><html><body>
      <div class="result result--ad">
        <a class="result__a" href="https://ads.example/buy">Sponsored</a>
        <a class="result__snippet">Buy now</a>
      </div>
      <div class="result">
        <a class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fbun.sh%2F">Bun Runtime</a>
        <a class="result__snippet">Fast all-in-one JS runtime.</a>
      </div>
      <div class="result">
        <a class="result__a" href="https://bun.sh/">Duplicate Bun</a>
        <a class="result__snippet">Duplicate entry</a>
      </div>
      <div class="result">
        <a class="result__a" href="https://nodejs.org/">Node.js</a>
        <div class="result__snippet">JavaScript runtime built on V8.</div>
      </div>
    </body></html>`;
    const rows = await parseDuckDuckGoHtml(html, 5);
    expect(rows).toEqual([
      {
        rank: 1,
        title: "Bun Runtime",
        url: "https://bun.sh/",
        snippet: "Fast all-in-one JS runtime.",
      },
      {
        rank: 2,
        title: "Node.js",
        url: "https://nodejs.org/",
        snippet: "JavaScript runtime built on V8.",
      },
    ]);
  });
});

describe("runWebSearch providers", () => {
  test("queries Brave Search API with X-Subscription-Token", async () => {
    const calls: Array<{ url: string; headers: Record<string, string> }> = [];
    const res = await runWebSearch("bun runtime", {
      provider: "brave",
      limit: 2,
      env: { BRAVE_API_KEY: "brave-key" },
      fetchFn: fakeFetch((url, opts) => {
        calls.push({ url, headers: (opts?.headers as Record<string, string>) ?? {} });
        return {
          body: JSON.stringify({
            web: {
              results: [
                { title: "Bun", url: "https://bun.sh/", description: "Fast JS runtime" },
                { title: "Docs", url: "https://bun.sh/docs", description: "Documentation" },
              ],
            },
          }),
        };
      }),
    });
    expect(res.provider).toBe("brave");
    expect(res.results).toHaveLength(2);
    expect(calls[0]?.headers["X-Subscription-Token"]).toBe("brave-key");
    expect(formatWebSearchText(res)).toContain("1. Bun\n   https://bun.sh/\n   Fast JS runtime");
  });

  test("queries Tavily, Exa, and Serper APIs cleanly", async () => {
    const tavily = await runWebSearch("q", {
      provider: "tavily",
      env: { TAVILY_API_KEY: "tk" },
      fetchFn: fakeFetch(() => ({
        body: JSON.stringify({
          results: [{ title: "T", url: "https://t.example/", content: "t-snippet" }],
        }),
      })),
    });
    expect(tavily.results[0]).toMatchObject({
      title: "T",
      url: "https://t.example/",
      snippet: "t-snippet",
    });

    const exa = await runWebSearch("q", {
      provider: "exa",
      env: { EXA_API_KEY: "ek" },
      fetchFn: fakeFetch(() => ({
        body: JSON.stringify({
          results: [{ title: "E", url: "https://e.example/", highlights: ["one.", "two."] }],
        }),
      })),
    });
    expect(exa.results[0]).toMatchObject({
      title: "E",
      url: "https://e.example/",
      snippet: "one. two.",
    });

    const serper = await runWebSearch("q", {
      provider: "serper",
      env: { SERPER_API_KEY: "sk" },
      fetchFn: fakeFetch(() => ({
        body: JSON.stringify({
          organic: [{ title: "S", link: "https://s.example/", snippet: "s-snippet" }],
        }),
      })),
    });
    expect(serper.results[0]).toMatchObject({
      title: "S",
      url: "https://s.example/",
      snippet: "s-snippet",
    });
  });

  test("queries SearXNG with redirect: manual and rejects !! redirect responses", async () => {
    const ok = await runWebSearch("typescript", {
      provider: "searxng",
      searxngUrl: "http://127.0.0.1:8888/",
      env: {},
      fetchFn: fakeFetch((url, opts) => {
        expect(url).toBe("http://127.0.0.1:8888/search?q=typescript&format=json");
        expect(opts?.redirect).toBe("manual");
        return {
          body: JSON.stringify({
            results: [{ title: "TS", url: "https://typescriptlang.org/", content: "Typed JS" }],
          }),
        };
      }),
    });
    expect(ok.results[0]?.url).toBe("https://typescriptlang.org/");

    await expect(
      runWebSearch("!!g foo", {
        provider: "searxng",
        searxngUrl: "http://127.0.0.1:8888",
        env: {},
        fetchFn: fakeFetch(() => ({ status: 302, body: "" })),
      }),
    ).rejects.toThrow(/redirect/i);
  });

  test("falls back to DuckDuckGo HTML via impersonated transport", async () => {
    let usedImpersonate: string | undefined;
    const res = await runWebSearch("bun", {
      provider: "auto",
      env: {},
      fetchFn: fakeFetch((_url, opts) => {
        usedImpersonate = opts?.impersonate as string | undefined;
        return {
          body: '<div class="result"><a class="result__a" href="https://bun.sh/">Bun</a><a class="result__snippet">Runtime</a></div>',
        };
      }),
    });
    expect(res.provider).toBe("duckduckgo");
    expect(usedImpersonate).toBe("safari");
    expect(res.results).toHaveLength(1);
  });
});
