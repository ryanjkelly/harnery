/**
 * Claude Code (`claude -p --output-format json`). ADR 0284.
 *
 * MCP: a child loads no MCP servers and no claude.ai connectors unless the
 * request asks (`mcp: "inherit"` or a server map). Connectors otherwise add
 * tens of thousands of tokens of tool schemas to every turn. The arguments
 * come from `claudeMcpLaunch`; the matching environment switch
 * (`ENABLE_CLAUDEAI_MCP_SERVERS=false`) is the caller's to set, because a
 * profile builds arguments only.
 *
 * Read-only is `tool-restricted`: the child is offered only Read, Grep and
 * Glob. Lean drops settings sources, slash commands and session persistence,
 * and offers no tools at all unless images are attached (then only Read).
 */

import type { CliFacts, CliProfile, CliReply, LaunchRequest, RawRun } from "../types.ts";
import { isUpstreamFailureText } from "./failure.ts";
import { assertEffort, fullAccessArgv, processFailure, withLimitNotice } from "./shared.ts";

/**
 * Which MCP servers a spawned `claude` child may load.
 *
 * - `"none"` (the default for every launch Harnery owns): no MCP servers and
 *   no claude.ai connectors.
 * - `"inherit"`: whatever Claude Code would load on its own, connectors
 *   included. The explicit opt-in for a launch that really uses one.
 * - `{ mcpServers }`: exactly these servers (the `--mcp-config` JSON shape),
 *   with claude.ai connectors still off.
 */
export type ClaudeMcpMode = "none" | "inherit" | { mcpServers: Record<string, unknown> };

/** The two guards that keep a `claude` child free of MCP servers: strict MCP
 * config with an empty server map, plus the env switch that stops claude.ai
 * connectors attaching mid-session (the flag alone does not cover them). */
export const CLAUDE_NO_MCP_ARGS: readonly string[] = [
  "--strict-mcp-config",
  "--mcp-config",
  '{"mcpServers":{}}',
];
export const CLAUDE_NO_CONNECTORS_ENV: Readonly<Record<string, string>> = {
  ENABLE_CLAUDEAI_MCP_SERVERS: "false",
};

/** Resolve an MCP mode to the argv and env additions for a `claude` child.
 * Throws on a malformed server map rather than launching with a guess. */
export function claudeMcpLaunch(mode: ClaudeMcpMode = "none"): {
  args: string[];
  env: Record<string, string>;
} {
  if (mode === "inherit") return { args: [], env: {} };
  if (mode === "none")
    return { args: [...CLAUDE_NO_MCP_ARGS], env: { ...CLAUDE_NO_CONNECTORS_ENV } };
  const servers = (mode as { mcpServers?: unknown } | null)?.mcpServers;
  if (!servers || typeof servers !== "object" || Array.isArray(servers)) {
    throw new Error(
      'mcp must be "none", "inherit", or { mcpServers: { <name>: <server config> } }',
    );
  }
  return {
    args: ["--strict-mcp-config", "--mcp-config", JSON.stringify({ mcpServers: servers })],
    env: { ...CLAUDE_NO_CONNECTORS_ENV },
  };
}

export const claudeFacts: CliFacts = {
  id: "claude-code",
  displayName: "Claude Code",
  binary: "claude",
  installHint: "npm install -g @anthropic-ai/claude-code",
  loginHint: "run `claude` and use /login",
  apiKeyEnv: "ANTHROPIC_API_KEY",
  effortValues: ["low", "medium", "high", "xhigh", "max"],
  readOnly: "tool-restricted",
  // Checked against 2.1.283 (ADR 0192). Claude Code has no sandbox mode flag;
  // its permission mode and its optional Bash sandbox are separate, so full
  // access needs both: bypass permissions, and a settings layer that turns
  // the Bash sandbox off in case a user or project settings file enabled it.
  fullAccessArgv: [
    "--permission-mode",
    "bypassPermissions",
    "--settings",
    '{"sandbox":{"enabled":false}}',
  ],
};

const READ_ONLY_TOOLS = "Read,Grep,Glob";

function buildClaudeArgv(req: LaunchRequest): string[] {
  assertEffort(claudeFacts, req.effort);
  const argv = ["claude", "-p", req.prompt, "--output-format", "json"];
  if (req.jsonSchema) argv.push("--json-schema", JSON.stringify(req.jsonSchema));
  if (req.maxTurns !== undefined) argv.push("--max-turns", String(req.maxTurns));
  argv.push(...fullAccessArgv(claudeFacts, req));
  if (req.model) argv.push("--model", req.model);
  if (req.effort) argv.push("--effort", req.effort);
  const hasImages = (req.images?.length ?? 0) > 0;
  if (req.readOnly) {
    argv.push("--tools", READ_ONLY_TOOLS, "--allowedTools", READ_ONLY_TOOLS);
  } else if (req.lean) {
    if (hasImages) argv.push("--tools", "Read", "--allowedTools", "Read");
    else argv.push("--tools", "");
  } else if (hasImages) {
    // Claude Code attaches no image natively: the prompt names the paths and
    // the child reads them with its own Read tool.
    argv.push("--allowedTools", "Read");
  }
  if (req.lean) argv.push("--setting-sources", "", "--disable-slash-commands");
  if (req.lean || req.readOnly) argv.push("--no-session-persistence");
  argv.push(...claudeMcpLaunch(req.mcp).args);
  if (req.extraArgs) argv.push(...req.extraArgs);
  return argv;
}

interface ClaudeEnvelope {
  type?: string;
  subtype?: string;
  is_error?: boolean;
  result?: unknown;
  session_id?: string;
  total_cost_usd?: number;
  errors?: string[];
}

function parseClaudeReplyInner(raw: RawRun): CliReply {
  const failed = processFailure(claudeFacts, raw, "claude");
  if (failed) return failed;
  let envelope: ClaudeEnvelope;
  try {
    envelope = JSON.parse(raw.stdout) as ClaudeEnvelope;
  } catch {
    return {
      ok: false,
      text: "",
      error: `result envelope was not JSON: ${raw.stdout.slice(0, 300)}`,
    };
  }
  const text = String(envelope.result ?? "");
  const ids = {
    ...(envelope.session_id !== undefined ? { sessionId: envelope.session_id } : {}),
    ...(envelope.total_cost_usd !== undefined ? { costUsd: envelope.total_cost_usd } : {}),
  };
  if (envelope.is_error) {
    const errors = (envelope.errors ?? []).join("; ");
    const envelopeError = `${envelope.subtype ?? ""} ${errors} ${text}`;
    return {
      ok: false,
      text,
      ...ids,
      error: `adapter error (${envelope.subtype ?? "unknown"}): ${errors || "see envelope"}`,
      ...(isUpstreamFailureText(envelopeError) ? { upstream: true } : {}),
    };
  }
  return { ok: true, text, ...ids };
}

function parseClaudeReply(raw: RawRun): CliReply {
  return withLimitNotice(parseClaudeReplyInner(raw), raw, "claude");
}

export const claudeProfile: CliProfile = {
  facts: claudeFacts,
  buildArgv: buildClaudeArgv,
  parseReply: parseClaudeReply,
};
