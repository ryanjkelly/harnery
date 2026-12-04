/**
 * Query-focused excerpt extraction for Markdown documents.
 *
 * Splits Markdown into structural blocks while tracking the active heading
 * chain, scores each block against the query terms, selects the highest-scoring
 * blocks that fit inside a single shared character budget, and reassembles them
 * in original document order with deduplicated headings.
 */

export interface QueryHighlightsResult {
  output: string;
  matchedBlocks: number;
  totalBlocks: number;
  truncated: boolean;
}

const DEFAULT_HIGHLIGHTS_MAX_CHARS = 4_000;

const STOP_WORDS = new Set([
  "a",
  "an",
  "and",
  "are",
  "as",
  "at",
  "be",
  "by",
  "for",
  "from",
  "how",
  "in",
  "is",
  "it",
  "of",
  "on",
  "or",
  "that",
  "the",
  "this",
  "to",
  "was",
  "what",
  "when",
  "where",
  "which",
  "who",
  "why",
  "with",
]);

interface DocBlock {
  index: number;
  headings: string[];
  text: string;
}

function tokenize(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, " ")
    .split(/\s+/)
    .filter((token) => token.length > 1);
}

function queryTerms(query: string): { phrase: string; terms: string[] } {
  const phrase = query.trim().toLowerCase().replace(/\s+/g, " ");
  const raw = tokenize(phrase);
  const filtered = raw.filter((t) => !STOP_WORDS.has(t));
  const unique = Array.from(new Set(filtered.length > 0 ? filtered : raw));
  return { phrase, terms: unique };
}

function parseMarkdownBlocks(markdown: string): DocBlock[] {
  const lines = markdown.split("\n");
  const blocks: DocBlock[] = [];
  const headingStack: Array<{ level: number; line: string }> = [];

  let current: string[] = [];
  let inFence = false;

  const flush = () => {
    const text = current.join("\n").trim();
    current = [];
    if (!text) return;
    blocks.push({
      index: blocks.length,
      headings: headingStack.map((h) => h.line),
      text,
    });
  };

  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed.startsWith("```")) {
      inFence = !inFence;
      current.push(line);
      continue;
    }
    if (inFence) {
      current.push(line);
      continue;
    }

    const headingMatch = /^(#{1,6})\s+\S/.exec(trimmed);
    if (headingMatch) {
      flush();
      const level = headingMatch[1]?.length ?? 1;
      while (
        headingStack.length > 0 &&
        (headingStack[headingStack.length - 1]?.level ?? 0) >= level
      ) {
        headingStack.pop();
      }
      headingStack.push({ level, line: trimmed });
      continue;
    }

    if (!trimmed) {
      flush();
      continue;
    }

    current.push(line);
  }
  flush();

  return blocks;
}

function scoreBlock(block: DocBlock, phrase: string, terms: string[]): number {
  if (terms.length === 0) return 0;
  const bodyLower = block.text.toLowerCase();
  const headingLower = block.headings.join(" ").toLowerCase();
  const combined = `${headingLower}\n${bodyLower}`;

  let score = 0;
  if (phrase.length >= 3 && combined.includes(phrase)) {
    score += 6;
  }

  let matchedTerms = 0;
  for (const term of terms) {
    let bodyHits = 0;
    let pos = 0;
    while (true) {
      const idx = bodyLower.indexOf(term, pos);
      if (idx < 0) break;
      bodyHits++;
      pos = idx + term.length;
    }
    const inHeading = headingLower.includes(term);
    if (bodyHits > 0 || inHeading) {
      matchedTerms++;
      score += Math.log1p(bodyHits) * 2 + (inHeading ? 1.5 : 0);
    }
  }

  if (matchedTerms === 0) return 0;
  score += (matchedTerms / terms.length) * 5;
  return score;
}

function renderSelected(selected: DocBlock[]): string {
  const ordered = [...selected].sort((a, b) => a.index - b.index);
  const parts: string[] = [];
  let lastHeadings: string[] = [];
  let prevIndex = -1;

  for (const block of ordered) {
    // Find shared heading prefix with the previously rendered block.
    let shared = 0;
    while (
      shared < lastHeadings.length &&
      shared < block.headings.length &&
      lastHeadings[shared] === block.headings[shared]
    ) {
      shared++;
    }
    const newHeadings = block.headings.slice(shared);
    if (prevIndex >= 0 && block.index > prevIndex + 1 && newHeadings.length === 0) {
      parts.push("...");
    }
    if (newHeadings.length > 0) {
      parts.push(newHeadings.join("\n\n"));
    }
    parts.push(block.text);
    lastHeadings = block.headings;
    prevIndex = block.index;
  }

  return parts.join("\n\n").trim();
}

/**
 * Extract only the Markdown passages most relevant to `query` within `maxChars`
 * (`0` disables the character cap and returns every matching block).
 */
export function extractQueryHighlights(
  markdown: string,
  query: string,
  maxChars: number = DEFAULT_HIGHLIGHTS_MAX_CHARS,
): QueryHighlightsResult {
  const blocks = parseMarkdownBlocks(markdown);
  const { phrase, terms } = queryTerms(query);
  if (blocks.length === 0 || terms.length === 0) {
    return {
      output: `[No passages matched query "${query.trim()}" across ${blocks.length} blocks.]`,
      matchedBlocks: 0,
      totalBlocks: blocks.length,
      truncated: false,
    };
  }

  const scored = blocks
    .map((block) => ({ block, score: scoreBlock(block, phrase, terms) }))
    .filter((entry) => entry.score > 0)
    .sort((a, b) => b.score - a.score || a.block.index - b.block.index);

  if (scored.length === 0) {
    return {
      output: `[No passages matched query "${query.trim()}" across ${blocks.length} blocks.]`,
      matchedBlocks: 0,
      totalBlocks: blocks.length,
      truncated: false,
    };
  }

  if (maxChars <= 0) {
    const all = scored.map((s) => s.block);
    return {
      output: renderSelected(all),
      matchedBlocks: all.length,
      totalBlocks: blocks.length,
      truncated: false,
    };
  }

  const chosen: DocBlock[] = [];
  let truncated = false;
  for (const { block } of scored) {
    const candidate = [...chosen, block];
    const rendered = renderSelected(candidate);
    if (rendered.length <= maxChars) {
      chosen.push(block);
    } else if (chosen.length === 0) {
      const clipped = `${rendered.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…`;
      return {
        output: clipped,
        matchedBlocks: 1,
        totalBlocks: blocks.length,
        truncated: true,
      };
    } else {
      truncated = true;
    }
  }

  return {
    output: renderSelected(chosen),
    matchedBlocks: chosen.length,
    totalBlocks: blocks.length,
    truncated,
  };
}
