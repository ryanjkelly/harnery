import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHarneryProgram, type EmitContext } from "../commander.ts";

function captureEmit(): {
  emit: EmitContext;
  data: unknown[];
  text: string[];
} {
  const data: unknown[] = [];
  const text: string[] = [];
  return {
    data,
    text,
    emit: {
      config: () => {},
      data: (payload) => data.push(payload),
      rows: () => {},
      text: (value) => text.push(value),
      file: () => {},
      error: (error) => {
        throw error;
      },
      log: () => {},
      setExitCode: () => {},
    },
  };
}

describe("web-search command", () => {
  test("joins multi-word queries and emits normalized JSON through impersonateTransport", async () => {
    const seenUrls: string[] = [];
    const captured = captureEmit();
    await createHarneryProgram({
      emit: captured.emit,
      context: {
        impersonateTransport: async (req) => {
          seenUrls.push(req.url);
          const html =
            '<div class="result"><a class="result__a" href="https://example.com/a">Alpha</a><a class="result__snippet">First snippet</a></div>';
          return {
            status: 200,
            statusText: "OK",
            url: req.url,
            headers: { "content-type": "text/html" },
            body: new TextEncoder().encode(html),
          };
        },
      },
    }).parseAsync(
      [
        "web-search",
        "bun",
        "tls",
        "impersonate",
        "--provider",
        "duckduckgo",
        "--no-pace",
        "--json",
      ],
      { from: "user" },
    );

    expect(seenUrls[0]).toBe("https://html.duckduckgo.com/html/?q=bun+tls+impersonate");
    expect(captured.data).toEqual([
      {
        query: "bun tls impersonate",
        provider: "duckduckgo",
        results: [
          {
            rank: 1,
            title: "Alpha",
            url: "https://example.com/a",
            snippet: "First snippet",
          },
        ],
      },
    ]);
  });

  test("validates --limit range cleanly", async () => {
    const captured = captureEmit();
    await expect(
      createHarneryProgram({ emit: captured.emit }).parseAsync(
        ["web-search", "hello", "--limit", "50", "--no-pace"],
        { from: "user" },
      ),
    ).rejects.toMatchObject({
      code: "web_search_error",
      message: expect.stringContaining("--limit must be a whole number from 1 to 20"),
    });
  });

  test("runs --bench against a JSONL corpus and emits a benchmark report", async () => {
    const dir = mkdtempSync(join(tmpdir(), "harnery-web-search-bench-"));
    const corpusPath = join(dir, "corpus.jsonl");
    writeFileSync(corpusPath, '{"id":"q1","query":"bun","expectedDomains":["bun.sh"]}\n', "utf8");
    const captured = captureEmit();
    try {
      await createHarneryProgram({
        emit: captured.emit,
        context: {
          impersonateTransport: async (req) => ({
            status: 200,
            statusText: "OK",
            url: req.url,
            headers: { "content-type": "text/html" },
            body: new TextEncoder().encode(
              '<div class="result"><a class="result__a" href="https://bun.sh/">Bun</a></div>',
            ),
          }),
        },
      }).parseAsync(
        ["web-search", "--bench", corpusPath, "--providers", "duckduckgo", "--no-pace", "--json"],
        { from: "user" },
      );
      expect(captured.data[0]).toMatchObject({
        caseCount: 1,
        providers: [expect.objectContaining({ provider: "duckduckgo", hits: 1, hitRate: 1 })],
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
