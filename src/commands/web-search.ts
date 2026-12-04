import type { Command } from "commander";
import type { EmitContext, HarneryProgramContext } from "../commander.ts";
import { commandPaceGate } from "../lib/pace/index.ts";
import {
  formatWebSearchText,
  resolveWebSearchProvider,
  runWebSearch,
  WEB_SEARCH_PROVIDERS,
  type WebSearchProviderChoice,
} from "../lib/web-search/index.ts";

interface WebSearchOpts {
  limit: string;
  provider: string;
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
    .command("web-search <query...>")
    .description(
      "Search the public web. Auto-selects configured API keys (Brave, Tavily, Exa, Serper), " +
        "then HARNERY_SEARXNG_URL, then a zero-config DuckDuckGo HTML fallback.",
    )
    .option("-l, --limit <n>", "Maximum number of results (1-20)", "8")
    .option(
      "--provider <name>",
      `Search backend: auto | ${WEB_SEARCH_PROVIDERS.join(" | ")}`,
      "auto",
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
    .option("--json", "Output normalized JSON ({ query, provider, results })")
    .action(async (queryParts: string[], opts: WebSearchOpts) => {
      try {
        const query = queryParts.join(" ").trim();
        if (!query) throw new Error("Search query cannot be empty.");

        const limit = Number.parseInt(opts.limit, 10);
        if (!Number.isInteger(limit) || limit < 1 || limit > 20) {
          throw new Error("--limit must be a whole number from 1 to 20.");
        }
        const timeoutMs = Number.parseInt(opts.timeout, 10);
        if (!Number.isInteger(timeoutMs) || timeoutMs < 100) {
          throw new Error("--timeout must be at least 100 ms.");
        }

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
