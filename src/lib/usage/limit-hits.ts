/**
 * The record of usage limits that launches hit. ADR 0284.
 *
 * One JSON line per hit at `<home>/.cache/harnery/devtools/limit-hits.jsonl`.
 * Writers only append, so parallel children never lose each other's lines;
 * readers drop expired lines and keep the latest hit per (tool, account,
 * pool). Expired lines are disposable, so a writer that finds the file large
 * rewrites it with only the active lines.
 *
 * Toolkit tier: depends only on `node:*`, never on `src/core/`.
 */
import {
  appendFileSync,
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { DevtoolName } from "../devtools-accounts.ts";
import { isLimitPool, limitPoolFor, poolBlockedBy } from "./pools.ts";
import type { LimitHit, LimitPool } from "./types.ts";

export { isUsageLimitText, parseLimitNotice, parseLimitResetAt } from "./notice.ts";

/** How long a hit without a stated reset is honoured, from its `hitAt`. */
export const DEFAULT_LIMIT_HIT_MS = 30 * 60_000;

/** File size past which a writer rewrites the record with only active lines. */
export const LIMIT_HITS_COMPACT_BYTES = 256 * 1024;

const TOOLS: readonly DevtoolName[] = ["claude-code", "codex", "cursor", "antigravity"];

/** `<home>/.cache/harnery/devtools/limit-hits.jsonl`. */
export function limitHitsPath(home: string = homedir()): string {
  return join(home, ".cache", "harnery", "devtools", "limit-hits.jsonl");
}

function str(v: unknown): string | null {
  return typeof v === "string" && v.length > 0 ? v : null;
}

/** A parsed record line, or null when it is not a valid hit. */
function toHit(raw: unknown): LimitHit | null {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  const tool = str(r.tool);
  const accountId = str(r.accountId);
  const hitAt = str(r.hitAt);
  if (!tool || !(TOOLS as readonly string[]).includes(tool) || !accountId || !hitAt) return null;
  if (!isLimitPool(r.pool) || !Number.isFinite(Date.parse(hitAt))) return null;
  const resetsAt = str(r.resetsAt);
  const hit: LimitHit = {
    tool: tool as DevtoolName,
    accountId,
    pool: r.pool,
    hitAt,
    resetsAt: resetsAt && Number.isFinite(Date.parse(resetsAt)) ? resetsAt : null,
    resetEstimated: r.resetEstimated === true || !resetsAt,
    source: str(r.source) ?? "unknown",
  };
  const summary = str(r.summary);
  if (summary) hit.summary = summary;
  return hit;
}

/** Epoch ms when a hit stops counting: its stated reset, else `hitAt` plus the default. */
export function limitHitResetMs(hit: LimitHit): number {
  const stated = hit.resetsAt ? Date.parse(hit.resetsAt) : Number.NaN;
  if (Number.isFinite(stated)) return stated;
  return Date.parse(hit.hitAt) + DEFAULT_LIMIT_HIT_MS;
}

/** Every valid line of the record, oldest first. Bad lines are skipped. Never throws. */
export function readLimitHits(opts: { home?: string } = {}): LimitHit[] {
  return readHitsFile(limitHitsPath(opts.home));
}

function readHitsFile(path: string): LimitHit[] {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    return [];
  }
  const out: LimitHit[] = [];
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    try {
      const hit = toHit(JSON.parse(line));
      if (hit) out.push(hit);
    } catch {
      // A torn or foreign line; skip it.
    }
  }
  return out;
}

/**
 * Hits that still count at `now`, one per (tool, account, pool): the one with
 * the latest `hitAt`. A hit whose reset has passed is dropped.
 */
export function selectActiveLimitHits(
  hits: readonly LimitHit[],
  now: number = Date.now(),
): LimitHit[] {
  const latest = new Map<string, LimitHit>();
  for (const hit of hits) {
    const key = `${hit.tool}\u0000${hit.accountId}\u0000${hit.pool}`;
    const prev = latest.get(key);
    if (!prev || Date.parse(hit.hitAt) >= Date.parse(prev.hitAt)) latest.set(key, hit);
  }
  return [...latest.values()].filter((h) => limitHitResetMs(h) > now);
}

/** Active hits in the record at `now`. Never throws. */
export function activeLimitHits(opts: { home?: string; now?: number } = {}): LimitHit[] {
  return selectActiveLimitHits(readLimitHits(opts), opts.now ?? Date.now());
}

function compact(path: string, now: number): void {
  try {
    if (statSync(path).size <= LIMIT_HITS_COMPACT_BYTES) return;
    const keep = selectActiveLimitHits(readHitsFile(path), now);
    const tmp = `${path}.${process.pid}.${Date.now()}.tmp`;
    writeFileSync(tmp, keep.map((h) => `${JSON.stringify(h)}\n`).join(""));
    renameSync(tmp, path);
  } catch {
    // Compaction is housekeeping; the append still runs.
  }
}

/**
 * Append one hit to the record. Creates the folder, writes one line with
 * `O_APPEND` (so parallel writers do not interleave), and first rewrites a
 * file past `LIMIT_HITS_COMPACT_BYTES` with only its active lines. Best
 * effort: returns false instead of throwing when the hit is invalid or the
 * write fails.
 */
export function recordLimitHit(hit: LimitHit, opts: { home?: string; now?: number } = {}): boolean {
  try {
    const clean = toHit(hit);
    if (!clean) return false;
    const path = limitHitsPath(opts.home);
    mkdirSync(dirname(path), { recursive: true });
    compact(path, opts.now ?? Date.now());
    appendFileSync(path, `${JSON.stringify(clean)}\n`, { flag: "a" });
    return true;
  } catch {
    return false;
  }
}

/**
 * The active hit that stops a launch of `tool` on `accountId`, spending the
 * pool of `model` (or `pool` when given), or null. When several apply, the one
 * that resets last.
 */
export function blockingLimitHit(
  hits: readonly LimitHit[],
  query: {
    tool: DevtoolName;
    accountId: string;
    model?: string | null;
    pool?: LimitPool;
    now?: number;
  },
): LimitHit | null {
  const now = query.now ?? Date.now();
  const pool = query.pool ?? limitPoolFor(query.tool, query.model);
  let worst: LimitHit | null = null;
  for (const hit of selectActiveLimitHits(hits, now)) {
    if (hit.tool !== query.tool || hit.accountId !== query.accountId) continue;
    if (!poolBlockedBy(hit.pool, pool)) continue;
    if (!worst || limitHitResetMs(hit) > limitHitResetMs(worst)) worst = hit;
  }
  return worst;
}
