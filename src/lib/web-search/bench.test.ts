import { describe, expect, test } from "bun:test";
import {
  bootstrapConfidenceInterval,
  formatWebSearchBenchTable,
  parseWebSearchBenchCorpus,
  runWebSearchBenchmark,
  scoreBenchCase,
} from "./bench.ts";
import type { WebSearchProviderName } from "./types.ts";

describe("parseWebSearchBenchCorpus", () => {
  test("parses both JSON arrays and JSONL with comments", () => {
    const jsonl = `# comment\n{"id":"q1","query":"bun","expectedDomains":["bun.sh"]}\n{"query":"node","expectedPhrases":["V8"]}\n`;
    const cases = parseWebSearchBenchCorpus(jsonl);
    expect(cases).toHaveLength(2);
    expect(cases[0]).toEqual({
      id: "q1",
      query: "bun",
      expectedUrls: undefined,
      expectedDomains: ["bun.sh"],
      expectedPhrases: undefined,
    });
    expect(cases[1]?.id).toBe("case-2");

    const fromArray = parseWebSearchBenchCorpus(JSON.stringify([{ query: "ts" }]));
    expect(fromArray[0]?.query).toBe("ts");
  });
});

describe("scoreBenchCase and bootstrapConfidenceInterval", () => {
  test("scores URL, domain, and phrase matches and computes reciprocal rank", () => {
    const res = {
      query: "bun",
      provider: "duckduckgo" as const,
      results: [
        {
          rank: 1,
          title: "Blog",
          url: "https://other.example/post",
          snippet: "mentions something",
        },
        { rank: 2, title: "Bun Runtime", url: "https://www.bun.sh/docs", snippet: "fast JS" },
      ],
    };
    expect(scoreBenchCase({ id: "1", query: "bun", expectedDomains: ["bun.sh"] }, res)).toEqual({
      hit: true,
      hitRank: 2,
      reciprocalRank: 0.5,
    });
    expect(scoreBenchCase({ id: "2", query: "bun", expectedUrls: ["missing.org"] }, res)).toEqual({
      hit: false,
      hitRank: null,
      reciprocalRank: 0,
    });
  });

  test("bootstrap 95% CI is deterministic and bounded in [0, 1]", () => {
    const ci1 = bootstrapConfidenceInterval([1, 1, 0, 1, 0, 1], 500, 7);
    const ci2 = bootstrapConfidenceInterval([1, 1, 0, 1, 0, 1], 500, 7);
    expect(ci1).toEqual(ci2);
    expect(ci1[0]).toBeGreaterThanOrEqual(0);
    expect(ci1[1]).toBeLessThanOrEqual(1);
    expect(ci1[0]).toBeLessThanOrEqual(ci1[1]);
  });
});

describe("runWebSearchBenchmark", () => {
  test("compares multiple providers against the same corpus and formats a summary table", async () => {
    const cases = [
      { id: "c1", query: "bun", expectedDomains: ["bun.sh"] },
      { id: "c2", query: "node", expectedDomains: ["nodejs.org"] },
    ];
    const providers: WebSearchProviderName[] = ["duckduckgo", "brave"];
    const report = await runWebSearchBenchmark(cases, providers, {
      limit: 5,
      searchFn: async (query, opts) => {
        if (opts?.provider === "brave") {
          return {
            query,
            provider: "brave",
            results: [
              {
                rank: 1,
                title: query,
                url: query === "bun" ? "https://bun.sh/" : "https://nodejs.org/",
              },
            ],
          };
        }
        if (query === "node") throw new Error("rate limited");
        return {
          query,
          provider: "duckduckgo",
          results: [{ rank: 1, title: "Bun", url: "https://bun.sh/" }],
        };
      },
    });

    expect(report.caseCount).toBe(2);
    const ddg = report.providers.find((p) => p.provider === "duckduckgo")!;
    const brave = report.providers.find((p) => p.provider === "brave")!;
    expect(ddg.hits).toBe(1);
    expect(ddg.errorCount).toBe(1);
    expect(ddg.mrr).toBe(0.5);
    expect(brave.hits).toBe(2);
    expect(brave.hitRate).toBe(1);
    expect(brave.mrr).toBe(1);

    const table = formatWebSearchBenchTable(report);
    expect(table).toContain("Hit@5");
    expect(table).toContain("duckduckgo");
    expect(table).toContain("brave");
  });
});
