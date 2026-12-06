/**
 * Enlarged-text rendering for `browse --text-scale` and the
 * `--check-text-scale` report.
 *
 * Readers enlarge text in two ways that a page sees differently:
 *
 * - `browser`: the browser's default font size (the reader's browser
 *   text-size setting). Every size expressed in `rem`, `em`, `%`, or
 *   inherited from the root follows it; fixed `px` sizes do not.
 * - `os`: the operating-system text scale. Chromium applies it only to
 *   documents that opt in with `<meta name="text-scale" content="scale">`;
 *   a page without the opt-in renders unchanged.
 *
 * The check samples every visible text-bearing element before and after the
 * enlargement and reports the text that did not grow.
 */

export type TextScaleSource = "browser" | "os";
export type TextScaleOutcome = "pass" | "fail" | "unknown";
/** `scaled` reached the target ratio; `partial` grew but fell short; `fixed` did not grow. */
export type TextScaleElementOutcome = "scaled" | "partial" | "fixed";

/** Chromium's stock default sizes, used as the base for the browser source. */
export const DEFAULT_STANDARD_FONT_PX = 16;
export const DEFAULT_FIXED_FONT_PX = 13;
/** A ratio within this fraction of the target counts as scaled. */
export const TEXT_SCALE_TOLERANCE = 0.05;
/** Growth at or below this ratio counts as no growth. */
export const TEXT_SCALE_FIXED_RATIO = 1.05;
/**
 * The smallest factor the comparison can judge. Below it the scaled threshold
 * (factor less the tolerance) falls under the no-growth ratio, so text that
 * never grew would count as scaled.
 */
export const TEXT_SCALE_MIN_CHECK_FACTOR = 1.25;

export interface TextSizeSample {
  selector: string;
  text: string;
  fontSizePx: number;
  rect: { x: number; y: number; width: number; height: number };
}

export interface TextSizeSnapshot {
  rootFontSizePx: number;
  /** The document's `<meta name="text-scale">` content, or null when absent. */
  textScaleMeta: string | null;
  elements: TextSizeSample[];
  truncated: boolean;
}

export interface TextScaleElement {
  selector: string;
  text: string;
  beforePx: number;
  afterPx: number;
  ratio: number;
  outcome: TextScaleElementOutcome;
  rect: TextSizeSample["rect"];
}

export interface TextScaleResult {
  rule: "text-scale";
  selector: string | null;
  found: boolean;
  outcome: TextScaleOutcome;
  factor: number;
  source: TextScaleSource;
  textScaleMeta: string | null;
  rootBeforePx: number;
  rootAfterPx: number;
  counts: { scaled: number; partial: number; fixed: number; total: number };
  /**
   * Elements present in only one sample because the page changed while it was
   * measured (late widgets, carousels). They are left out of `counts`.
   */
  unmatched: number;
  /** Text that did not reach the target, fixed first, capped at `maxFindings`. */
  findings: TextScaleElement[];
  truncated: boolean;
}

export function parseTextScaleFactor(value: string): number {
  const factor = Number(value);
  if (!Number.isFinite(factor) || factor < 1 || factor > 4) {
    throw new Error(`--text-scale must be a number from 1 to 4, e.g. 2 for 200% (got: ${value})`);
  }
  return factor;
}

export function parseTextScaleSource(value: string): TextScaleSource {
  if (value === "browser" || value === "os") return value;
  throw new Error(`--text-scale-source must be browser or os (got: ${value})`);
}

/**
 * Compare two snapshots of one page. Elements are matched by selector and text
 * (with an occurrence count for repeats), so content that appears, disappears,
 * or moves between the samples is skipped rather than mismatched. When fewer
 * than half the elements match, the result is `unknown`.
 */
export function compareTextSizes(
  before: TextSizeSnapshot,
  after: TextSizeSnapshot,
  args: {
    selector: string | null;
    factor: number;
    source: TextScaleSource;
    maxFindings: number;
  },
): TextScaleResult {
  const { selector, factor, source, maxFindings } = args;
  const counts = { scaled: 0, partial: 0, fixed: 0, total: 0 };
  const misses: TextScaleElement[] = [];
  const keyed = (elements: TextSizeSample[]): Map<string, TextSizeSample> => {
    const seen = new Map<string, number>();
    const map = new Map<string, TextSizeSample>();
    for (const element of elements) {
      const base = `${element.selector}\u0000${element.text}`;
      const n = seen.get(base) ?? 0;
      seen.set(base, n + 1);
      map.set(`${base}\u0000${n}`, element);
    }
    return map;
  };
  const beforeMap = keyed(before.elements);
  const afterMap = keyed(after.elements);
  let matched = 0;
  for (const [key, a] of beforeMap) {
    const b = afterMap.get(key);
    if (!b) continue;
    matched++;
    if (a.fontSizePx <= 0) continue;
    const ratio = b.fontSizePx / a.fontSizePx;
    const outcome: TextScaleElementOutcome =
      ratio >= factor * (1 - TEXT_SCALE_TOLERANCE)
        ? "scaled"
        : ratio <= TEXT_SCALE_FIXED_RATIO
          ? "fixed"
          : "partial";
    counts[outcome]++;
    counts.total++;
    if (outcome !== "scaled") {
      misses.push({
        selector: b.selector,
        text: b.text,
        beforePx: round(a.fontSizePx),
        afterPx: round(b.fontSizePx),
        ratio: round(ratio),
        outcome,
        rect: b.rect,
      });
    }
  }
  misses.sort((x, y) =>
    x.outcome === y.outcome ? x.ratio - y.ratio : x.outcome === "fixed" ? -1 : 1,
  );
  const truncated = before.truncated || after.truncated;
  const unmatched = beforeMap.size + afterMap.size - 2 * matched;
  // A factor near 1 cannot separate growth from rounding; a page that mostly
  // changed cannot be compared.
  const outcome: TextScaleOutcome =
    factor < TEXT_SCALE_MIN_CHECK_FACTOR ||
    counts.total === 0 ||
    matched * 2 < Math.max(beforeMap.size, afterMap.size)
      ? "unknown"
      : counts.fixed > 0
        ? "fail"
        : truncated
          ? "unknown"
          : "pass";
  return {
    rule: "text-scale",
    selector,
    found: true,
    outcome,
    factor,
    source,
    textScaleMeta: after.textScaleMeta,
    rootBeforePx: round(before.rootFontSizePx),
    rootAfterPx: round(after.rootFontSizePx),
    counts,
    unmatched,
    findings: misses.slice(0, maxFindings),
    truncated,
  };
}

function round(value: number): number {
  return Math.round(value * 100) / 100;
}

/** In-page sampler: visible elements that directly hold text, in document order. */
export function buildTextSizeSampler(): (args: {
  selector: string | null;
  budget: number;
}) => TextSizeSnapshot | null {
  return ({ selector, budget }) => {
    const scope = selector ? document.querySelector(selector) : document.body;
    if (!scope) return null;
    const meta = document.querySelector('meta[name="text-scale"]');
    const rootFontSizePx = Number.parseFloat(getComputedStyle(document.documentElement).fontSize);
    const describe = (element: Element): string => {
      if (element.id) return `#${CSS.escape(element.id)}`;
      const parts: string[] = [];
      let node: Element | null = element;
      while (node && node !== document.documentElement && parts.length < 4) {
        if (node.id) {
          parts.unshift(`#${CSS.escape(node.id)}`);
          break;
        }
        let part = node.tagName.toLowerCase();
        const parent: Element | null = node.parentElement;
        if (parent) {
          const same = Array.from(parent.children).filter((c) => c.tagName === node!.tagName);
          if (same.length > 1) part += `:nth-of-type(${same.indexOf(node) + 1})`;
        }
        parts.unshift(part);
        node = parent;
      }
      return parts.join(" > ");
    };
    // Opacity is not inherited, so text inside a transparent container (a
    // closed menu, an inactive slide) reports opacity 1 on itself.
    const hiddenByAncestor = (element: Element): boolean => {
      for (let node: Element | null = element; node; node = node.parentElement) {
        if (Number.parseFloat(getComputedStyle(node).opacity) === 0) return true;
      }
      return false;
    };
    const elements: TextSizeSample[] = [];
    let truncated = false;
    const walker = document.createTreeWalker(scope, NodeFilter.SHOW_ELEMENT);
    let current: Node | null = scope;
    while (current) {
      const element = current as Element;
      const hasOwnText = Array.from(element.childNodes).some(
        (child) => child.nodeType === Node.TEXT_NODE && (child.textContent ?? "").trim().length > 0,
      );
      if (hasOwnText && !["SCRIPT", "STYLE", "NOSCRIPT", "TEMPLATE"].includes(element.tagName)) {
        const style = getComputedStyle(element);
        const r = element.getBoundingClientRect();
        if (
          style.display !== "none" &&
          style.visibility === "visible" &&
          r.width > 0 &&
          r.height > 0 &&
          !hiddenByAncestor(element)
        ) {
          if (elements.length >= budget) {
            truncated = true;
            break;
          }
          const text = Array.from(element.childNodes)
            .filter((child) => child.nodeType === Node.TEXT_NODE)
            .map((child) => child.textContent ?? "")
            .join(" ")
            .replace(/\s+/g, " ")
            .trim();
          elements.push({
            selector: describe(element),
            text: text.slice(0, 80),
            fontSizePx: Number.parseFloat(style.fontSize),
            rect: {
              x: r.x + window.scrollX,
              y: r.y + window.scrollY,
              width: r.width,
              height: r.height,
            },
          });
        }
      }
      current = walker.nextNode();
    }
    return {
      rootFontSizePx,
      textScaleMeta: meta ? (meta.getAttribute("content") ?? "") : null,
      elements,
      truncated,
    };
  };
}
