/**
 * The environment an agent CLI child starts with. ADR 0284, Decision 2.
 *
 * The caller must name a profile (`EnvProfile`); there is no default, because
 * the profiles have opposite rules on purpose:
 *
 * - `workflow-child` copies the source, deletes adapter session variables
 *   (a nested CLI that inherits them exits 1 with empty output; an empty value
 *   still reads as set, so they are deleted, never blanked), keeps API keys
 *   unless `subscriptionOnly`, and keeps the sign-in locators so a worker runs
 *   on the account its session uses.
 * - `isolated` copies the source minus every secret-shaped name, every API key,
 *   coordination identity (`HARNERY_*`), the caller's own prefixes and adapter
 *   session variables, keeps the sign-in locators, and turns off claude.ai
 *   connectors. The child can only bill its stored subscription login.
 * - `allowlist` copies only the named variables plus `CODEX_HOME`, never an
 *   API key.
 *
 * `account` is applied next and `set` last, so neither can be scrubbed away.
 * Both refuse an API-key variable name. This module does no I/O and imports
 * nothing from the coordination core.
 */

import type { BuildAgentEnvOptions, EnvProfile } from "./types.ts";

/**
 * The variable each CLI reads as an API key. A CLI prefers it over a stored
 * subscription login, so it moves billing to per-token API pricing.
 */
export const API_KEY_VARS: Record<string, string> = {
  "claude-code": "ANTHROPIC_API_KEY",
  codex: "OPENAI_API_KEY",
  cursor: "CURSOR_API_KEY",
  antigravity: "GEMINI_API_KEY",
};

/** Prefixes of the variables an agent CLI sets inside its own sessions. */
export const ADAPTER_SESSION_PREFIXES: readonly string[] = Object.freeze([
  "CLAUDE",
  "CODEX",
  "CURSOR",
  "ANTIGRAVITY",
  "OPENCODE",
]);

/**
 * Variables that say where a CLI's stored sign-in and config live. Changing
 * one changes which subscription account the child uses, so the session-var
 * scrub keeps them. OpenCode's config locators are kept for the same reason.
 */
export const ACCOUNT_LOCATOR_VARS: readonly string[] = Object.freeze([
  "CLAUDE_CONFIG_DIR",
  "CODEX_HOME",
  "CURSOR_CONFIG_DIR",
  "OPENCODE_CONFIG",
  "OPENCODE_CONFIG_DIR",
]);

/** Locators the closed `allowlist` profile adds to its named variables. */
const ALLOWLIST_LOCATOR_VARS: readonly string[] = Object.freeze(["CODEX_HOME"]);

/** Names that look like a credential. */
const SECRET_NAME = /(?:^|_)(?:API_?KEY|TOKEN|SECRET|PASSWORD|COOKIE|CREDENTIALS?)(?:_|$)/i;

const PROFILES: ReadonlySet<string> = new Set<EnvProfile>([
  "workflow-child",
  "isolated",
  "allowlist",
]);

const API_KEY_NAMES: ReadonlySet<string> = new Set(Object.values(API_KEY_VARS));
const LOCATORS: ReadonlySet<string> = new Set(ACCOUNT_LOCATOR_VARS);

/** True for a variable that would bill an API key instead of a subscription. */
export function isApiKeyVar(name: string): boolean {
  return API_KEY_NAMES.has(name);
}

/** True for an adapter session variable the scrub deletes (locators and API keys excluded). */
function isAdapterSessionVar(name: string): boolean {
  return (
    ADAPTER_SESSION_PREFIXES.some((p) => name.startsWith(p)) &&
    !API_KEY_NAMES.has(name) &&
    !LOCATORS.has(name)
  );
}

function startsWithIgnoreCase(name: string, prefix: string): boolean {
  return name.toUpperCase().startsWith(prefix.toUpperCase());
}

function workflowChildEnv(
  source: Readonly<Record<string, string | undefined>>,
  subscriptionOnly: boolean,
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(source)) {
    if (v === undefined) continue;
    if (subscriptionOnly && API_KEY_NAMES.has(k)) continue;
    if (isAdapterSessionVar(k)) continue;
    env[k] = v;
  }
  return env;
}

function isolatedEnv(
  source: Readonly<Record<string, string | undefined>>,
  extraScrubPrefixes: readonly string[],
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(source)) {
    if (v === undefined) continue;
    if (API_KEY_NAMES.has(k) || SECRET_NAME.test(k)) continue;
    if (startsWithIgnoreCase(k, "HARNERY_")) continue;
    if (extraScrubPrefixes.some((p) => p.length > 0 && startsWithIgnoreCase(k, p))) continue;
    if (isAdapterSessionVar(k)) continue;
    env[k] = v;
  }
  // claude.ai connectors attach mid-session and add tens of thousands of
  // context tokens to every one-shot child.
  env.ENABLE_CLAUDEAI_MCP_SERVERS = "false";
  return env;
}

function allowlistEnv(
  source: Readonly<Record<string, string | undefined>>,
  names: readonly string[],
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const name of [...names, ...ALLOWLIST_LOCATOR_VARS]) {
    if (API_KEY_NAMES.has(name)) continue;
    const value = source[name];
    if (value !== undefined) env[name] = value;
  }
  return env;
}

function applyValues(
  env: Record<string, string>,
  values: Readonly<Record<string, string>> | undefined,
  label: string,
): void {
  for (const [k, v] of Object.entries(values ?? {})) {
    if (API_KEY_NAMES.has(k)) {
      throw new Error(`buildAgentEnv: ${label} may not set the API-key variable ${k}`);
    }
    env[k] = v;
  }
}

/**
 * Build a child environment under the named profile. Throws when the profile
 * is missing or unknown, or when `account` or `set` names an API-key variable.
 */
export function buildAgentEnv(opts: BuildAgentEnvOptions): Record<string, string> {
  const profile = (opts as { profile?: unknown } | undefined)?.profile;
  if (typeof profile !== "string" || !PROFILES.has(profile)) {
    throw new Error(
      `buildAgentEnv: profile must be one of workflow-child, isolated, allowlist (got ${String(profile)})`,
    );
  }
  const source = opts.source ?? process.env;
  let env: Record<string, string>;
  switch (profile as EnvProfile) {
    case "workflow-child":
      env = workflowChildEnv(source, opts.subscriptionOnly === true);
      break;
    case "isolated":
      env = isolatedEnv(source, opts.extraScrubPrefixes ?? []);
      break;
    case "allowlist":
      env = allowlistEnv(source, opts.allowNames ?? []);
      break;
  }
  applyValues(env, opts.account, "account");
  applyValues(env, opts.set, "set");
  return env;
}
