import type { WebSearchResultItem } from "./types.ts";

const MAX_SNIPPET_CHARS = 500;

function cleanText(raw: string | null | undefined): string {
  const collapsed = (raw ?? "").replace(/\s+/g, " ").trim();
  if (collapsed.length <= MAX_SNIPPET_CHARS) return collapsed;
  return `${collapsed.slice(0, MAX_SNIPPET_CHARS)}…`;
}

/**
 * Unwrap DuckDuckGo HTML redirect URLs (`//duckduckgo.com/l/?uddg=...`) to the
 * destination `http(s)` URL and reject ad-tracking or non-HTTP links.
 */
export function decodeDuckDuckGoHref(href: string | null | undefined): string | null {
  const raw = (href ?? "").trim();
  if (!raw) return null;
  let parsed: URL;
  try {
    parsed = new URL(raw.startsWith("//") ? `https:${raw}` : raw, "https://html.duckduckgo.com");
  } catch {
    return null;
  }

  if (parsed.hostname === "duckduckgo.com" || parsed.hostname.endsWith(".duckduckgo.com")) {
    if (parsed.pathname.startsWith("/y.js")) return null;
    const uddg = parsed.searchParams.get("uddg");
    if (!uddg) return null;
    try {
      parsed = new URL(uddg);
    } catch {
      return null;
    }
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
  return parsed.href;
}

/** Parse DuckDuckGo's static HTML search page into normalized results. */
export async function parseDuckDuckGoHtml(
  html: string,
  limit: number,
): Promise<WebSearchResultItem[]> {
  const { parseHTML } = await import("linkedom");
  const { document } = parseHTML(html);

  const results: WebSearchResultItem[] = [];
  const seen = new Set<string>();

  for (const card of Array.from(document.querySelectorAll(".result"))) {
    if (card.classList.contains("result--ad")) continue;
    const link = card.querySelector("a.result__a");
    if (!link) continue;
    const url = decodeDuckDuckGoHref(link.getAttribute("href"));
    if (!url || seen.has(url)) continue;
    seen.add(url);

    const title = cleanText(link.textContent) || url;
    const snippetEl = card.querySelector(".result__snippet");
    const snippet = cleanText(snippetEl?.textContent);
    results.push({
      rank: results.length + 1,
      title,
      url,
      ...(snippet ? { snippet } : {}),
    });
    if (results.length >= limit) break;
  }

  return results;
}
