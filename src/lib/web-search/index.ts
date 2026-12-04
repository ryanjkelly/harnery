export {
  bootstrapConfidenceInterval,
  formatWebSearchBenchTable,
  parseWebSearchBenchCorpus,
  runWebSearchBenchmark,
  scoreBenchCase,
  type WebSearchBenchCase,
  type WebSearchBenchCaseResult,
  type WebSearchBenchOptions,
  type WebSearchBenchProviderSummary,
  type WebSearchBenchReport,
} from "./bench.ts";
export { decodeDuckDuckGoHref, parseDuckDuckGoHtml } from "./duckduckgo.ts";
export {
  formatWebSearchText,
  resolveSearxngUrl,
  resolveWebSearchProvider,
  runWebSearch,
} from "./providers.ts";
export {
  WEB_SEARCH_PROVIDERS,
  type WebSearchOptions,
  type WebSearchProviderChoice,
  type WebSearchProviderName,
  type WebSearchResponse,
  type WebSearchResultItem,
} from "./types.ts";
