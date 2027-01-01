/**
 * Turn ends the OpenCode plugin sent and never heard back about. The plugin
 * marks each one in `.harnery/debug/opencode-pending/` while its hook runs; a
 * later start of the plugin moves a marker left behind into its log as
 * `turn_end_unconfirmed`. Doctor reads both, because after the last OpenCode
 * session no later start comes.
 *
 * The plugin is copied into projects and may import nothing from here, so this
 * module repeats the names it uses. `opencode-turn-ends.test.ts` runs the real
 * plugin against this reader to keep the two together.
 */

import { closeSync, fstatSync, openSync, readdirSync, readFileSync, readSync } from "node:fs";
import { join } from "node:path";

const LOG_TAIL_BYTES = 1024 * 1024;
const PENDING_NAME = /^(\d+)-[0-9a-f-]{36}\.json$/;
/** Longer than the plugin's default hook timeout and its grace, so a hook still running is not counted. */
const PENDING_AGE_MS = 60_000;

export interface UnconfirmedTurnEnds {
  count: number;
  /** Count per hook subcommand, most frequent first. */
  subcommands: Array<{ subcommand: string; count: number }>;
  /** When the newest of them started. */
  latest: string;
}

/** Turn ends that started within the window and were never confirmed, or null. */
export function findUnconfirmedTurnEnds(
  coordRoot: string,
  nowMs = Date.now(),
  windowMs = 24 * 60 * 60 * 1000,
): UnconfirmedTurnEnds | null {
  const debugDir = join(coordRoot, ".harnery", "debug");
  const counts = new Map<string, number>();
  let latest = Number.NEGATIVE_INFINITY;
  const add = (started: unknown, subcommand: unknown) => {
    if (typeof started !== "number" || started > nowMs || nowMs - started > windowMs) return;
    const name = typeof subcommand === "string" && subcommand ? subcommand : "unknown";
    counts.set(name, (counts.get(name) ?? 0) + 1);
    latest = Math.max(latest, started);
  };
  // Markers first: a plugin starting now can move one into the log between the
  // two reads, and counting it twice is better than missing it.
  for (const name of listNames(join(debugDir, "opencode-pending"))) {
    const started = Number(PENDING_NAME.exec(name)?.[1] ?? Number.NaN);
    if (!(nowMs - started > PENDING_AGE_MS)) continue;
    add(started, readJson(join(debugDir, "opencode-pending", name))?.subcommand);
  }
  for (const line of readTail(join(debugDir, "opencode-plugin.ndjson"), LOG_TAIL_BYTES)) {
    if (!line.includes("turn_end_unconfirmed")) continue;
    const row = parseObject(line);
    if (row?.event === "turn_end_unconfirmed") add(row.started_ms, row.subcommand);
  }
  if (counts.size === 0) return null;
  const subcommands = [...counts]
    .map(([subcommand, count]) => ({ subcommand, count }))
    .sort((a, b) => b.count - a.count || a.subcommand.localeCompare(b.subcommand));
  return {
    count: subcommands.reduce((sum, entry) => sum + entry.count, 0),
    subcommands,
    latest: new Date(latest).toISOString(),
  };
}

function listNames(dir: string): string[] {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
}

function readJson(path: string): Record<string, unknown> | undefined {
  try {
    return parseObject(readFileSync(path, "utf8"));
  } catch {
    return undefined; // reported by a plugin start since it was listed
  }
}

function parseObject(text: string): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(text);
    return value && typeof value === "object" ? (value as Record<string, unknown>) : undefined;
  } catch {
    return undefined; // cut off while it was written
  }
}

/** The last lines of a log nothing trims. A first line cut by the limit does not parse. */
function readTail(path: string, maxBytes: number): string[] {
  let fd: number | undefined;
  try {
    fd = openSync(path, "r");
    const size = fstatSync(fd).size;
    const buffer = Buffer.alloc(Math.min(size, maxBytes));
    const read = readSync(fd, buffer, 0, buffer.length, size - buffer.length);
    return buffer.toString("utf8", 0, read).split("\n");
  } catch {
    return [];
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}
