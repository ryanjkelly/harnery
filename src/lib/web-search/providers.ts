import {
  createImpersonateTransport,
  DEFAULT_IMPERSONATE_PROFILE,
  fetchWithJar,
} from "../http/index.ts";
import { parseDuckDuckGoHtml } from "./duckduckgo.ts";
import {
  WEB_SEARCH_PROVIDERS,
  type WebSearchOptions,
  type WebSearchProviderChoice,
  type WebSearchProviderName,
  type WebSearchResponse,
  type WebSearchResultItem,
} from "./types.ts";

const DEFAULT_LIMIT = 8;
const MAX_LIMIT = 20;
const DEFAULT_TIMEOUT_MS = 15_000;
const MAX_SNIPPET_CHARS = 500;

function cleanSnippet(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const collapsed = raw.replace(/\s+/g, " ").trim();
  if (!collapsed) return undefined;
  return collapsed.length <= MAX_SNIPPET_CHARS
    ? collapsed
    : `${collapsed.slice(0, MAX_SNIPPET_CHARS)}…`;
}

function cleanTitle(raw: unknown, fallbackUrl: string): string {
  if (typeof raw === "string") {
    const collapsed = raw.replace(/\s+/g, " ").trim();
    if (collapsed) return collapsed;
  }
  return fallbackUrl;
}

function normalizeHttpUrl(raw: unknown): string | null {
  if (typeof raw !== "string" || !raw.trim()) return null;
  try {
    const parsed = new URL(raw.trim());
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    return parsed.href;
  } catch {
    return null;
  }
}

function collectResults(
  items: Iterable<{ title?: unknown; url?: unknown; snippet?: unknown }>,
  limit: number,
): WebSearchResultItem[] {
  const out: WebSearchResultItem[] = [];
  const seen = new Set<string>();
  for (const item of items) {
    const url = normalizeHttpUrl(item.url);
    if (!url || seen.has(url)) continue;
    seen.add(url);
    const snippet = cleanSnippet(item.snippet);
    out.push({
      rank: out.length + 1,
      title: cleanTitle(item.title, url),
      url,
      ...(snippet ? { snippet } : {}),
    });
    if (out.length >= limit) break;
  }
  return out;
}

export function resolveSearxngUrl(
  searxngUrl: string | undefined,
  env: Record<string, string | undefined>,
): string | undefined {
  const raw = searxngUrl?.trim() || env.HARNERY_SEARXNG_URL?.trim() || env.SEARXNG_URL?.trim();
  return raw ? raw.replace(/\/+$/, "") : undefined;
}

/**
 * Resolve which web-search provider will handle a request.
 * Auto precedence: hosted API key (`brave` -> `tavily` -> `exa` -> `serper`),
 * then configured SearXNG URL, then zero-config keyless `duckduckgo`.
 */
export function resolveWebSearchProvider(
  choice: WebSearchProviderChoice = "auto",
  env: Record<string, string | undefined> = process.env,
  searxngUrl?: string,
): WebSearchProviderName {
  if (choice !== "auto") {
    if (!WEB_SEARCH_PROVIDERS.includes(choice)) {
      throw new Error(
        `Unknown web-search provider "${choice}". Choose one of: auto, ${WEB_SEARCH_PROVIDERS.join(", ")}.`,
      );
    }
    if (choice === "brave" && !env.BRAVE_API_KEY?.trim()) {
      throw new Error("Provider 'brave' requires BRAVE_API_KEY.");
    }
    if (choice === "tavily" && !env.TAVILY_API_KEY?.trim()) {
      throw new Error("Provider 'tavily' requires TAVILY_API_KEY.");
    }
    if (choice === "exa" && !env.EXA_API_KEY?.trim()) {
      throw new Error("Provider 'exa' requires EXA_API_KEY.");
    }
    if (choice === "serper" && !env.SERPER_API_KEY?.trim()) {
      throw new Error("Provider 'serper' requires SERPER_API_KEY.");
    }
    if (choice === "searxng" && !resolveSearxngUrl(searxngUrl, env)) {
      throw new Error(
        "Provider 'searxng' requires --searxng-url, HARNERY_SEARXNG_URL, or SEARXNG_URL.",
      );
    }
    return choice;
  }

  if (env.BRAVE_API_KEY?.trim()) return "brave";
  if (env.TAVILY_API_KEY?.trim()) return "tavily";
  if (env.EXA_API_KEY?.trim()) return "exa";
  if (env.SERPER_API_KEY?.trim()) return "serper";
  if (resolveSearxngUrl(searxngUrl, env)) return "searxng";
  return "duckduckgo";
}

function parseJsonBody(body: string, provider: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(body) as unknown;
    if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // Fall through to error below.
  }
  throw new Error(`${provider} returned an invalid JSON response.`);
}

async function searchBrave(
  query: string,
  limit: number,
  apiKey: string,
  fetchFn: typeof fetchWithJar,
  signal: AbortSignal,
): Promise<WebSearchResultItem[]> {
  const url = `https://api.search.brave.com/res/v1/web/search?${new URLSearchParams({
    q: query,
    count: String(limit),
  }).toString()}`;
  const res = await fetchFn(url, {
    headers: { Accept: "application/json", "X-Subscription-Token": apiKey },
    signal,
  });
  if (res.status >= 400) throw new Error(`Brave Search API failed: HTTP ${res.status}`);
  const data = parseJsonBody(res.body, "Brave Search");
  const web = (data.web as { results?: Array<Record<string, unknown>> } | undefined)?.results ?? [];
  return collectResults(
    web.map((item) => ({ title: item.title, url: item.url, snippet: item.description })),
    limit,
  );
}

async function searchTavily(
  query: string,
  limit: number,
  apiKey: string,
  fetchFn: typeof fetchWithJar,
  signal: AbortSignal,
): Promise<WebSearchResultItem[]> {
  const res = await fetchFn("https://api.tavily.com/search", {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify({
      api_key: apiKey,
      query,
      max_results: limit,
      search_depth: "basic",
    }),
    signal,
  });
  if (res.status >= 400) throw new Error(`Tavily Search API failed: HTTP ${res.status}`);
  const data = parseJsonBody(res.body, "Tavily");
  const rows = Array.isArray(data.results) ? (data.results as Array<Record<string, unknown>>) : [];
  return collectResults(
    rows.map((item) => ({ title: item.title, url: item.url, snippet: item.content })),
    limit,
  );
}

async function searchExa(
  query: string,
  limit: number,
  apiKey: string,
  fetchFn: typeof fetchWithJar,
  signal: AbortSignal,
): Promise<WebSearchResultItem[]> {
  const res = await fetchFn("https://api.exa.ai/search", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json",
      "x-api-key": apiKey,
    },
    body: JSON.stringify({
      query,
      numResults: limit,
      contents: { highlights: { numSentences: 2 } },
    }),
    signal,
  });
  if (res.status >= 400) throw new Error(`Exa Search API failed: HTTP ${res.status}`);
  const data = parseJsonBody(res.body, "Exa");
  const rows = Array.isArray(data.results) ? (data.results as Array<Record<string, unknown>>) : [];
  return collectResults(
    rows.map((item) => {
      const highlights = Array.isArray(item.highlights)
        ? item.highlights.filter((h): h is string => typeof h === "string").join(" ")
        : undefined;
      return {
        title: item.title,
        url: item.url,
        snippet: highlights || item.text || item.summary,
      };
    }),
    limit,
  );
}

async function searchSerper(
  query: string,
  limit: number,
  apiKey: string,
  fetchFn: typeof fetchWithJar,
  signal: AbortSignal,
): Promise<WebSearchResultItem[]> {
  const res = await fetchFn("https://google.serper.dev/search", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json",
      "X-API-KEY": apiKey,
    },
    body: JSON.stringify({ q: query, num: limit }),
    signal,
  });
  if (res.status >= 400) throw new Error(`Serper Search API failed: HTTP ${res.status}`);
  const data = parseJsonBody(res.body, "Serper");
  const rows = Array.isArray(data.organic) ? (data.organic as Array<Record<string, unknown>>) : [];
  return collectResults(
    rows.map((item) => ({ title: item.title, url: item.link, snippet: item.snippet })),
    limit,
  );
}

async function searchSearxng(
  query: string,
  limit: number,
  baseUrl: string,
  fetchFn: typeof fetchWithJar,
  signal: AbortSignal,
): Promise<WebSearchResultItem[]> {
  const url = `${baseUrl}/search?${new URLSearchParams({ q: query, format: "json" }).toString()}`;
  const res = await fetchFn(url, {
    headers: { Accept: "application/json" },
    redirect: "manual",
    signal,
  });
  if (res.status >= 300 && res.status < 400) {
    throw new Error('SearXNG returned a redirect (remove "!!" bang shortcuts from the query).');
  }
  if (res.status >= 400) throw new Error(`SearXNG search failed: HTTP ${res.status}`);
  const data = parseJsonBody(res.body, "SearXNG");
  const rows = Array.isArray(data.results) ? (data.results as Array<Record<string, unknown>>) : [];
  return collectResults(
    rows.map((item) => ({ title: item.title, url: item.url, snippet: item.content })),
    limit,
  );
}

async function searchDuckDuckGo(
  query: string,
  limit: number,
  fetchFn: typeof fetchWithJar,
  transport: WebSearchOptions["transport"],
  signal: AbortSignal,
): Promise<WebSearchResultItem[]> {
  const url = `https://html.duckduckgo.com/html/?${new URLSearchParams({ q: query }).toString()}`;
  const res = await fetchFn(url, {
    transport: transport ?? createImpersonateTransport(),
    impersonate: DEFAULT_IMPERSONATE_PROFILE,
    signal,
  });
  if (res.status >= 400) {
    throw new Error(`DuckDuckGo HTML search failed: HTTP ${res.status}`);
  }
  return parseDuckDuckGoHtml(res.body, limit);
}

export async function runWebSearch(
  rawQuery: string,
  opts: WebSearchOptions = {},
): Promise<WebSearchResponse> {
  const query = rawQuery.trim();
  if (!query) throw new Error("Search query cannot be empty.");

  const limit = Math.max(1, Math.min(Math.floor(opts.limit ?? DEFAULT_LIMIT), MAX_LIMIT));
  const env = opts.env ?? process.env;
  const provider = resolveWebSearchProvider(opts.provider ?? "auto", env, opts.searxngUrl);
  const fetchFn = opts.fetchFn ?? fetchWithJar;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;

  const ac = new AbortController();
  const onParentAbort = () => ac.abort();
  opts.signal?.addEventListener("abort", onParentAbort, { once: true });
  const timer = setTimeout(() => ac.abort(), timeoutMs);

  try {
    let results: WebSearchResultItem[];
    if (provider === "brave") {
      results = await searchBrave(query, limit, env.BRAVE_API_KEY!.trim(), fetchFn, ac.signal);
    } else if (provider === "tavily") {
      results = await searchTavily(query, limit, env.TAVILY_API_KEY!.trim(), fetchFn, ac.signal);
    } else if (provider === "exa") {
      results = await searchExa(query, limit, env.EXA_API_KEY!.trim(), fetchFn, ac.signal);
    } else if (provider === "serper") {
      results = await searchSerper(query, limit, env.SERPER_API_KEY!.trim(), fetchFn, ac.signal);
    } else if (provider === "searxng") {
      const baseUrl = resolveSearxngUrl(opts.searxngUrl, env)!;
      results = await searchSearxng(query, limit, baseUrl, fetchFn, ac.signal);
    } else {
      results = await searchDuckDuckGo(query, limit, fetchFn, opts.transport, ac.signal);
    }
    return { query, provider, results };
  } finally {
    clearTimeout(timer);
    opts.signal?.removeEventListener("abort", onParentAbort);
  }
}

export function formatWebSearchText(response: WebSearchResponse): string {
  if (response.results.length === 0) {
    return `No results found (provider: ${response.provider}).`;
  }
  return response.results
    .map((item) => {
      const lines = [`${item.rank}. ${item.title}`, `   ${item.url}`];
      if (item.snippet) lines.push(`   ${item.snippet}`);
      return lines.join("\n");
    })
    .join("\n\n");
}
