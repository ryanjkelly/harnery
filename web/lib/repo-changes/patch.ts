import { structuredPatch } from "diff";

/** One line of a unified diff hunk. */
export interface DiffLine {
  /** "+" added, "-" removed, " " context, "\\" no-newline marker. */
  op: "+" | "-" | " " | "\\";
  text: string;
}

export interface DiffHunk {
  oldStart: number;
  oldLines: number;
  newStart: number;
  newLines: number;
  lines: DiffLine[];
}

export interface FilePatch {
  hunks: DiffHunk[];
  added: number;
  removed: number;
  /** True when hunks were cut to stay under the line limit. */
  truncated: boolean;
  /** Diff lines left out by truncation. */
  omittedLines: number;
}

/** Diff lines kept on one card. */
export const CARD_LINE_LIMIT = 400;
/** Diff lines kept for the on-demand "since last commit" view. */
export const FULL_LINE_LIMIT = 3000;

/**
 * Build a unified diff between two text bodies (null = file absent), capped
 * at `lineLimit` rendered lines. Counts always reflect the whole diff.
 */
export function buildFilePatch(
  before: string | null,
  after: string | null,
  opts: { context?: number; lineLimit?: number } = {},
): FilePatch {
  const { context = 3, lineLimit = CARD_LINE_LIMIT } = opts;
  const patch = structuredPatch("a", "b", before ?? "", after ?? "", "", "", { context });
  let added = 0;
  let removed = 0;
  let budget = lineLimit;
  let omitted = 0;
  const hunks: DiffHunk[] = [];
  for (const hunk of patch.hunks) {
    const lines: DiffLine[] = [];
    for (const raw of hunk.lines) {
      const op = raw[0] as DiffLine["op"];
      if (op === "+") added += 1;
      else if (op === "-") removed += 1;
      if (budget > 0) {
        lines.push({ op, text: raw.slice(1) });
        budget -= 1;
      } else {
        omitted += 1;
      }
    }
    if (lines.length > 0) {
      hunks.push({
        oldStart: hunk.oldStart,
        oldLines: hunk.oldLines,
        newStart: hunk.newStart,
        newLines: hunk.newLines,
        lines,
      });
    }
  }
  return { hunks, added, removed, truncated: omitted > 0, omittedLines: omitted };
}
