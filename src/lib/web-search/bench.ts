/**
 * Fixed-harness search provider benchmarking.
 *
 * Evaluates multiple `web-search` backends against the same query corpus,
 * result limit, and timeout so hit rate, MRR, latency, and error rates stay
 * directly comparable across providers.
 */

import { runWebSearch } from "./providers.ts";
import type { WebSearchOptions, WebSearchProviderName, WebSearchResponse } from "./types.ts";

export interface WebSearchBenchCase {
  id: string;
  query: string;
  /** Match if any returned URL contains one of these substrings (case-insensitive). */
  expectedUrls?: string[];
  /** Match if any returned URL's hostname matches one of these domains (ignoring leading www.). */
  expectedDomains?: string[];
  /** Match if any returned title or snippet contains one of these phrases (case-insensitive). */
  expectedPhrases?: string[];
}

export interface WebSearchBenchCaseResult {
  id: string;
  query: string;
  hit: boolean;
  hitRank: number | null;
  reciprocalRank: number;
  resultCount: number;
  elapsedMs: number;
  error?: string;
}

export interface WebSearchBenchProviderSummary {
  provider: WebSearchProviderName;
  total: number;
  hits: number;
  hitRate: number;
  hitRateCi95: [number, number];
  mrr: number;
  emptyCount: number;
  errorCount: number;
  medianMs: number;
  p95Ms: number;
  cases: WebSearchBenchCaseResult[];
}

export interface WebSearchBenchReport {
  limit: number;
  caseCount: number;
  providers: WebSearchBenchProviderSummary[];
}

export interface WebSearchBenchOptions
  extends Pick<
    WebSearchOptions,
    "limit" | "searxngUrl" | "timeoutMs" | "env" | "transport" | "fetchFn"
  > {
  /** Override `runWebSearch` in tests. */
  searchFn?: typeof runWebSearch;
  /** Optional hook called before each query (for pacing on keyless providers). */
  beforeQuery?: (provider: WebSearchProviderName, query: string) => Promise<void> | void;
  /** Deterministic bootstrap PRNG seed. Default 42. */
  seed?: number;
}

function normalizeHost(rawUrl: string): string | null {
  try {
    return new URL(rawUrl).hostname.toLowerCase().replace(/^www\./, "");
  } catch {
    return null;
  }
}

export function scoreBenchCase(
  benchCase: WebSearchBenchCase,
  response: WebSearchResponse,
): { hit: boolean; hitRank: number | null; reciprocalRank: number } {
  const urls = (benchCase.expectedUrls ?? []).map((u) => u.trim().toLowerCase()).filter(Boolean);
  const domains = (benchCase.expectedDomains ?? [])
    .map((d) =>
      d
        .trim()
        .toLowerCase()
        .replace(/^www\./, ""),
    )
    .filter(Boolean);
  const phrases = (benchCase.expectedPhrases ?? [])
    .map((p) => p.trim().toLowerCase())
    .filter(Boolean);
  const hasExpectation = urls.length > 0 || domains.length > 0 || phrases.length > 0;

  for (const item of response.results) {
    if (!hasExpectation) {
      return { hit: true, hitRank: item.rank, reciprocalRank: 1 / item.rank };
    }
    const lowerUrl = item.url.toLowerCase();
    const host = normalizeHost(item.url);
    const haystack = `${item.title} ${item.snippet ?? ""}`.toLowerCase();

    const matchedUrl = urls.some((u) => lowerUrl.includes(u));
    const matchedDomain =
      host !== null && domains.some((d) => host === d || host.endsWith(`.${d}`));
    const matchedPhrase = phrases.some((p) => haystack.includes(p));

    if (matchedUrl || matchedDomain || matchedPhrase) {
      return { hit: true, hitRank: item.rank, reciprocalRank: 1 / item.rank };
    }
  }

  return { hit: false, hitRank: null, reciprocalRank: 0 };
}

function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function bootstrapConfidenceInterval(
  values: readonly number[],
  iterations = 1000,
  seed = 42,
): [number, number] {
  if (values.length === 0) return [0, 0];
  if (values.length === 1) {
    const v = values[0] ?? 0;
    return [v, v];
  }
  const rng = mulberry32(seed);
  const means: number[] = [];
  for (let i = 0; i < iterations; i++) {
    let sum = 0;
    for (let j = 0; j < values.length; j++) {
      const idx = Math.floor(rng() * values.length);
      sum += values[idx] ?? 0;
    }
    means.push(sum / values.length);
  }
  means.sort((a, b) => a - b);
  const low = means[Math.floor(iterations * 0.025)] ?? 0;
  const high = means[Math.floor(iterations * 0.975)] ?? 0;
  return [Number(low.toFixed(4)), Number(high.toFixed(4))];
}

function percentile(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * p) - 1));
  return Math.round(sorted[idx] ?? 0);
}

/** Parse a JSON array or JSONL corpus of benchmark cases. */
export function parseWebSearchBenchCorpus(raw: string): WebSearchBenchCase[] {
  const trimmed = raw.trim();
  if (!trimmed) throw new Error("Benchmark corpus file is empty.");

  let rawItems: unknown[];
  if (trimmed.startsWith("[")) {
    const parsed = JSON.parse(trimmed) as unknown;
    if (!Array.isArray(parsed)) throw new Error("JSON benchmark corpus must be an array.");
    rawItems = parsed;
  } else {
    rawItems = trimmed
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line.length > 0 && !line.startsWith("#"))
      .map((line) => JSON.parse(line) as unknown);
  }

  return rawItems.map((item, idx) => {
    if (typeof item !== "object" || item === null) {
      throw new Error(`Benchmark case ${idx + 1} must be a JSON object.`);
    }
    const obj = item as Record<string, unknown>;
    const query = typeof obj.query === "string" ? obj.query.trim() : "";
    if (!query) throw new Error(`Benchmark case ${idx + 1} is missing a non-empty "query".`);
    const id = typeof obj.id === "string" && obj.id.trim() ? obj.id.trim() : `case-${idx + 1}`;
    const strList = (val: unknown): string[] | undefined =>
      Array.isArray(val) ? val.filter((v): v is string => typeof v === "string") : undefined;
    return {
      id,
      query,
      expectedUrls: strList(obj.expectedUrls),
      expectedDomains: strList(obj.expectedDomains),
      expectedPhrases: strList(obj.expectedPhrases),
    };
  });
}

export async function runWebSearchBenchmark(
  cases: readonly WebSearchBenchCase[],
  providers: readonly WebSearchProviderName[],
  opts: WebSearchBenchOptions = {},
): Promise<WebSearchBenchReport> {
  if (cases.length === 0) throw new Error("Benchmark requires at least one query case.");
  if (providers.length === 0) throw new Error("Benchmark requires at least one provider.");

  const limit = opts.limit ?? 8;
  const searchFn = opts.searchFn ?? runWebSearch;
  const summaries: WebSearchBenchProviderSummary[] = [];

  for (const provider of providers) {
    const caseResults: WebSearchBenchCaseResult[] = [];
    for (const benchCase of cases) {
      await opts.beforeQuery?.(provider, benchCase.query);
      const started = performance.now();
      try {
        const res = await searchFn(benchCase.query, {
          limit,
          provider,
          searxngUrl: opts.searxngUrl,
          timeoutMs: opts.timeoutMs,
          env: opts.env,
          transport: opts.transport,
          fetchFn: opts.fetchFn,
        });
        const elapsedMs = Math.round(performance.now() - started);
        const scored = scoreBenchCase(benchCase, res);
        caseResults.push({
          id: benchCase.id,
          query: benchCase.query,
          hit: scored.hit,
          hitRank: scored.hitRank,
          reciprocalRank: scored.reciprocalRank,
          resultCount: res.results.length,
          elapsedMs,
        });
      } catch (err: unknown) {
        const elapsedMs = Math.round(performance.now() - started);
        caseResults.push({
          id: benchCase.id,
          query: benchCase.query,
          hit: false,
          hitRank: null,
          reciprocalRank: 0,
          resultCount: 0,
          elapsedMs,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }

    const total = caseResults.length;
    const hitFlags: number[] = caseResults.map((r) => (r.hit ? 1 : 0));
    const hits = hitFlags.reduce((a, b) => a + b, 0);
    const mrr = caseResults.reduce((sum, r) => sum + r.reciprocalRank, 0) / total;
    const emptyCount = caseResults.filter((r) => !r.error && r.resultCount === 0).length;
    const errorCount = caseResults.filter((r) => Boolean(r.error)).length;
    const latencies = caseResults.map((r) => r.elapsedMs).sort((a, b) => a - b);

    summaries.push({
      provider,
      total,
      hits,
      hitRate: Number((hits / total).toFixed(4)),
      hitRateCi95: bootstrapConfidenceInterval(hitFlags, 1000, opts.seed ?? 42),
      mrr: Number(mrr.toFixed(4)),
      emptyCount,
      errorCount,
      medianMs: percentile(latencies, 0.5),
      p95Ms: percentile(latencies, 0.95),
      cases: caseResults,
    });
  }

  return { limit, caseCount: cases.length, providers: summaries };
}

export function formatWebSearchBenchTable(report: WebSearchBenchReport): string {
  const header = `Provider       Hit@${report.limit}        95% CI           MRR     Median   P95      Errors`;
  const divider = "-".repeat(header.length);
  const rows = report.providers.map((p) => {
    const pct = `${Math.round(p.hitRate * 100)}%`;
    const hitsStr = `${p.hits}/${p.total} (${pct})`;
    const ciStr = `[${Math.round(p.hitRateCi95[0] * 100)}%..${Math.round(p.hitRateCi95[1] * 100)}%]`;
    return [
      p.provider.padEnd(14),
      hitsStr.padEnd(14),
      ciStr.padEnd(16),
      p.mrr.toFixed(3).padEnd(8),
      `${p.medianMs}ms`.padEnd(9),
      `${p.p95Ms}ms`.padEnd(9),
      String(p.errorCount),
    ].join("");
  });
  return [header, divider, ...rows].join("\n");
}
