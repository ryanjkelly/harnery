import { describe, expect, test } from "bun:test";
import { htmlToMarkdown, largestSrcsetCandidate } from "./client.ts";

const article = (inner: string) =>
  `<html><head><title>Field notes</title></head><body><article><h1>Field notes</h1>` +
  `<p>${"The survey covered the northern ridge and recorded every nesting site. ".repeat(8)}</p>` +
  `${inner}<p>${"Counts were higher than the previous season across all plots. ".repeat(8)}</p>` +
  `</article></body></html>`;

describe("inline base64 images", () => {
  test("replaces the payload with alt text and keeps the budget for prose", async () => {
    const payload = "A".repeat(200_000);
    const html = article(`<p><img alt="Ridge map" src="data:image/png;base64,${payload}"></p>`);
    const result = await htmlToMarkdown(html, { url: "https://example.com/notes" });
    // Turndown escapes the brackets; the markdown renders as "[Image: Ridge map]".
    expect(result.output).toContain("\\[Image: Ridge map\\]");
    expect(result.output).not.toContain("AAAA");
    expect(result.output).toContain("Counts were higher");
    expect(result.output.length).toBeLessThan(5_000);
  });

  test("drops an inline base64 image that has no alt text", async () => {
    const html = article(`<p><img src="data:image/jpeg;base64,/9j/${"B".repeat(5_000)}"></p>`);
    const result = await htmlToMarkdown(html);
    expect(result.output).not.toContain("data:image");
    expect(result.output).not.toContain("BBBB");
  });
});

describe("srcset", () => {
  test("chooses the widest w candidate, else the densest x candidate", () => {
    expect(largestSrcsetCandidate("small.jpg 480w, large.jpg 1200w, mid.jpg 800w")).toBe(
      "large.jpg",
    );
    expect(largestSrcsetCandidate("a.png, b.png 2x,c.png 3x")).toBe("c.png");
    expect(largestSrcsetCandidate("/img?w=1,2 1x, /img?w=3,4 2x")).toBe("/img?w=3,4");
    expect(largestSrcsetCandidate("")).toBeNull();
  });

  test("points img src at the largest candidate, resolved against the page URL", async () => {
    const html = article(
      `<p><img alt="Plot" src="thumb.jpg" srcset="/media/plot-400.jpg 400w, /media/plot-1600.jpg 1600w"></p>`,
    );
    const result = await htmlToMarkdown(html, { url: "https://example.com/notes/" });
    expect(result.output).toContain("![Plot](https://example.com/media/plot-1600.jpg)");
  });
});

describe("main-content fallback", () => {
  test("strips page chrome when Readability finds no article", async () => {
    const html =
      `<html><head><title>Order status</title></head><body>` +
      `<header><nav><button>Menu</button></nav></header>` +
      `<div class="cookie-banner"><button>Accept cookies</button></div>` +
      `<main><button>Track package</button><button>Change delivery date</button></main>` +
      `<aside class="sidebar"><button>Related offers</button></aside>` +
      `<footer><button>Copyright notice</button></footer>` +
      `</body></html>`;
    const result = await htmlToMarkdown(html, { url: "https://example.com/" });
    expect(result.output).toContain("Track package");
    expect(result.output).toContain("Change delivery date");
    expect(result.output).not.toContain("Menu");
    expect(result.output).not.toContain("Accept cookies");
    expect(result.output).not.toContain("Related offers");
    expect(result.output).not.toContain("Copyright notice");
    expect(result.title).toBe("Order status");
  });

  test("keeps a landmark nested inside a chrome element", async () => {
    const html =
      `<html><head><title>T</title></head><body>` +
      `<div class="popup"><main><button>Real content button</button></main></div>` +
      `<div class="ads"><button>Buy now banner</button></div></body></html>`;
    const result = await htmlToMarkdown(html);
    expect(result.output).toContain("Real content button");
    expect(result.output).not.toContain("Buy now banner");
  });

  test("still fails on a script-only shell", async () => {
    const html = `<html><head><title>App</title></head><body><div id="root"></div><script>boot()</script></body></html>`;
    await expect(htmlToMarkdown(html)).rejects.toThrow(/no main content/i);
  });
});
