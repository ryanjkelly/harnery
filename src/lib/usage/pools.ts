/**
 * Usage pools and window matching for the agent CLIs. ADR 0284.
 *
 * A usage limit belongs to a pool of an account, not to a model: Claude Code
 * meters Fable apart from the rest of the account, Cursor meters named models
 * (`api`) apart from its own models (`auto`) inside one monthly total, and
 * Antigravity meters Gemini apart from its Claude and GPT models. This module
 * is the one place that maps a (tool, model) pair to its pool, decides which
 * quota windows apply to a model, and reads a window's length from its label.
 *
 * Toolkit tier: depends only on `node:*`, never on `src/core/`.
 */
import { homedir } from "node:os";
import { isAbsolute, join, relative, resolve } from "node:path";
import type { DevtoolName } from "../devtools-accounts.ts";
import type { LimitPool } from "./types.ts";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** Every canonical pool, in display order. */
export const LIMIT_POOLS: readonly LimitPool[] = [
  "account",
  "fable",
  "api",
  "auto",
  "monthly",
  "gemini",
  "claude-gpt",
];

/** Short display label for a pool. */
export const LIMIT_POOL_LABELS: Record<LimitPool, string> = {
  account: "account",
  fable: "Fable",
  api: "API",
  auto: "Auto",
  monthly: "monthly",
  gemini: "Gemini",
  "claude-gpt": "Claude/GPT",
};

/** True when `value` names a canonical pool. */
export function isLimitPool(value: unknown): value is LimitPool {
  return typeof value === "string" && (LIMIT_POOLS as readonly string[]).includes(value);
}

/**
 * Cursor reports billing-cycle usage, which the route snapshot turns into
 * three windows: `monthly` (all included usage), `monthly · API` (named models
 * such as Gemini or Grok) and `monthly · Auto` (Cursor's own models).
 */
export const CURSOR_API_WINDOW = "monthly · API";
export const CURSOR_AUTO_WINDOW = "monthly · Auto";

/**
 * Antigravity's quota reader (`parseAntigravityQuotaSummary` in
 * `lib/devtools.ts`) labels Gemini windows with no scope (`5h`, `weekly`) and
 * the Claude and GPT windows `5h · Claude/GPT` and `weekly · Claude/GPT`.
 */
export const ANTIGRAVITY_CLAUDE_GPT_SCOPE = "Claude/GPT";

const CURSOR_AUTO_MODEL = /^(auto|composer)/i;

/**
 * The pool a launch of `tool` with `model` spends:
 *
 * - Claude Code: `fable` for a Fable model, otherwise `account`.
 * - Cursor: `auto` for Auto or Composer models, otherwise `api`.
 * - Antigravity: `gemini` for a Gemini model, otherwise `claude-gpt`.
 * - Codex: `account`.
 */
export function limitPoolFor(tool: DevtoolName, model?: string | null): LimitPool {
  const m = model?.trim() ?? "";
  switch (tool) {
    case "claude-code":
      return /fable/i.test(m) ? "fable" : "account";
    case "cursor":
      return CURSOR_AUTO_MODEL.test(m) ? "auto" : "api";
    case "antigravity":
      return /^gemini/i.test(m) ? "gemini" : "claude-gpt";
    default:
      return "account";
  }
}

/**
 * True when a hit on `hitPool` stops launches that spend `pool`: the same
 * pool, an `account` hit (every pool of that account), or a `monthly` hit
 * (Cursor's total, which stops `api` and `auto`).
 */
export function poolBlockedBy(hitPool: LimitPool, pool: LimitPool): boolean {
  if (hitPool === pool || hitPool === "account") return true;
  return hitPool === "monthly" && (pool === "api" || pool === "auto");
}

/** Window length from its label: "5h", "5h · …", "45m", "3d", "weekly…" (7 days), "monthly…" (30 days). */
export function windowDurationMs(window: string): number | null {
  const m = /^(\d+)\s*(m|h|d)(?:\s*·|$)/i.exec(window.trim());
  if (m) {
    const unit = m[2]?.toLowerCase();
    return Number(m[1]) * (unit === "m" ? MINUTE : unit === "h" ? HOUR : DAY);
  }
  if (/^weekly/i.test(window)) return 7 * DAY;
  if (/^monthly/i.test(window)) return 30 * DAY;
  return null;
}

/** The scope after `·` in a window label (`weekly · Fable` → `Fable`), or null. */
export function windowScope(window: string): string | null {
  const i = window.indexOf("·");
  if (i < 0) return null;
  const scope = window.slice(i + 1).trim();
  return scope || null;
}

/** True when a scoped limit applies to `model`: any scope word of three or more letters appears in it. */
export function scopeMatchesModel(scope: string, model: string | undefined): boolean {
  if (!model) return false;
  const m = model.toLowerCase();
  return scope
    .toLowerCase()
    .split(/[^a-z0-9.]+/)
    .some((word) => word.length >= 3 && m.includes(word));
}

/**
 * True when the quota `window` applies to a launch of `tool` with `model`.
 *
 * Cursor: the `monthly` total and the model's own pool window
 * (`monthly · API` or `monthly · Auto`), never the other pool's; with no model
 * only the total applies.
 *
 * Antigravity: an unscoped window is the Gemini pool's and a
 * `· Claude/GPT` window is the Claude/GPT pool's, so each applies only to a
 * model of its own pool. With no model the launch runs agy's default Gemini
 * model, so only the Gemini windows apply. Any other scope applies when it
 * names the model.
 *
 * Other tools, or no tool: an unscoped window always applies and a scoped one
 * applies when its scope names the model.
 */
export function poolWindowMatches(
  tool: DevtoolName | undefined,
  window: string,
  model: string | undefined,
): boolean {
  if (tool === "cursor") {
    if (window === "monthly") return true;
    if (!model?.trim()) return false;
    return (
      window === (limitPoolFor("cursor", model) === "auto" ? CURSOR_AUTO_WINDOW : CURSOR_API_WINDOW)
    );
  }
  const scope = windowScope(window);
  if (tool === "antigravity") {
    const pool = model?.trim() ? limitPoolFor("antigravity", model) : "gemini";
    if (!scope) return pool === "gemini";
    if (scope === ANTIGRAVITY_CLAUDE_GPT_SCOPE) return pool === "claude-gpt";
    return scopeMatchesModel(scope, model);
  }
  return !scope || scopeMatchesModel(scope, model);
}

/** One account the usage reader found, as far as store matching needs it. */
export interface StoreAccount {
  tool: DevtoolName;
  id: string;
  /** Credential files and folders the account was read from. */
  stores: readonly string[];
}

function normalizeDir(path: string, home: string): string {
  const expanded = path === "~" ? home : path.startsWith("~/") ? join(home, path.slice(2)) : path;
  return resolve(expanded);
}

function within(path: string, dir: string): boolean {
  const rel = relative(dir, path);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

/**
 * The usage reader's account id for a sign-in folder (`CLAUDE_CONFIG_DIR`,
 * `CODEX_HOME`, an Antigravity profile folder): the account of `tool` with a
 * store inside `dir`. When none matches, `<tool>:dir:<absolute path>`, with
 * `~` expanded against `home`, so two writers never key one folder two ways.
 */
export function accountIdForStore(
  tool: DevtoolName,
  dir: string,
  accounts: readonly StoreAccount[],
  home: string = homedir(),
): string {
  const abs = normalizeDir(dir, home);
  const match = accounts.find(
    (a) => a.tool === tool && a.stores.some((s) => within(normalizeDir(s, home), abs)),
  );
  return match ? match.id : `${tool}:dir:${abs}`;
}
