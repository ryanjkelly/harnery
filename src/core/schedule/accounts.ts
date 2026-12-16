/**
 * Ordered account resolution and failover classification for scheduled agents.
 *
 * A job's `agent.accounts` list names accounts in strict priority order (for
 * example an organization seat first and a personal seat second). Unlike
 * `headlessAccounts()` — which ranks accounts by remaining room — scheduled
 * jobs preserve the operator's declared order and move to the next account
 * only when the current one is unavailable, exhausted, or hits a usage-limit,
 * sign-in, or upstream service error.
 *
 * Personal credential paths are never stored in `.harnery/schedules.jsonc`;
 * they are resolved locally at run time from Harnery's devtools / T3 account
 * discovery (`lib/usage-route`).
 */

import { homedir } from "node:os";
import type { DevtoolName } from "../../lib/devtools.ts";
import {
  activeLimitHits,
  isUsageLimitText,
  parseLimitNotice,
  recordLimitHit,
} from "../../lib/usage/limit-hits.ts";
import { limitPoolFor } from "../../lib/usage/pools.ts";
import {
  headlessAccounts,
  loadRouteAccounts,
  type RouteAccount,
  type RouteInstance,
  readT3Instances,
} from "../../lib/usage-route.ts";

export interface ResolvedScheduleAccountReady {
  label: string;
  status: "ready";
  tool: DevtoolName;
  accountId: string;
  home: string;
  env: Record<string, string>;
}

export interface ResolvedScheduleAccountUnavailable {
  label: string;
  status: "unavailable" | "exhausted";
  reason: string;
}

export type ResolvedScheduleAccount =
  | ResolvedScheduleAccountReady
  | ResolvedScheduleAccountUnavailable;

export interface ResolveScheduleAccountsOptions {
  adapter: string;
  accounts: readonly string[];
  model?: string;
  home?: string;
  now?: number;
  /** Test seam replacing `loadRouteAccounts`. */
  loadAccounts?: (tool: DevtoolName) => Promise<RouteAccount[] | null>;
  /** Test seam replacing `readT3Instances`. */
  readInstances?: () => RouteInstance[];
}

const ADAPTER_ACCOUNT_MAP: Readonly<Record<string, { tool: DevtoolName; envVar: string }>> = {
  "claude-code": { tool: "claude-code", envVar: "CLAUDE_CONFIG_DIR" },
  codex: { tool: "codex", envVar: "CODEX_HOME" },
};

/** Adapter tool and locator variable for ordered account selection, or null when unsupported. */
export function scheduleAccountBinding(
  adapter: string,
): { tool: DevtoolName; envVar: string } | null {
  return Object.hasOwn(ADAPTER_ACCOUNT_MAP, adapter)
    ? (ADAPTER_ACCOUNT_MAP[adapter] as { tool: DevtoolName; envVar: string })
    : null;
}

/**
 * Resolve a job's declared `accounts` in exact listed order. Accounts that are
 * missing, logged out, or at 0% remaining room (including an active limit hit)
 * are returned as `unavailable` or `exhausted` so the launcher can record why
 * each was skipped and move to the next one.
 */
export async function resolveOrderedScheduleAccounts(
  opts: ResolveScheduleAccountsOptions,
): Promise<ResolvedScheduleAccount[]> {
  const binding = scheduleAccountBinding(opts.adapter);
  if (!binding) {
    return opts.accounts.map((label) => ({
      label,
      status: "unavailable",
      reason: `adapter "${opts.adapter}" does not support named account selection`,
    }));
  }
  const home = opts.home ?? homedir();
  const now = opts.now ?? Date.now();
  const routeAccounts = opts.loadAccounts
    ? await opts.loadAccounts(binding.tool)
    : await loadRouteAccounts({ tool: binding.tool, home, now });
  const instances = opts.readInstances ? opts.readInstances() : readT3Instances(home);
  const limitHits = activeLimitHits({ home, now });
  const discovered = headlessAccounts({
    tool: binding.tool,
    accounts: routeAccounts ?? [],
    instances,
    model: opts.model,
    now,
    limitHits,
  });

  const matchByLabel = (label: string) => {
    const want = label.trim().toLowerCase();
    return discovered.find(
      (acct) =>
        (acct.email && acct.email.trim().toLowerCase() === want) ||
        acct.accountId.trim().toLowerCase() === want,
    );
  };

  return opts.accounts.map((label): ResolvedScheduleAccount => {
    const found = matchByLabel(label);
    if (!found) {
      return {
        label,
        status: "unavailable",
        reason: `signed-in ${binding.tool} account "${label}" was not found on this machine`,
      };
    }
    if (found.room && found.room.left <= 0) {
      const resetNote = found.room.resetsAt ? ` (resets ${found.room.resetsAt})` : "";
      return {
        label,
        status: "exhausted",
        reason: `usage limit exhausted on ${found.room.window}${resetNote}`,
      };
    }
    return {
      label,
      status: "ready",
      tool: binding.tool,
      accountId: found.accountId,
      home: found.home,
      env: { [binding.envVar]: found.home },
    };
  });
}

export interface ScheduleFailoverClassification {
  failover: boolean;
  limitHit: boolean;
  reason: string;
}

const TIMEOUT_PATTERN = /\b(?:timed?\s*out|deadline(?:\s+passed)?|etimedout)\b/i;
const AUTH_PATTERN =
  /\b(?:not\s+logged\s+in|please\s+log\s+in|authentication[_\s-]*error|unauthorized|invalid[_\s-]*auth|session\s+expired|re-?authenticate|http\s*401|\b401\b)\b/i;
const OUTAGE_PATTERN =
  /\b(?:overloaded[_\s-]*error|service\s+unavailable|bad\s+gateway|gateway\s+timeout|http\s*50[234]|http\s*529|\b529\b|\b503\b|rate[_\s-]*limit[_\s-]*error)\b/i;

/**
 * Decide whether a failed attempt warrants failing over to the next configured
 * account. Timeouts and ordinary task failures never fail over: switching
 * accounts on a failed fix or hung command would only burn a second seat.
 */
export function classifyScheduleFailover(
  error: string | undefined,
  text: string | undefined,
): ScheduleFailoverClassification {
  const combined = [error ?? "", text ?? ""].filter(Boolean).join("\n");
  if (!combined.trim()) {
    return { failover: false, limitHit: false, reason: "agent failed" };
  }
  const firstLine = (error ?? text ?? "agent failed").split(/\r?\n/)[0] ?? "agent failed";
  if (TIMEOUT_PATTERN.test(error ?? "")) {
    return { failover: false, limitHit: false, reason: firstLine };
  }
  if (isUsageLimitText(combined)) {
    return { failover: true, limitHit: true, reason: `usage limit reached: ${firstLine}` };
  }
  if (AUTH_PATTERN.test(combined)) {
    return { failover: true, limitHit: false, reason: `sign-in error: ${firstLine}` };
  }
  if (OUTAGE_PATTERN.test(combined)) {
    return { failover: true, limitHit: false, reason: `service unavailable: ${firstLine}` };
  }
  return { failover: false, limitHit: false, reason: firstLine };
}

/** Record a usage-limit hit observed during a scheduled run so peers avoid that seat. */
export function recordScheduleAccountLimitHit(opts: {
  account: ResolvedScheduleAccountReady;
  model?: string;
  text: string;
  home?: string;
  now?: number;
}): boolean {
  const now = opts.now ?? Date.now();
  const parsed = parseLimitNotice(opts.text, now);
  const summary =
    parsed?.summary ?? opts.text.split(/\r?\n/).find((l) => l.trim().length > 0) ?? "usage limit";
  return recordLimitHit(
    {
      tool: opts.account.tool,
      accountId: opts.account.accountId,
      pool: limitPoolFor(opts.account.tool, opts.model),
      hitAt: new Date(now).toISOString(),
      resetsAt: parsed?.resetsAt ?? null,
      resetEstimated: parsed ? parsed.resetEstimated : true,
      source: "harnery-schedule",
      summary,
    },
    { home: opts.home, now },
  );
}
