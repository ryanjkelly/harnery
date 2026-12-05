/**
 * Contracts for the record of usage limits that launches hit. ADR 0284.
 *
 * A limit belongs to an account's pool, not to a model or a folder: Claude
 * Code meters Fable apart from the rest of the account, Cursor meters named
 * models (`api`) apart from Auto (`auto`) inside one monthly total, and
 * Antigravity meters Gemini apart from its Claude and GPT models. Hits are
 * keyed by the account id Harnery's usage reader already uses
 * (`claude-code:<uuid>`, `antigravity:<email>|`), so the dashboard can show
 * them and every launcher honours the same hit.
 */


/**
 * The tools whose usage Harnery reads. `devtools-accounts.ts` re-exports this
 * as `DevtoolName`; it lives here so the usage record has no import that pulls
 * in the usage reader (and its process helpers) when only these types are needed.
 */
export type UsageTool = "claude-code" | "codex" | "cursor" | "antigravity";

/**
 * Canonical pools. `account` is the whole account (a hit there stops every
 * pool of that account); `monthly` is Cursor's total (stops `api` and `auto`).
 */
export type LimitPool = "account" | "fable" | "api" | "auto" | "monthly" | "gemini" | "claude-gpt";

/** What a reply parser reads from a usage-limit notice. */
export interface LimitNotice {
  /** ISO reset time, when the notice states one or one was assumed. */
  resetsAt: string | null;
  /** True when the reset time was assumed rather than stated by the vendor. */
  resetEstimated: boolean;
  /** The notice text, trimmed to one line. */
  summary: string;
}

/** One line of `~/.cache/harnery/devtools/limit-hits.jsonl`. */
export interface LimitHit {
  tool: UsageTool;
  /**
   * The usage reader's account id. When no account matches, the absolute
   * sign-in folder as `<tool>:dir:<path>`, never a `~` form.
   */
  accountId: string;
  pool: LimitPool;
  hitAt: string;
  resetsAt: string | null;
  resetEstimated: boolean;
  /** Who recorded it (`harn run`, a host consult or critique command). */
  source: string;
  summary?: string;
}
