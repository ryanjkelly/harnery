import type { FetchTransport, fetchWithJar } from "../http/index.ts";

export const WEB_SEARCH_PROVIDERS = [
  "brave",
  "tavily",
  "exa",
  "serper",
  "searxng",
  "duckduckgo",
] as const;

export type WebSearchProviderName = (typeof WEB_SEARCH_PROVIDERS)[number];
export type WebSearchProviderChoice = "auto" | WebSearchProviderName;

export interface WebSearchResultItem {
  rank: number;
  title: string;
  url: string;
  snippet?: string;
}

export interface WebSearchResponse {
  query: string;
  provider: WebSearchProviderName;
  results: WebSearchResultItem[];
}

export interface WebSearchOptions {
  /** Maximum results to return (1-20). Default 8. */
  limit?: number;
  /** Provider selection: `auto` (default) or an explicit provider name. */
  provider?: WebSearchProviderChoice;
  /** Base URL for a SearXNG instance (overrides HARNERY_SEARXNG_URL / SEARXNG_URL). */
  searxngUrl?: string;
  /** Request timeout in milliseconds. Default 15000. */
  timeoutMs?: number;
  /** Optional abort signal. */
  signal?: AbortSignal;
  /** Environment variables map (defaults to `process.env`). */
  env?: Record<string, string | undefined>;
  /** Optional custom TLS transport for the DuckDuckGo HTML fallback. */
  transport?: FetchTransport;
  /** Override `fetchWithJar` for deterministic tests. */
  fetchFn?: typeof fetchWithJar;
}
