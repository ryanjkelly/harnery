/**
 * Contracts for starting an agent CLI (Claude Code, Codex, Cursor Agent,
 * Antigravity, OpenCode) from the toolkit layer. ADR 0284.
 *
 * Three pieces, each usable alone:
 * - a CLI profile per tool: fixed facts, an argument builder and a reply
 *   parser, with no I/O (`clis/*.ts`);
 * - one process runner over `lib/exec` (`run.ts`);
 * - one environment builder whose profile the caller must name (`env.ts`).
 *
 * Routing (which tool, which fallback, which substitute) is the caller's
 * policy and never lives here. Nothing in this folder may import the
 * coordination core (`scripts/check-layering.ts`).
 */

import type { LimitNotice } from "../usage/types.ts";

export type AgentCli = "claude-code" | "codex" | "cursor" | "antigravity" | "opencode";

/**
 * How a launch's environment is built. There is no default: the caller names
 * one, because the profiles have opposite rules on purpose.
 *
 * - `workflow-child`: copy the parent's environment, keep API keys (unless
 *   `subscriptionOnly`) and the sign-in locators (`CLAUDE_CONFIG_DIR`,
 *   `CODEX_HOME`, `CURSOR_CONFIG_DIR`), delete every other adapter session
 *   variable. Used by `harn run` workers.
 * - `isolated`: copy the parent's environment minus every secret-shaped
 *   variable, every API key, coordination identity (`HARNERY_*`), adapter
 *   session variables and the host's own prefixes. Used by one-shot children
 *   such as a consult or a screenshot critique, so they bill the stored
 *   subscription login and never an API key.
 * - `allowlist`: copy only the named variables plus `CODEX_HOME`, never an
 *   API key. Used by scheduled jobs, which run only on a CLI with an
 *   operating-system sandbox (Codex today).
 */
export type EnvProfile = "workflow-child" | "isolated" | "allowlist";

export interface BuildAgentEnvOptions {
  profile: EnvProfile;
  /** Where values come from. Defaults to `process.env`. */
  source?: Readonly<Record<string, string | undefined>>;
  /** `workflow-child` only: delete every API-key variable too. */
  subscriptionOnly?: boolean;
  /** `isolated` only: the host's own variable prefixes, dropped as well. */
  extraScrubPrefixes?: readonly string[];
  /** `allowlist` only: the variable names to keep, read from `source`. */
  allowNames?: readonly string[];
  /** Account selection, applied after the scrub so it always survives. */
  account?: Readonly<Record<string, string>>;
  /** Markers set last (`HARNERY_WORKFLOW_CHILD`, run and agent ids). Never an API key. */
  set?: Readonly<Record<string, string>>;
}

/**
 * What a CLI's read-only mode actually enforces. Never merged into one flag:
 * scheduled jobs require `os-sandbox` (ADR 0039), and a `harn run` proof file
 * records which kind was in force.
 *
 * - `os-sandbox`: the vendor's own filesystem sandbox (Codex `--sandbox read-only`).
 * - `tool-restricted`: the model is offered only reading tools; the process
 *   itself could still write.
 * - `none`: the CLI has no read-only mode.
 */
export type ReadOnlyKind = "os-sandbox" | "tool-restricted" | "none";

/** Fixed facts about one CLI, shared by every launcher and the core's adapter catalog. */
export interface CliFacts {
  id: AgentCli;
  displayName: string;
  binary: string;
  installHint: string;
  loginHint: string;
  /**
   * The oldest CLI version whose behavior Harnery relies on, as `x.y.z`.
   * `doctor` warns below it and a workflow launch refuses. Absent: no minimum.
   */
  minimumVersion?: string;
  /** The API-key variable that would bill per token instead of the subscription. */
  apiKeyEnv: string;
  effortValues: readonly string[];
  /**
   * Antigravity model ids already carry an effort (`gemini-4-neon-xhigh`).
   * `agy` 1.5.25 accepts `--model <base> --effort <e>` or a full id alone, and
   * rejects a full id with a different `--effort`. Checked live 2026-12-05.
   */
  effortInModelId?: boolean;
  readOnly: ReadOnlyKind;
  /** Vendor sandbox modes the CLI renders (Codex only today). */
  sandboxModes?: Readonly<Record<string, string>>;
  /** Arguments that remove the CLI's prompts and sandbox for a qualified full-access launch (ADR 0192). */
  fullAccessArgv?: readonly string[];
}

/** One launch, described independently of any caller. */
export interface LaunchRequest {
  cli: AgentCli;
  prompt: string;
  cwd: string;
  model?: string;
  effort?: string;
  timeoutMs: number;
  maxTurns?: number;
  /** `tool-restricted` or `os-sandbox` read-only, as the CLI supports. */
  readOnly?: boolean;
  /** Skip Codex project instructions for a read-only judge. */
  projectDocs?: false;
  /** No tools, no settings sources, no session persistence (critique, semantic). */
  lean?: boolean;
  /** Claude Code MCP servers; `"none"` unless asked. */
  mcp?: "none" | "inherit" | { mcpServers: Record<string, unknown> };
  /** Paths of images attached to the prompt. */
  images?: readonly string[];
  /** A JSON schema the reply must match, where the CLI supports one. */
  jsonSchema?: Record<string, unknown>;
  /** Full-access arguments, already qualified by the caller. */
  fullAccess?: boolean;
  /** Extra arguments the caller adds at the end. */
  extraArgs?: readonly string[];
  /**
   * Where a CLI that delivers its final message out of band writes it
   * (Codex `--output-last-message`; required there). The runner reads it
   * back into `RawRun.outputFileText`.
   */
  outputFile?: string;
  /** Extra writable roots for a CLI with a vendor sandbox (Codex). */
  writableRoots?: readonly string[];
}

/** A CLI's reply, normalized. */
export interface CliReply {
  ok: boolean;
  text: string;
  sessionId?: string;
  /** Cost the CLI reported. Absent means unknown, never free. Kept on a failed reply when known. */
  costUsd?: number;
  /** Actions Antigravity's read-only rules refused. */
  deniedActions?: string[];
  error?: string;
  /** The failure reads as the vendor's side (overload, 5xx). */
  upstream?: boolean;
  /** The reply was a usage-limit notice. */
  limit?: LimitNotice;
}

/** Raw process outcome handed to a reply parser. */
export interface RawRun {
  stdout: string;
  stderr: string;
  exitCode: number | null;
  timedOut: boolean;
  durationMs: number;
  spawnErrno?: string;
  /** The text of `LaunchRequest.outputFile` after the run, when it exists. */
  outputFileText?: string;
  /** The signal that ended the child (POSIX process-group runs). `exitCode` is then null. */
  signal?: NodeJS.Signals;
  /** True when combined output passed the runner's limit and the group was killed. */
  outputLimitExceeded?: boolean;
}

export interface CliProfile {
  facts: CliFacts;
  /** argv[0] is the binary name; the runner resolves it. */
  buildArgv(req: LaunchRequest): string[];
  parseReply(raw: RawRun): CliReply;
}
