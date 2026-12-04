import { readFileSync } from "node:fs";
import type { Command } from "commander";
import type { EmitContext, HarneryProgramContext } from "../commander.ts";
import { commandPaceGate } from "../lib/pace/index.ts";
import {
  formatWebSearchBenchTable,
  formatWebSearchText,
  parseWebSearchBenchCorpus,
  resolveWebSearchProvider,
  runWebSearch,
  runWebSearchBenchmark,
  WEB_SEARCH_PROVIDERS,
  type WebSearchProviderChoice,
  type WebSearchProviderName,
} from "../lib/web-search/index.ts";

interface WebSearchOpts {
  limit: string;
  provider: string;
  providers?: string;
  bench?: string;
  searxngUrl?: string;
  timeout: string;
  pace?: boolean;
  json?: boolean;
}

export function registerWebSearchCommand(
  program: Command,
  emit: EmitContext,
  context?: HarneryProgramContext,
): void {
  program
    .command("web-search [query...]")
    .description(
      "Search the public web or benchmark search providers against a query corpus. " +
        "Auto-selects configured API keys (Brave, Tavily, Exa, Serper), then HARNERY_SEARXNG_URL, then a zero-config DuckDuckGo HTML fallback.",
    )
    .option("-l, --limit <n>", "Maximum number of results (1-20)", "8")
    .option(
      "--provider <name>",
      `Search backend: auto | ${WEB_SEARCH_PROVIDERS.join(" | ")}`,
      "auto",
    )
    .option(
      "--bench <corpus-file>",
      "Run a fixed-harness benchmark over a JSON array or JSONL corpus of query cases",
    )
    .option(
      "--providers <list>",
      `Comma-separated providers for --bench (default: auto-resolved provider; options: ${WEB_SEARCH_PROVIDERS.join(",")})`,
    )
    .option(
      "--searxng-url <url>",
      "Base URL of a SearXNG instance (overrides HARNERY_SEARXNG_URL / SEARXNG_URL)",
    )
    .option("--timeout <ms>", "Request timeout in milliseconds", "15000")
    .option(
      "--no-pace",
      "Skip the human-pace gap for the keyless HTML fallback. HARNERY_PACE=off disables it machine-wide.",
    )
    .option("--json", "Output normalized JSON")
    .action(async (queryParts: string[], opts: WebSearchOpts) => {
      try {
        const limit = Number.parseInt(opts.limit, 10);
        if (!Number.isInteger(limit) || limit < 1 || limit > 20) {
          throw new Error("--limit must be a whole number from 1 to 20.");
        }
        const timeoutMs = Number.parseInt(opts.timeout, 10);
        if (!Number.isInteger(timeoutMs) || timeoutMs < 100) {
          throw new Error("--timeout must be at least 100 ms.");
        }

        if (opts.bench) {
          const corpus = parseWebSearchBenchCorpus(readFileSync(opts.bench, "utf8"));
          const rawProviders = opts.providers
            ? opts.providers
                .split(",")
                .map((p) => p.trim().toLowerCase())
                .filter(Boolean)
            : [
                resolveWebSearchProvider(
                  opts.provider.trim().toLowerCase() as WebSearchProviderChoice,
                  process.env,
                  opts.searxngUrl,
                ),
              ];
          const providers: WebSearchProviderName[] = rawProviders.map((name) =>
            resolveWebSearchProvider(name as WebSearchProviderChoice, process.env, opts.searxngUrl),
          );
          const pace = commandPaceGate(opts.pace !== false, (msg) => emit.log(msg, "info"));
          const report = await runWebSearchBenchmark(corpus, providers, {
            limit,
            searxngUrl: opts.searxngUrl,
            timeoutMs,
            transport: context?.impersonateTransport,
            beforeQuery: async (provider) => {
              if (provider === "duckduckgo") {
                await pace?.before("https://html.duckduckgo.com/html/");
              }
            },
          });
          if (opts.json) {
            emit.data(report);
            return;
          }
          emit.text(formatWebSearchBenchTable(report));
          return;
        }

        const query = queryParts.join(" ").trim();
        if (!query)
          throw new Error("Search query cannot be empty (or pass --bench <corpus-file>).");

        const providerChoice = opts.provider.trim().toLowerCase() as WebSearchProviderChoice;
        const resolved = resolveWebSearchProvider(providerChoice, process.env, opts.searxngUrl);
        if (resolved === "duckduckgo") {
          await commandPaceGate(opts.pace !== false, (msg) => emit.log(msg, "info"))?.before(
            "https://html.duckduckgo.com/html/",
          );
        }

        const result = await runWebSearch(query, {
          limit,
          provider: resolved,
          searxngUrl: opts.searxngUrl,
          timeoutMs,
          transport: context?.impersonateTransport,
        });

        if (opts.json) {
          emit.data(result);
          return;
        }
        emit.text(formatWebSearchText(result));
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        emit.error({ code: "web_search_error", message: msg });
        process.exit(1);
      }
    });
}
