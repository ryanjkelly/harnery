/**
 * Adapter payload parser. One file because all three adapters (CC, Cursor,
 * Codex) share most of their PreToolUse / PostToolUse field names (Codex's
 * field names match CC's directly) and Cursor's deltas are small enough to
 * branch inline.
 *
 * The parser is intentionally tolerant: every field reads through `pickStr`,
 * `pickNum`, etc., so a missing key returns `undefined` instead of throwing.
 * Phase 2 ship criterion is "parser correctness across thousands of real
 * events without affecting behavior": fail-soft beats fail-hard.
 */

import { homedir } from "node:os";
import { join } from "node:path";
import type { Adapter } from "../../adapter.ts";

export interface ParsedPayload {
  hook_event_name?: string;
  session_id?: string;
  agent_id?: string;
  subagent_id?: string;
  conversation_id?: string;
  parent_session_id?: string;
  turn_id?: string;
  parent_turn_id?: string;
  transcript_path?: string;
  cwd?: string;
  pid?: number;
  model?: string;
  /** CC stamps the effective effort level ({level}) on tool hooks and Stop;
   * absent on SessionStart/UserPromptSubmit and on models with no dial. */
  effort?: string;
  source?: string; // SessionStart: "startup" | "resume" | …
  prompt?: string; // UserPromptSubmit / beforeSubmitPrompt
  agent_message?: string; // Cursor PreToolUse: user-visible assistant text before the tool
  tool_name?: string; // Pre/PostToolUse
  /** OpenCode only: the per-thread T3 Code server (`t3-code-<16 hex>`) a T3 tool was called on. */
  tool_server?: string;
  tool_input?: unknown; // Pre/PostToolUse: the model's call arguments
  tool_response?: unknown; // PostToolUse: the tool's output (string or object)
  tool_use_id?: string; // CC ties pre/post via this; Codex echoes it too
  stop_hook_active?: boolean; // Stop
  clean_exit?: boolean; // SessionEnd
  exit_status?: string; // SubagentStop
  reason?: string; // SubagentStop / StopFailure
  /** Privacy-safe Cursor execution surface, derived from native lifecycle metadata. */
  cursor_mode?: "local" | "cloud" | "unknown";
  /** original parsed object, preserved for callers that need a field we didn't pluck. */
  raw: Record<string, unknown>;
}

/**
 * Parse the raw stdin payload string for any adapter. Returns null when JSON
 * parse fails (Cursor occasionally fires hooks with no payload).
 */
export function parsePayload(raw: string, adapter: Adapter): ParsedPayload | null {
  if (!raw || raw.trim().length === 0) return null;
  let json: Record<string, unknown>;
  try {
    json = JSON.parse(raw) as Record<string, unknown>;
  } catch {
    return null;
  }

  const rawSessionId = pickStr(json, "session_id");
  const rawConversationId = pickStr(json, "conversation_id");
  const antigravity = adapter === "antigravity" ? normalizeAntigravityPayload(json) : null;
  const sessionId = antigravity?.sessionId ?? normalizeSessionId(adapter, rawSessionId);
  const conversationId =
    antigravity?.conversationId ?? normalizeSessionId(adapter, rawConversationId);
  const parentSessionId = normalizeSessionId(adapter, pickStr(json, "parent_session_id"));
  const hookEventName = antigravity?.hookEventName ?? pickStr(json, "hook_event_name");
  const cursorGenerationId = adapter === "cursor" ? pickStr(json, "generation_id") : undefined;
  const cursorShellHook =
    adapter === "cursor" &&
    (hookEventName === "beforeShellExecution" || hookEventName === "afterShellExecution");
  const cursorCommand = cursorShellHook ? pickStr(json, "command") : undefined;
  const openCodeT3Tool =
    adapter === "opencode" ? parseOpenCodeT3Tool(pickStr(json, "tool_name")) : undefined;
  const proxied = unwrapToolProxy(
    antigravity !== null
      ? antigravity.toolName
      : cursorShellHook
        ? "Shell"
        : adapter === "opencode"
          ? (openCodeT3Tool?.toolName ?? pickStr(json, "tool_name"))
          : pickStr(json, "tool_name"),
    antigravity !== null ? antigravity.toolInput : normalizeToolInput(json.tool_input, adapter),
  );
  const normalizedToolInput = proxied.toolInput;
  const normalizedRaw =
    adapter === "cursor"
      ? {
          ...json,
          ...(sessionId ? { session_id: sessionId } : {}),
          ...(conversationId ? { conversation_id: conversationId } : {}),
          ...(parentSessionId ? { parent_session_id: parentSessionId } : {}),
        }
      : adapter === "antigravity"
        ? {
            ...json,
            ...(sessionId ? { session_id: sessionId } : {}),
            ...(conversationId ? { conversation_id: conversationId } : {}),
            ...(antigravity?.cwd ? { cwd: antigravity.cwd } : {}),
            ...(antigravity?.transcriptPath ? { transcript_path: antigravity.transcriptPath } : {}),
            ...(antigravity?.prompt ? { prompt: antigravity.prompt } : {}),
          }
        : json;

  return {
    hook_event_name: hookEventName,
    session_id: sessionId,
    agent_id: pickStr(json, "agent_id"),
    subagent_id: pickStr(json, "subagent_id"),
    conversation_id: conversationId,
    parent_session_id: parentSessionId,
    // Claude Code names its native turn identifier prompt_id; both are the
    // adapter's turn-scoped id and feed native turn stamping (ADR 0078).
    turn_id: pickStr(json, "turn_id") ?? pickStr(json, "prompt_id") ?? cursorGenerationId,
    parent_turn_id: pickStr(json, "parent_turn_id"),
    transcript_path: antigravity?.transcriptPath ?? pickStr(json, "transcript_path"),
    cwd: antigravity?.cwd ?? pickStr(json, "cwd"),
    pid: pickNum(json, "pid"),
    model: antigravity?.model ?? pickStr(json, "model"),
    effort: pickEffortLevel(json) ?? antigravity?.effort,
    source: pickStr(json, "source"),
    prompt: antigravity?.prompt ?? pickStr(json, "prompt"),
    agent_message: pickStr(json, "agent_message"),
    tool_name: proxied.toolName,
    ...(openCodeT3Tool ? { tool_server: openCodeT3Tool.server } : {}),
    tool_input: cursorCommand ? { command: cursorCommand } : normalizedToolInput,
    tool_response:
      antigravity !== null
        ? antigravity.toolResponse
        : hookEventName === "afterShellExecution"
          ? json.output
          : json.tool_response,
    tool_use_id: antigravity?.toolUseId ?? pickStr(json, "tool_use_id"),
    stop_hook_active: antigravity?.stopHookActive ?? pickBool(json, "stop_hook_active"),
    clean_exit: pickBool(json, "clean_exit"),
    exit_status: pickStr(json, "exit_status"),
    reason: antigravity?.reason ?? pickStr(json, "reason"),
    cursor_mode: cursorMode(json, adapter, rawSessionId, rawConversationId),
    raw: normalizedRaw,
  };
}

/**
 * Antigravity encodes hook payloads as camelCase protojson (`conversationId`,
 * `workspacePaths`, `transcriptPath`, `modelName`, `lastUserInput`,
 * `toolCall: { id, name, args }`, `continuationActive`, `terminationReason`).
 * Normalize tool names and key arguments into Harnery's canonical shapes so
 * shell guards, file-claim guards, and line-change tracking work without
 * branching on Antigravity downstream.
 */
function normalizeAntigravityPayload(json: Record<string, unknown>): {
  hookEventName?: string;
  sessionId?: string;
  conversationId?: string;
  cwd?: string;
  transcriptPath?: string;
  model?: string;
  effort?: string;
  prompt?: string;
  toolName?: string;
  toolInput?: unknown;
  toolResponse?: unknown;
  toolUseId?: string;
  stopHookActive?: boolean;
  reason?: string;
} {
  const conversationId =
    pickStr(json, "conversationId") ??
    pickStr(json, "conversation_id") ??
    pickStr(json, "session_id");
  const workspaces = Array.isArray(json.workspacePaths) ? json.workspacePaths : [];
  const firstWorkspace = workspaces.find((w): w is string => typeof w === "string" && w.length > 0);
  const cwd = pickStr(json, "cwd") ?? firstWorkspace;
  const rawTranscriptPath = pickStr(json, "transcriptPath") ?? pickStr(json, "transcript_path");
  const transcriptPath =
    rawTranscriptPath && (rawTranscriptPath === "~" || rawTranscriptPath.startsWith("~/"))
      ? join(homedir(), rawTranscriptPath.slice(2))
      : rawTranscriptPath;
  const model = pickStr(json, "modelName") ?? pickStr(json, "model");
  const effort = pickAntigravityModelEffort(model);
  const prompt = pickStr(json, "lastUserInput") ?? pickStr(json, "prompt");
  const hookEventName = pickStr(json, "hookEventName") ?? pickStr(json, "hook_event_name");
  const stopHookActive = pickBool(json, "continuationActive") ?? pickBool(json, "stop_hook_active");
  const reason = pickStr(json, "terminationReason") ?? pickStr(json, "reason");

  const toolCall =
    json.toolCall && typeof json.toolCall === "object" && !Array.isArray(json.toolCall)
      ? (json.toolCall as Record<string, unknown>)
      : null;
  const rawToolName = toolCall ? pickStr(toolCall, "name") : pickStr(json, "tool_name");
  const toolUseId = toolCall ? pickStr(toolCall, "id") : pickStr(json, "tool_use_id");
  const rawArgs = toolCall ? toolCall.args : json.tool_input;
  const { toolName, toolInput } = normalizeAntigravityTool(rawToolName, rawArgs);
  const errorStr = pickStr(json, "error");
  const toolResponse = errorStr ?? json.tool_response;

  return {
    hookEventName,
    sessionId: conversationId,
    conversationId,
    cwd,
    transcriptPath,
    model,
    effort,
    prompt,
    toolName,
    toolInput,
    toolResponse,
    toolUseId,
    stopHookActive,
    reason,
  };
}

/**
 * Antigravity encodes effort in `modelName` suffixes such as
 * `gemini-4-neon-high` or `gemini-4-neon-xhigh`. Extract a known effort dial
 * only when the suffix matches Antigravity's declared effort values.
 */
function pickAntigravityModelEffort(model: string | undefined): string | undefined {
  if (!model) return undefined;
  const match = /-(low|medium|high|xhigh|max)$/i.exec(model);
  return match ? match[1]!.toLowerCase() : undefined;
}

function normalizeAntigravityTool(
  rawName: string | undefined,
  rawArgs: unknown,
): { toolName?: string; toolInput?: unknown } {
  if (!rawName) return { toolName: undefined, toolInput: rawArgs };
  const args =
    rawArgs && typeof rawArgs === "object" && !Array.isArray(rawArgs)
      ? (rawArgs as Record<string, unknown>)
      : null;
  if (rawName === "run_command") {
    const cmd = args ? (pickStr(args, "CommandLine") ?? pickStr(args, "command")) : undefined;
    return {
      toolName: "Bash",
      toolInput: args ? { ...args, ...(cmd ? { command: cmd } : {}) } : rawArgs,
    };
  }
  if (rawName === "write_file" || rawName === "write_to_file") {
    const path = args
      ? (pickStr(args, "Path") ?? pickStr(args, "TargetFile") ?? pickStr(args, "file_path"))
      : undefined;
    const content = args ? (args.Content ?? args.CodeContent ?? args.content) : undefined;
    return {
      toolName: "Write",
      toolInput: args
        ? {
            ...args,
            ...(path ? { file_path: path } : {}),
            ...(typeof content === "string" ? { content } : {}),
          }
        : rawArgs,
    };
  }
  if (
    rawName === "edit_file" ||
    rawName === "replace_file_content" ||
    rawName === "multi_replace_file_content"
  ) {
    const path = args
      ? (pickStr(args, "Path") ?? pickStr(args, "TargetFile") ?? pickStr(args, "file_path"))
      : undefined;
    const oldStr = args ? (args.Target ?? args.TargetContent ?? args.old_string) : undefined;
    const newStr = args
      ? (args.Replacement ?? args.ReplacementContent ?? args.new_string)
      : undefined;
    return {
      toolName: "Edit",
      toolInput: args
        ? {
            ...args,
            ...(path ? { file_path: path } : {}),
            ...(typeof oldStr === "string" ? { old_string: oldStr } : {}),
            ...(typeof newStr === "string" ? { new_string: newStr } : {}),
          }
        : rawArgs,
    };
  }
  if (rawName === "read_file" || rawName === "view_file") {
    const path = args
      ? (pickStr(args, "Path") ?? pickStr(args, "AbsolutePath") ?? pickStr(args, "file_path"))
      : undefined;
    return {
      toolName: "Read",
      toolInput: args ? { ...args, ...(path ? { file_path: path } : {}) } : rawArgs,
    };
  }
  return { toolName: rawName, toolInput: rawArgs };
}

/** CC sends `effort` as an object ({"level":"high"}); tolerate a bare string
 * in case an adapter flattens it. */
function pickEffortLevel(json: Record<string, unknown>): string | undefined {
  const effort = json.effort;
  if (typeof effort === "string" && effort.length > 0) return effort;
  if (typeof effort === "object" && effort !== null && !Array.isArray(effort)) {
    const level = (effort as Record<string, unknown>).level;
    if (typeof level === "string" && level.length > 0) return level;
  }
  return undefined;
}

/**
 * Cursor prefixes cloud/private-worker conversations with `bc-`. Current
 * sessionStart payloads also expose `is_background_agent`; either native
 * signal is enough to classify the execution surface without retaining text.
 */
function cursorMode(
  json: Record<string, unknown>,
  adapter: Adapter,
  sessionId: string | undefined,
  conversationId: string | undefined,
): ParsedPayload["cursor_mode"] {
  if (adapter !== "cursor") return undefined;
  const background = pickBool(json, "is_background_agent");
  if (background === true) return "cloud";
  if (background === false) return "local";
  const nativeId = conversationId ?? sessionId;
  if (!nativeId) return "unknown";
  return nativeId.startsWith("bc-") ? "cloud" : "local";
}

/**
 * Antigravity's built-in MCP dispatcher: `call_mcp_tool` with
 * `{ ServerName, ToolName, Arguments }`.
 */
const ANTIGRAVITY_MCP_DISPATCH = "call_mcp_tool";

/**
 * T3 Code's deferred-proxy MCP tool, `<server prefix>tool_call` with
 * `{ name, arguments }`. T3 exposes it to every provider it hosts, so the
 * match covers each adapter's prefix (`mcp__t3-code__`, `mcp__t3_code__`,
 * `mcp_t3-code_`).
 */
const T3_PROXY_CALL = /^(mcp_{1,2}t3[-_]code_{1,2})tool_call$/;

/**
 * OpenCode names an MCP tool `<server>_<tool>`, and T3 Code registers its
 * server there as `t3-code-` plus sixteen hex digits that differ per thread.
 * The plugin capitalizes the first letter. Report these tools under the name
 * Claude Code uses, so every consumer that matches a T3 tool by name works.
 *
 * All of T3's OpenCode threads share one server process, so the digits are the
 * only evidence of which thread a call acts for. The server name is kept, in
 * lower case, for a consumer that has to know.
 */
const OPENCODE_T3_TOOL = /^(t3-code-[0-9a-f]{16})_(.+)$/i;

function parseOpenCodeT3Tool(
  name: string | undefined,
): { toolName: string; server: string } | undefined {
  const match = name ? OPENCODE_T3_TOOL.exec(name) : null;
  if (!match?.[1] || !match[2]) return undefined;
  return { toolName: `mcp__t3-code__${match[2]}`, server: match[1].toLowerCase() };
}

function asObject(value: unknown): Record<string, unknown> | null {
  let parsed = value;
  if (typeof value === "string") {
    try {
      parsed = JSON.parse(value) as unknown;
    } catch {
      return null;
    }
  }
  return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
    ? (parsed as Record<string, unknown>)
    : null;
}

/**
 * Report a proxied MCP call under the tool it actually runs. Antigravity can
 * reach a T3 Code tool through `call_mcp_tool`, through T3's own `tool_call`
 * proxy, or through both nested, so a rename of the thread arrives as
 * `call_mcp_tool` or `mcp_t3-code_tool_call` instead of
 * `mcp_t3-code_t3_thread_update`. Every consumer that matches a tool by name
 * (the session-title surface, the delegation surface, guards, the ledger)
 * then sees the real call. Anything that does not parse as a proxy passes
 * through unchanged.
 */
export function unwrapToolProxy(
  toolName: string | undefined,
  toolInput: unknown,
): { toolName: string | undefined; toolInput: unknown } {
  let name = toolName;
  let input = toolInput;
  if (name === ANTIGRAVITY_MCP_DISPATCH) {
    const args = asObject(input);
    const server = args ? pickStr(args, "ServerName") : undefined;
    const tool = args ? pickStr(args, "ToolName") : undefined;
    if (args && server && tool) {
      name = `mcp_${server}_${tool}`;
      input = asObject(args.Arguments) ?? {};
    }
  }
  const proxy = name ? T3_PROXY_CALL.exec(name) : null;
  if (proxy) {
    const args = asObject(input);
    const rawInner = args ? pickStr(args, "name") : undefined;
    // T3 shows the inner tool as `t3-code.t3_thread_update`; the proxy takes the bare name.
    const inner = rawInner?.slice(rawInner.lastIndexOf(".") + 1);
    if (args && inner) {
      name = `${proxy[1]}${inner}`;
      input = asObject(args.arguments) ?? {};
    }
  }
  return { toolName: name, toolInput: input };
}

/** Cursor can serialize generic tool_input as a JSON string instead of an object. */
function normalizeToolInput(value: unknown, adapter: Adapter): unknown {
  if (adapter !== "cursor" || typeof value !== "string") return value;
  try {
    return JSON.parse(value) as unknown;
  } catch {
    return value;
  }
}

/** Cursor Glass prefixes conversation ids with `bc-`; coordination uses the bare id everywhere. */
function normalizeSessionId(adapter: Adapter, value: string | undefined): string | undefined {
  if (adapter !== "cursor" || !value?.startsWith("bc-") || value.length <= 3) return value;
  return value.slice(3);
}

/**
 * Pull the bash command string out of a Bash/Shell tool_input. Returns
 * undefined for non-shell tools.
 */
export function extractBashCommand(
  toolName: string | undefined,
  toolInput: unknown,
): string | undefined {
  if (!toolName) return undefined;
  if (toolName !== "Bash" && toolName !== "Shell") return undefined;
  if (toolInput && typeof toolInput === "object") {
    const t = toolInput as Record<string, unknown>;
    const cmd = t.command;
    if (typeof cmd === "string") return cmd;
  }
  return undefined;
}

/**
 * Pull the model's description string out of a tool_input. Only Claude Code's
 * Bash tool requires this field; falls back to undefined elsewhere.
 */
export function extractToolDescription(toolInput: unknown): string | undefined {
  if (toolInput && typeof toolInput === "object") {
    const t = toolInput as Record<string, unknown>;
    const d = t.description;
    if (typeof d === "string") return d;
  }
  return undefined;
}

function pickStr(o: Record<string, unknown>, k: string): string | undefined {
  const v = o[k];
  return typeof v === "string" && v.length > 0 ? v : undefined;
}

function pickNum(o: Record<string, unknown>, k: string): number | undefined {
  const v = o[k];
  return typeof v === "number" && Number.isFinite(v) ? v : undefined;
}

function pickBool(o: Record<string, unknown>, k: string): boolean | undefined {
  const v = o[k];
  return typeof v === "boolean" ? v : undefined;
}

// ── Event-name normalization ────────────────────────────────────────────────

/**
 * Each adapter uses a slightly different name for the "same" lifecycle event.
 * Map the CLI-arg event-name (kebab-case, set by us in the wiring) to one of
 * the canonical event_types. Phase 2's CLI passes the kebab event
 * name; this returns the canonical event_type or null when the event has no
 * canonical equivalent. Cursor's shell-specific hooks are retained as reliable
 * remote/CLI fallbacks and normalized to the same tool events as generic hooks.
 */
export function normalizeEventName(
  eventName: string,
): { event_type: NormalizedEventType; intra_turn: boolean } | null {
  switch (eventName) {
    case "session-start":
      return { event_type: "session.started", intra_turn: false };
    case "session-end":
      return { event_type: "session.ended", intra_turn: false };
    case "user-prompt-submit":
    // A prompt that waited in the adapter's inbox and has now reached the model.
    case "prompt-delivered":
      return { event_type: "turn.started", intra_turn: false };
    case "stop":
      return { event_type: "turn.completed", intra_turn: false };
    case "stop-failure":
      return { event_type: "turn.completed", intra_turn: false };
    case "sub-agent-start":
      return { event_type: "agent.started", intra_turn: false };
    case "sub-agent-stop":
      return { event_type: "agent.completed", intra_turn: false };
    case "pre-tool-use":
    case "before-shell-execution":
      return { event_type: "tool.requested", intra_turn: true };
    case "permission-request":
      return { event_type: "wait.started", intra_turn: true };
    case "post-tool-use":
    case "after-shell-execution":
    case "post-tool-use-failure":
      return { event_type: "tool.completed", intra_turn: true };
    case "pre-compact":
      return { event_type: "context.compaction_started", intra_turn: false };
    case "post-compact":
      return { event_type: "context.compaction_completed", intra_turn: false };
    default:
      return null;
  }
}

export type NormalizedEventType =
  | "session.started"
  | "session.ended"
  | "turn.started"
  | "turn.completed"
  | "agent.started"
  | "agent.completed"
  | "tool.requested"
  | "wait.started"
  | "tool.completed"
  | "context.compaction_started"
  | "context.compaction_completed";
