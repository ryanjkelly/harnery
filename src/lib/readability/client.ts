/// <reference path="./turndown-plugin-gfm.d.ts" />

/**
 * HTML → clean markdown via Readability (main-content extraction) +
 * Turndown (HTML → markdown).
 *
 * The library backing the `read` command.
 *
 * linkedom, @mozilla/readability, and turndown are heavy, so they are loaded
 * lazily inside `htmlToMarkdown` rather than at module top level. A static
 * import would pull them into CLI startup (every command is registered
 * eagerly). linkedom replaced jsdom here: jsdom's transitive dependency tree
 * (`html-encoding-sniffer`, `whatwg-url`) does a CommonJS `require()` of the
 * ESM-only `@exodus/bytes`, which crashes a plain `node` process via
 * ERR_REQUIRE_ESM. linkedom is a lighter, CJS-friendly DOM with no such chain.
 * See ADR 0002.
 */

import { extractQueryHighlights } from "./highlights.ts";

export interface ReadabilityOptions {
  /** Base URL for resolving relative links. Default `http://local/`. */
  url?: string;
  /** CSS selector for content. Bypasses Readability when set. */
  selector?: string;
  /** Truncate output to N chars (0 = no limit). Default 100000 (4000 when `query` is set). */
  maxChars?: number;
  /** Return cleaned HTML instead of markdown (debugging). */
  raw?: boolean;
  /** Keep only passages matching these query terms within `maxChars` (ignored with `raw: true`). */
  query?: string;
}

export interface ReadabilityResult {
  /** Final output: markdown or cleaned HTML when `raw: true`. */
  output: string;
  /** Pre-truncation length so callers can report what was dropped. */
  rawLength: number;
  /** Article title from Readability (`null` when --selector is used). */
  title: string | null;
}

export interface SparseHtmlAssessment {
  /** True when the HTML carries scripts with very little extracted text and few page links. */
  sparseScripted: boolean;
  hasScripts: boolean;
  extractedChars: number;
  pageLinks: number;
}

const DEFAULT_MAX_CHARS = 100_000;
const SPARSE_TEXT_LIMIT = 1_000;
const SPARSE_LINK_LIMIT = 10;
const ANCHOR_HREF_RE = /<a\b[^>]*\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi;

/**
 * Assess whether a fetched HTML response looks like a client-side JavaScript
 * shell (contains `<script>` tags, little extracted text, and few page links)
 * that likely needs a real browser (`webview` / `browse`) to render.
 */
export function assessSparseScriptedHtml(
  html: string,
  extractedText: string,
): SparseHtmlAssessment {
  const hasScripts = /<script\b/i.test(html);
  const extractedChars = extractedText.trim().length;
  let pageLinks = 0;
  if (hasScripts) {
    for (const match of html.matchAll(ANCHOR_HREF_RE)) {
      const href = (match[1] ?? match[2] ?? match[3] ?? "").trim().toLowerCase();
      if (
        href &&
        !href.startsWith("#") &&
        !href.startsWith("javascript:") &&
        !href.startsWith("mailto:") &&
        !href.startsWith("tel:")
      ) {
        pageLinks++;
      }
    }
  }
  return {
    sparseScripted:
      hasScripts && extractedChars < SPARSE_TEXT_LIMIT && pageLinks < SPARSE_LINK_LIMIT,
    hasScripts,
    extractedChars,
    pageLinks,
  };
}

/**
 * Convert raw HTML to clean markdown.
 *
 * Throws if input is empty, the selector matches nothing, or Readability
 * fails to find a main article (caller should retry with `selector`).
 */
export async function htmlToMarkdown(
  html: string,
  opts: ReadabilityOptions = {},
): Promise<ReadabilityResult> {
  if (!html.trim()) {
    throw new Error("Empty HTML input");
  }

  const [{ Readability }, { parseHTML }, { default: TurndownService }, { tables }] =
    await Promise.all([
      import("@mozilla/readability"),
      import("linkedom"),
      import("turndown"),
      import("turndown-plugin-gfm"),
    ]);

  // jsdom took a `url` option to set the document base so Readability resolves
  // relative links to absolute. linkedom's parseHTML has no such option, so we
  // inject a <base> tag, which sets doc.baseURI to the same effect. Only when
  // the HTML doesn't already carry its own <base>.
  const baseUrl = opts.url ?? "http://local/";
  const htmlWithBase = /<base\b/i.test(html)
    ? html
    : html.replace(/<head\b[^>]*>/i, (m) => `${m}<base href="${baseUrl}">`);
  // If there's no <head> to anchor the <base> into, fall back to the raw HTML
  // (relative links stay relative, matching a document with no base).
  const { document: doc } = parseHTML(htmlWithBase.includes("<base") ? htmlWithBase : html);
  preprocessDom(doc);

  let contentHtml: string;
  let title: string | null = null;

  if (opts.selector) {
    const el = doc.querySelector(opts.selector);
    if (!el) {
      throw new Error(`Selector "${opts.selector}" matched nothing`);
    }
    contentHtml = el.outerHTML;
  } else {
    const article = new Readability(doc).parse();
    if (!article) {
      throw new Error(
        "Readability found no main content. Try a CSS selector via the `selector` option.",
      );
    }
    contentHtml = article.content ?? "";
    title = article.title ?? null;
  }

  const maxChars = opts.maxChars ?? DEFAULT_MAX_CHARS;

  if (opts.raw) {
    const clean = postprocess(contentHtml, maxChars);
    return { output: clean, rawLength: contentHtml.length, title };
  }

  const turndown = new TurndownService({
    headingStyle: "atx",
    codeBlockStyle: "fenced",
    bulletListMarker: "-",
  });
  turndown.remove(["script", "style", "iframe", "noscript"]);
  turndown.use(tables);
  // GFM-spec strikethrough is `~~text~~`. turndown-plugin-gfm's bundled
  // strikethrough emits single-tilde `~text~` for pre-spec compatibility,
  // which most modern renderers (GitHub, VS Code, CommonMark with the
  // strikethrough extension) don't recognize. Register our own.
  turndown.addRule("strikethrough-gfm", {
    filter: (node) =>
      node.nodeName === "DEL" || node.nodeName === "S" || node.nodeName === "STRIKE",
    replacement: (content) => `~~${content}~~`,
  });
  const markdown = turndown.turndown(contentHtml);
  const query = opts.query?.trim();
  if (query) {
    const queryBudget = opts.maxChars ?? 4_000;
    const cleaned = postprocess(markdown, 0);
    const highlighted = extractQueryHighlights(cleaned, query, queryBudget);
    return { output: highlighted.output, rawLength: cleaned.length, title };
  }
  const out = postprocess(markdown, maxChars);
  return { output: out, rawLength: markdown.length, title };
}

/**
 * Pre-Readability / pre-Turndown HTML fixups that target common patterns in
 * scraped pages:
 *
 *   1. React streaming SSR (`$RC(boundaryId, contentId)` and
 *      `$RS(sourceId, targetId)`) → move late-streamed chunks into their
 *      placeholders before Readability scores the document, and remove the
 *      loading fallback between `<template id="B:...">` and its matching
 *      `<!--/$-->` comment.
 *
 *   2. `<br>` inside table cells (`<th>`/`<td>`) → replace with a space.
 *      turndown-plugin-gfm emits literal `\n` for `<br>` and that breaks
 *      strict CommonMark renderers when it lands inside a markdown table
 *      cell. GitHub tolerates it but the resulting markdown is uglier.
 *
 *   3. `<pre>` containing element children (e.g. syntax-highlighting
 *      `<span>`-per-token) → collapse to plain textContent. Turndown's
 *      bare-`<pre>` path treats element-rich `<pre>` blocks as inline
 *      text and escapes `<`/`>`/`*`/etc, producing very noisy markdown
 *      that no longer round-trips as code. The textContent of any
 *      well-formed token-highlighted block IS the original code.
 *
 * Applied AFTER DOM parse but BEFORE Readability / selector extraction
 * so both paths benefit. Each pass is a no-op on HTML that doesn't
 * exhibit the pattern.
 */
const REACT_STREAM_CALL = /\$(RC|RS)\(\s*(["'])([^"']+)\2\s*,\s*(["'])([^"']+)\4\s*\)/g;
const COMMENT_NODE = 8;
const SUSPENSE_OPEN_MARKERS = new Set(["$", "$?", "$!"]);

function streamedChildren(source: Element): Node[] {
  if (source.childNodes.length > 0) return Array.from(source.childNodes);
  if (source.nodeName === "TEMPLATE") {
    const content = (source as unknown as { content?: { childNodes?: Iterable<Node> } }).content;
    if (content?.childNodes) return Array.from(content.childNodes);
  }
  return [];
}

function moveChildrenBefore(source: Element, anchor: Node): void {
  const parent = anchor.parentNode;
  if (!parent) return;
  for (const child of streamedChildren(source)) {
    parent.insertBefore(child, anchor);
  }
  source.parentNode?.removeChild(source);
}

function stitchReactStreamingSsr(doc: Document): void {
  const scripts = Array.from(doc.querySelectorAll("script"));
  for (const script of scripts) {
    const body = script.textContent;
    if (!body || (!body.includes("$RC(") && !body.includes("$RS("))) continue;
    for (const match of body.matchAll(REACT_STREAM_CALL)) {
      const call = match[1];
      const firstId = match[3];
      const secondId = match[5];
      if (!firstId || !secondId) continue;

      const sourceId = call === "RS" ? firstId : secondId;
      const targetId = call === "RS" ? secondId : firstId;
      const source = doc.getElementById(sourceId);
      const target = doc.getElementById(targetId);
      if (!source || !target || !source.parentNode || !target.parentNode) continue;
      if (source === target || source.contains(target)) continue;

      if (call === "RS") {
        moveChildrenBefore(source, target);
        target.parentNode?.removeChild(target);
        continue;
      }

      // $RC(boundaryId, contentId): replace the boundary marker and loading
      // fallback up to the matching <!--/$--> comment (tracking nested
      // Suspense boundaries).
      const fallbackNodes: Node[] = [target];
      let depth = 0;
      let end: Node | null = null;
      for (let node = target.nextSibling; node; node = node.nextSibling) {
        if (node.nodeType === COMMENT_NODE) {
          const marker = node.nodeValue ?? "";
          if (marker === "/$" && depth === 0) {
            end = node;
            break;
          }
          if (SUSPENSE_OPEN_MARKERS.has(marker)) depth++;
          else if (marker === "/$") depth--;
        }
        fallbackNodes.push(node);
      }
      if (!end) continue;
      moveChildrenBefore(source, end);
      for (const node of fallbackNodes) {
        node.parentNode?.removeChild(node);
      }
      end.parentNode?.removeChild(end);
    }
  }
}

function preprocessDom(doc: Document): void {
  // (1) Stitch React streaming SSR chunks into their placeholders first so
  //     the table and <pre> fixups below also clean streamed markup.
  stitchReactStreamingSsr(doc);
  // (2) Flatten <br> inside table cells.
  for (const br of Array.from(doc.querySelectorAll("td br, th br"))) {
    br.replaceWith(doc.createTextNode(" "));
  }
  // (3) Collapse element-rich <pre> blocks to <pre><code>textContent</code>
  //     so Turndown's fenced-code-block rule applies. Pure-text <pre> and
  //     canonical <pre><code>...</code></pre> wrappers are left alone;
  //     Turndown handles both correctly (the latter even with nested
  //     syntax-highlighting spans inside the <code>, since the rule keys
  //     on textContent). The bug case is element-rich <pre> WITHOUT a
  //     <code> wrapper (per-token <span>s as direct pre children), which
  //     Turndown otherwise treats as inline text and escapes every <, >,
  //     *, etc.
  for (const pre of Array.from(doc.querySelectorAll("pre"))) {
    if (pre.children.length === 0) continue;
    if (pre.children.length === 1 && pre.children[0]?.nodeName === "CODE") continue;
    const text = pre.textContent ?? "";
    while (pre.firstChild) pre.removeChild(pre.firstChild);
    const code = doc.createElement("code");
    code.appendChild(doc.createTextNode(text));
    pre.appendChild(code);
  }
}

function postprocess(text: string, maxChars: number): string {
  let out = text
    .split("\n")
    .map((line) => line.replace(/[ \t]+$/, ""))
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();

  if (maxChars > 0 && out.length > maxChars) {
    out = `${out.slice(0, maxChars)}\n\n... [truncated from ${text.length} to ${maxChars} chars]`;
  }
  return out;
}
