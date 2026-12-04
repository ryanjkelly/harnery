import { describe, expect, test } from "bun:test";
import { htmlToMarkdown } from "./client.ts";
import { extractQueryHighlights } from "./highlights.ts";

describe("extractQueryHighlights", () => {
  const doc = [
    "# Product Guide",
    "",
    "Introductory overview about general usage and setup.",
    "",
    "## Installation",
    "",
    "Run npm install to add the package to your project.",
    "",
    "## Pricing and Rate Limits",
    "",
    "Starter accounts include 1,000 monthly requests at no charge.",
    "",
    "Standard pricing is $5 per 1,000 requests with a rate limit of 60 requests per minute.",
    "",
    "## Changelog",
    "",
    "Version 2.0 added streaming support and removed legacy XML output.",
  ].join("\n");

  test("returns only relevant passages with active heading context in document order", () => {
    const res = extractQueryHighlights(doc, "pricing rate limit", 400);
    expect(res.matchedBlocks).toBeGreaterThanOrEqual(1);
    expect(res.output).toContain("## Pricing and Rate Limits");
    expect(res.output).toContain("$5 per 1,000 requests");
    expect(res.output).not.toContain("legacy XML output");
    expect(res.output).not.toContain("Run npm install");
  });

  test("enforces maxChars budget and preserves at least the best match when budget is tight", () => {
    const res = extractQueryHighlights(doc, "pricing rate limit", 110);
    expect(res.output.length).toBeLessThanOrEqual(110);
    expect(res.truncated).toBe(true);
    expect(res.matchedBlocks).toBe(1);
  });

  test("reports a clear notice when no block matches the query", () => {
    const res = extractQueryHighlights(doc, "quantum cryptography", 400);
    expect(res.matchedBlocks).toBe(0);
    expect(res.output).toContain("No passages matched query");
  });

  test("integrates with htmlToMarkdown via opts.query", async () => {
    const html = `<!doctype html><html><head><title>API Docs</title></head><body>
      <article>
        <h1>API Docs</h1>
        <p>${"Unrelated background prose about onboarding and company history. ".repeat(15)}</p>
        <h2>Authentication</h2>
        <p>Send your bearer token in the Authorization header on every HTTPS request.</p>
        <h2>Webhooks</h2>
        <p>${"More unrelated prose about retry schedules and payload signatures. ".repeat(15)}</p>
      </article>
    </body></html>`;
    const r = await htmlToMarkdown(html, { query: "bearer token Authorization", maxChars: 300 });
    expect(r.output).toContain("bearer token");
    expect(r.output).not.toContain("company history");
    expect(r.rawLength).toBeGreaterThan(r.output.length);
  });
});
