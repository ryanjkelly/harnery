import { createHash } from "node:crypto";
import { sessionNameDisplayBlock } from "../../session-name-display.ts";
import { DONE_TITLE_PREFIX, isAgentNameChange, parseAgentTitle } from "../policy.ts";
import {
  type CompletedToolCall,
  type SessionTitleSurface,
  T3_CODE_SURFACE_ID,
  type TitleSurfaceContext,
  type ToolCall,
} from "../types.ts";

/**
 * T3 Code hosts agent sessions as threads and gives the agent a
 * `t3_thread_update` tool that renames its own thread (ADR 0247). Harnery
 * cannot call T3 itself, so this surface instructs the agent to make the call
 * and confirms it from the PostToolUse payload.
 *
 * OpenCode differs in two ways. T3 runs all its OpenCode threads through one
 * shared server, so `T3CODE_THREAD_ID` never names the thread; the registry
 * resolves it from T3's store instead. And OpenCode reaches MCP tools from
 * JavaScript passed to its `execute` tool, on a server named after the thread.
 * It fires hooks for the inner calls too, so confirmation works unchanged.
 *
 * At done, the operator may have typed their own title into the thread during
 * the session. Harnery's hooks cannot read the client's title, but the agent
 * can, so the done request asks the agent to read the current title with
 * `t3_thread_read` and prefix that, rather than overwrite it with the title
 * Harnery applied at start. The rename that results is confirmed as written
 * even when its text is not the owed title.
 */

/**
 * Delegated child threads carry this id prefix. T3 already titles a child
 * from its brief, so the child keeps that title and uses the name block.
 */
export const T3_DELEGATED_THREAD_PREFIX = "thread:delegated-task:";

/** T3 projects a provider's own subagents as threads with this id prefix. */
export const T3_SUBAGENT_THREAD_PREFIX = "thread:subagent:";

/** The environment variable T3 sets in the agent's shell. */
export const T3_THREAD_ID_ENV = "T3CODE_THREAD_ID";

/**
 * Claude Code reports `mcp__t3-code__…`, Codex `mcp__t3_code__…`, and
 * Antigravity `mcp_t3-code_…`. The hook parser gives OpenCode's per-thread
 * tool names the Claude Code spelling.
 */
const T3_THREAD_UPDATE_TOOL = /^mcp_{1,2}t3[-_]code_{1,2}t3_thread_update$/;
const T3_THREAD_READ_TOOL = /^mcp_{1,2}t3[-_]code_{1,2}t3_thread_read$/;
/**
 * T3's deferred-proxy search, which loads a tool's schema in providers that
 * reach T3 tools through its `tool_call` proxy. The hook parser reports
 * `tool_call` itself under the tool it runs.
 */
const T3_TOOL_SEARCH = /^mcp_{1,2}t3[-_]code_{1,2}tool_search$/;

const CLAUDE_CODE_TOOL_NAME = "mcp__t3-code__t3_thread_update";
const CODEX_TOOL_NAME = "mcp__t3_code__t3_thread_update";
const ANTIGRAVITY_TOOL_NAME = "mcp_t3-code_t3_thread_update";
const CLAUDE_CODE_READ_TOOL_NAME = "mcp__t3-code__t3_thread_read";
const CODEX_READ_TOOL_NAME = "mcp__t3_code__t3_thread_read";
const ANTIGRAVITY_READ_TOOL_NAME = "mcp_t3-code_t3_thread_read";
const TOOL_SEARCH_QUERY = `select:${CLAUDE_CODE_TOOL_NAME}`;
const DONE_TOOL_SEARCH_QUERY = `select:${CLAUDE_CODE_READ_TOOL_NAME},${CLAUDE_CODE_TOOL_NAME}`;

/** OpenCode's code-mode tool, as the Harnery plugin names it. */
const OPENCODE_CODE_MODE_TOOL = "Execute";

/** The MCP server name T3 registers in OpenCode for one thread. */
export function t3OpenCodeServerName(threadId: string): string {
  return `t3-code-${createHash("sha256").update(threadId).digest("hex").slice(0, 16)}`;
}

/** Bounds the response walk; real payloads nest two or three levels deep. */
const MAX_RESPONSE_DEPTH = 8;

export function isT3ThreadUpdateTool(name: string | undefined): boolean {
  return typeof name === "string" && T3_THREAD_UPDATE_TOOL.test(name);
}

function threadIdFor(ctx: TitleSurfaceContext): string | undefined {
  // An OpenCode server started from another agent's shell inherits that
  // agent's thread id, so for OpenCode only the resolved id counts.
  const id =
    ctx.adapter === "opencode"
      ? ctx.clientThreadId
      : (ctx.clientThreadId ?? ctx.env[T3_THREAD_ID_ENV]);
  return typeof id === "string" && id.length > 0 ? id : undefined;
}

function detect(ctx: TitleSurfaceContext): boolean {
  if (
    ctx.adapter !== "claude-code" &&
    ctx.adapter !== "codex" &&
    ctx.adapter !== "antigravity" &&
    ctx.adapter !== "opencode"
  ) {
    return false;
  }
  const id = threadIdFor(ctx);
  return (
    id !== undefined &&
    !id.startsWith(T3_DELEGATED_THREAD_PREFIX) &&
    !id.startsWith(T3_SUBAGENT_THREAD_PREFIX)
  );
}

function toolNameFor(ctx: TitleSurfaceContext): string {
  if (ctx.adapter === "codex") return CODEX_TOOL_NAME;
  if (ctx.adapter === "antigravity") return ANTIGRAVITY_TOOL_NAME;
  return CLAUDE_CODE_TOOL_NAME;
}

function readToolNameFor(ctx: TitleSurfaceContext): string {
  if (ctx.adapter === "codex") return CODEX_READ_TOOL_NAME;
  if (ctx.adapter === "antigravity") return ANTIGRAVITY_READ_TOOL_NAME;
  return CLAUDE_CODE_READ_TOOL_NAME;
}

function isDoneTitle(title: string): boolean {
  return title.startsWith(DONE_TITLE_PREFIX);
}

/** The current request is the terminal one: some accepted title is a done title. */
function isDoneRequest(accepted: readonly string[]): boolean {
  return accepted.some(isDoneTitle);
}

/**
 * A title the agent may write at done: the prefix followed by whatever the
 * thread was called, which Harnery cannot know in advance.
 */
function isWritableDoneTitle(title: string): boolean {
  return isDoneTitle(title) && title.slice(DONE_TITLE_PREFIX.length).trim().length > 0;
}

/**
 * The agent name the current request must put into the thread's title, or
 * null when the request is not an agent-name change. A session that starts in
 * a thread an earlier session titled keeps that title and changes only the
 * name (ADR 0269). The thread's wording may have been edited by hand, so the
 * agent reads the current title and replaces the name in it.
 */
function nameChangeTarget(accepted: readonly string[], ctx: TitleSurfaceContext): string | null {
  const applied = ctx.appliedTitle;
  if (!applied) return null;
  const owed = accepted.find((title) => isAgentNameChange(applied, title));
  return owed ? (parseAgentTitle(owed)?.agentName ?? null) : null;
}

/** A title in Harnery's form that carries `agentName`, whatever its description. */
function carriesAgentName(title: string, agentName: string): boolean {
  return parseAgentTitle(title)?.agentName === agentName;
}

/** A `t3_thread_read` call aimed at this session's own thread. */
function readsOwnThread(call: ToolCall, ctx: TitleSurfaceContext): boolean {
  if (typeof call.toolName !== "string" || !T3_THREAD_READ_TOOL.test(call.toolName)) return false;
  const target = asRecord(call.toolInput)?.threadId;
  const own = threadIdFor(ctx);
  return own !== undefined && target === own;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/**
 * Whether a call that names no `threadId` acts on this session's thread. T3
 * starts one server per thread, and every adapter but OpenCode can reach only
 * its own. OpenCode's shared process can reach all of them, and the server the
 * call went to decides which thread "the caller's own" is.
 */
function calledOnOwnServer(call: ToolCall, ctx: TitleSurfaceContext): boolean {
  if (ctx.adapter !== "opencode") return true;
  const own = threadIdFor(ctx);
  return own !== undefined && call.toolServer?.toLowerCase() === t3OpenCodeServerName(own);
}

function namesThread(input: Record<string, unknown>): boolean {
  return input.threadId !== undefined && input.threadId !== null && input.threadId !== "";
}

/**
 * The title of a rename call aimed at this session's thread, or null.
 * A missing or empty `threadId` means "the caller's own thread" to T3.
 */
function renameTitleFor(call: ToolCall, ctx: TitleSurfaceContext): string | null {
  if (!isT3ThreadUpdateTool(call.toolName)) return null;
  const input = asRecord(call.toolInput) ?? {};
  if (input.action !== "rename") return null;
  if (typeof input.title !== "string" || input.title.length === 0) return null;
  if (namesThread(input) ? input.threadId !== threadIdFor(ctx) : !calledOnOwnServer(call, ctx)) {
    return null;
  }
  return input.title;
}

function parseJsonText(text: string): unknown {
  const trimmed = text.trim();
  if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) return undefined;
  try {
    return JSON.parse(trimmed) as unknown;
  } catch {
    return undefined;
  }
}

/** An `isError: true` on the outer envelope, after unwrapping a JSON string. */
function responseIsError(response: unknown): boolean {
  const top = typeof response === "string" ? parseJsonText(response) : response;
  return asRecord(top)?.isError === true;
}

function responseCarriesRename(
  value: unknown,
  title: string,
  seen: Set<object>,
  depth: number,
): boolean {
  if (depth > MAX_RESPONSE_DEPTH || value === null || value === undefined) return false;
  if (typeof value === "string") {
    const parsed = parseJsonText(value);
    return parsed !== undefined && responseCarriesRename(parsed, title, seen, depth + 1);
  }
  if (typeof value !== "object") return false;
  if (seen.has(value)) return false;
  seen.add(value);
  if (Array.isArray(value)) {
    return value.some((item) => responseCarriesRename(item, title, seen, depth + 1));
  }
  const row = value as Record<string, unknown>;
  if (row.action === "rename" && row.title === title) return true;
  return Object.values(row).some((item) => responseCarriesRename(item, title, seen, depth + 1));
}

function renameSucceeded(response: unknown, title: string): boolean {
  if (responseIsError(response)) return false;
  return responseCarriesRename(response, title, new Set<object>(), 0);
}

/** The JavaScript an OpenCode agent passes to `execute` to deliver a title. */
function openCodeScript(title: string, ctx: TitleSurfaceContext): string {
  const threadId = threadIdFor(ctx) ?? "";
  const server = `const t3 = tools[${JSON.stringify(t3OpenCodeServerName(threadId))}];`;
  const agentName = nameChangeTarget([title], ctx);
  if (agentName === null && !isDoneTitle(title)) {
    return [
      server,
      `return await t3.t3_thread_update({ action: "rename", title: ${JSON.stringify(title)} });`,
    ].join("\n");
  }
  const rewrite =
    agentName !== null
      ? [
          "const parts = /^((?:\\[DONE\\] )?Agent ).+?( - .+)$/.exec(thread.title);",
          'if (!parts) return "This title has no agent name; do not rename the thread.";',
          `const title = parts[1] + ${JSON.stringify(agentName)} + parts[2];`,
        ]
      : [
          `const done = ${JSON.stringify(DONE_TITLE_PREFIX)};`,
          "const title = thread.title.startsWith(done) ? thread.title : done + thread.title;",
        ];
  return [
    server,
    `const { thread } = await t3.t3_thread_read({ threadId: ${JSON.stringify(threadId)}, limit: 1, maxCharsPerItem: 1 });`,
    ...rewrite,
    'return await t3.t3_thread_update({ action: "rename", title });',
  ].join("\n");
}

function openCodeInstruction(title: string, ctx: TitleSurfaceContext): string {
  const agentName = nameChangeTarget([title], ctx);
  const why =
    agentName !== null
      ? `An earlier session titled this thread, and this session's agent name is \`${agentName}\`. The script below changes only the agent name in the thread's current title.`
      : isDoneTitle(title)
        ? `This session is marked done. The script below puts \`${DONE_TITLE_PREFIX}\` in front of the thread's current title.`
        : "The script below gives this T3 Code thread its title.";
  return [
    "Session title required.",
    `${why} Make this your next tool call, before any prose: call the \`execute\` tool with exactly this \`code\`:`,
    "",
    "```js",
    openCodeScript(title, ctx),
    "```",
    "",
    "When the rename succeeds, do not print a name block.",
    "If the call fails or does not rename the thread, send this exact fenced block as your next assistant text instead:",
    "",
    sessionNameDisplayBlock(title),
    "",
    'Never use `action: "regenerate_title"`.',
    "After this rename, leave the thread title alone for the rest of the session. Do not rename or regenerate it yourself unless the operator asks for it, or Harnery asks again when the session is marked done.",
  ].join("\n");
}

/**
 * The command-result note. OpenCode lists no `t3_thread_update` tool to call,
 * so the shared note would name a tool the agent cannot find.
 */
function openCodeNote(title: string, ctx: TitleSurfaceContext): string {
  const does = isDoneTitle(title)
    ? `put \`${DONE_TITLE_PREFIX}\` in front of this T3 Code thread's current title`
    : nameChangeTarget([title], ctx) !== null
      ? "put this session's agent name in this T3 Code thread's current title, which an earlier session wrote"
      : "rename this T3 Code thread to suggested_session_name";
  return [
    `Next, before any prose or another tool call, ${does}: call the \`execute\` tool with exactly this \`code\`:`,
    openCodeScript(title, ctx),
    "If the call fails or does not rename the thread, send suggested_session_name verbatim by itself in a fenced code block instead.",
  ].join("\n");
}

function openCodeReminder(title: string, ctx: TitleSurfaceContext): string {
  return [
    "Session title still pending.",
    "If you have not already renamed this T3 Code thread, make this your next tool call, before any prose: call the `execute` tool with exactly this `code`:",
    "",
    "```js",
    openCodeScript(title, ctx),
    "```",
    "",
    "If you already ran it and the rename succeeded, do nothing.",
  ].join("\n");
}

function startInstruction(title: string, ctx: TitleSurfaceContext): string {
  const toolName = toolNameFor(ctx);
  const lines = [
    "Session title required.",
    "Rename this thread now, before any prose and before any other tool call.",
    `Call the T3 Code tool \`t3_thread_update\` with \`action: "rename"\` and \`title\` set to exactly this title, and do not pass a \`threadId\`:`,
    "",
    title,
    "",
  ];
  if (ctx.adapter === "claude-code") {
    lines.push(
      `In Claude Code the tool is listed as \`${toolName}\`. If its schema is not loaded yet, load it first with ToolSearch using the query \`${TOOL_SEARCH_QUERY}\`, then make the rename call.`,
    );
  } else {
    lines.push(`The tool is listed as \`${toolName}\`.`);
  }
  lines.push(
    "When the rename succeeds, do not print a name block.",
    "If the tool is unavailable or the call fails, send this exact fenced block as your next assistant text instead:",
    "",
    sessionNameDisplayBlock(title),
    "",
    'Never use `action: "regenerate_title"`. Harnery will reject other tool calls until the title is delivered.',
    "After this rename, leave the thread title alone for the rest of the session. Do not rename or regenerate it yourself unless the operator asks for it, or Harnery asks again when the session is marked done.",
  );
  return lines.join("\n");
}

function threadIdPhrase(ctx: TitleSurfaceContext): string {
  const id = threadIdFor(ctx);
  return id === undefined
    ? `\`threadId\` set to this thread's id (the \`${T3_THREAD_ID_ENV}\` environment variable)`
    : `\`threadId: ${JSON.stringify(id)}\``;
}

/**
 * The done title the agent most likely writes: the prefix on the title this
 * surface last confirmed on the thread, which is not always the session's own
 * name (a session that starts in an already-titled thread keeps that title).
 */
function expectedDoneTitle(title: string, ctx: TitleSurfaceContext): string {
  const applied = ctx.appliedTitle;
  if (!applied || isDoneTitle(applied)) return title;
  return `${DONE_TITLE_PREFIX}${applied}`;
}

function doneInstruction(owed: string, ctx: TitleSurfaceContext): string {
  const readTool = readToolNameFor(ctx);
  const updateTool = toolNameFor(ctx);
  const title = expectedDoneTitle(owed, ctx);
  const startTitle = title.slice(DONE_TITLE_PREFIX.length);
  const lines = [
    "Session title required.",
    "This session is marked done. Rename this thread now, before any prose and before any other tool call, in two steps.",
    `1. Read this thread's current title. Call the T3 Code tool \`t3_thread_read\` with ${threadIdPhrase(ctx)}, \`limit: 1\` and \`maxCharsPerItem: 1\`, and take \`thread.title\` from the result.`,
    `2. Call the T3 Code tool \`t3_thread_update\` with \`action: "rename"\` and \`title\` set to \`${DONE_TITLE_PREFIX}\` followed by that current title, and do not pass a \`threadId\`. If the current title already starts with \`${DONE_TITLE_PREFIX}\`, pass it unchanged.`,
    `If nobody edited the title during the session, the current title is \`${startTitle}\`, so the new title is exactly:`,
    "",
    title,
    "",
  ];
  if (ctx.adapter === "claude-code") {
    lines.push(
      `In Claude Code the tools are listed as \`${readTool}\` and \`${updateTool}\`. If their schemas are not loaded yet, load them first with ToolSearch using the query \`${DONE_TOOL_SEARCH_QUERY}\`, then make the two calls.`,
    );
  } else {
    lines.push(`The tools are listed as \`${readTool}\` and \`${updateTool}\`.`);
  }
  lines.push(
    "When the rename succeeds, do not print a name block.",
    "If either tool is unavailable or the rename fails, send this exact fenced block as your next assistant text instead:",
    "",
    sessionNameDisplayBlock(owed),
    "",
    'Never use `action: "regenerate_title"`. Harnery will reject other tool calls until the title is delivered.',
  );
  return lines.join("\n");
}

function nameChangeInstruction(title: string, agentName: string, ctx: TitleSurfaceContext): string {
  const readTool = readToolNameFor(ctx);
  const updateTool = toolNameFor(ctx);
  const lines = [
    "Session title required.",
    `An earlier session titled this thread, and this session's agent name is \`${agentName}\`. Change only the agent name in the title now, before any prose and before any other tool call, in two steps.`,
    `1. Read this thread's current title. Call the T3 Code tool \`t3_thread_read\` with ${threadIdPhrase(ctx)}, \`limit: 1\` and \`maxCharsPerItem: 1\`, and take \`thread.title\` from the result.`,
    `2. Call the T3 Code tool \`t3_thread_update\` with \`action: "rename"\` and \`title\` set to that current title with the name after \`Agent \` replaced by \`${agentName}\`, and do not pass a \`threadId\`. Keep every other character, including a leading \`${DONE_TITLE_PREFIX}\` and the text after \` - \`.`,
    `If nobody edited the title, the current title is \`${ctx.appliedTitle ?? ""}\`, so the new title is exactly:`,
    "",
    title,
    "",
    `If the current title already reads \`Agent ${agentName} - ...\`, pass it unchanged. If it does not have the form \`Agent <name> - <description>\`, do not rename the thread; send the fenced block below instead.`,
  ];
  if (ctx.adapter === "claude-code") {
    lines.push(
      `In Claude Code the tools are listed as \`${readTool}\` and \`${updateTool}\`. If their schemas are not loaded yet, load them first with ToolSearch using the query \`${DONE_TOOL_SEARCH_QUERY}\`, then make the two calls.`,
    );
  } else {
    lines.push(`The tools are listed as \`${readTool}\` and \`${updateTool}\`.`);
  }
  lines.push(
    "When the rename succeeds, do not print a name block.",
    "If either tool is unavailable or the rename fails, send this exact fenced block as your next assistant text instead:",
    "",
    sessionNameDisplayBlock(title),
    "",
    'Never use `action: "regenerate_title"`. Harnery will reject other tool calls until the title is delivered.',
    "After this rename, leave the thread title alone for the rest of the session. Do not rename or regenerate it yourself unless the operator asks for it, or Harnery asks again when the session is marked done.",
  );
  return lines.join("\n");
}

function instruction(title: string, ctx: TitleSurfaceContext): string {
  if (ctx.adapter === "opencode") return openCodeInstruction(title, ctx);
  const agentName = nameChangeTarget([title], ctx);
  if (agentName) return nameChangeInstruction(title, agentName, ctx);
  return isDoneTitle(title) ? doneInstruction(title, ctx) : startInstruction(title, ctx);
}

function nameChangeReminder(title: string, agentName: string, ctx: TitleSurfaceContext): string {
  return [
    "Session title still pending.",
    `An earlier session titled this thread. Before any prose or another tool call, read this thread's current title with \`${readToolNameFor(ctx)}\` (${threadIdPhrase(ctx)}, \`limit: 1\`, \`maxCharsPerItem: 1\`), then call \`${toolNameFor(ctx)}\` with \`action: "rename"\` and that title with the name after \`Agent \` replaced by \`${agentName}\`. If nobody edited the title, the new title is exactly:`,
    "",
    title,
    "",
    "If you already renamed the thread this way, do nothing.",
  ].join("\n");
}

function doneReminder(owed: string, ctx: TitleSurfaceContext): string {
  const title = expectedDoneTitle(owed, ctx);
  return [
    "Session title still pending.",
    `This session is marked done. Before any prose or another tool call, read this thread's current title with \`${readToolNameFor(ctx)}\` (${threadIdPhrase(ctx)}, \`limit: 1\`, \`maxCharsPerItem: 1\`), then call \`${toolNameFor(ctx)}\` with \`action: "rename"\` and \`${DONE_TITLE_PREFIX}\` followed by that title. If nobody edited the title, the new title is exactly:`,
    "",
    title,
    "",
    "If you already renamed the thread this way, do nothing.",
  ].join("\n");
}

function reminder(title: string, ctx: TitleSurfaceContext): string {
  if (ctx.adapter === "opencode") return openCodeReminder(title, ctx);
  const agentName = nameChangeTarget([title], ctx);
  if (agentName) return nameChangeReminder(title, agentName, ctx);
  if (isDoneTitle(title)) return doneReminder(title, ctx);
  return [
    "Session title still pending.",
    `If this thread's title is not already exactly the title below, call \`${toolNameFor(ctx)}\` with \`action: "rename"\` and that title now, before any prose or another tool call:`,
    "",
    title,
    "",
    "If you already renamed the thread to that title, do nothing.",
  ].join("\n");
}

export const t3CodeSurface: SessionTitleSurface = {
  id: T3_CODE_SURFACE_ID,
  delivery: "agent-tool",
  detect,
  clientThreadId: (ctx) => (detect(ctx) ? threadIdFor(ctx) : undefined),
  instruction,
  reminder,
  note: "Next, before any prose or another tool call, rename this thread to suggested_session_name with the T3 Code tool t3_thread_update (action: rename). If that tool is unavailable, send suggested_session_name verbatim by itself in a fenced code block.",
  nameChangeNote:
    "An earlier session titled this thread; change only the agent name in it. Next, before any prose or another tool call, read the thread's current title with the T3 Code tool t3_thread_read (limit 1, maxCharsPerItem 1), then call t3_thread_update (action: rename) with that title with the name after `Agent ` replaced by this session's name, keeping every other character. If nobody edited the title, that is suggested_session_name. If the current title is not in the form `Agent <name> - <description>`, or either tool is unavailable, do not rename the thread; send suggested_session_name verbatim by itself in a fenced code block instead.",
  noteFor: (title, ctx) => (ctx.adapter === "opencode" ? openCodeNote(title, ctx) : undefined),
  allowsWhilePending(call: ToolCall, accepted: readonly string[], ctx: TitleSurfaceContext) {
    const agentName = nameChangeTarget(accepted, ctx);
    const done = agentName === null && isDoneRequest(accepted);
    // Both the done request and the name change read the current title first.
    const reads = done || agentName !== null;
    if (
      call.toolName === "ToolSearch" ||
      (typeof call.toolName === "string" && T3_TOOL_SEARCH.test(call.toolName))
    ) {
      const query = asRecord(call.toolInput)?.query;
      if (typeof query !== "string") return false;
      return query.includes("t3_thread_update") || (reads && query.includes("t3_thread_read"));
    }
    // Each call the script makes fires its own PreToolUse and is judged there.
    if (ctx.adapter === "opencode" && call.toolName === OPENCODE_CODE_MODE_TOOL) {
      const code = asRecord(call.toolInput)?.code;
      if (typeof code !== "string") return false;
      return code.includes("t3_thread_update") || (reads && code.includes("t3_thread_read"));
    }
    if (reads && readsOwnThread(call, ctx)) return true;
    const title = renameTitleFor(call, ctx);
    if (title === null) return false;
    if (accepted.includes(title)) return true;
    if (agentName !== null) return carriesAgentName(title, agentName);
    return done && isWritableDoneTitle(title);
  },
  confirmFromTool(done: CompletedToolCall, accepted: readonly string[], ctx: TitleSurfaceContext) {
    const title = renameTitleFor(done, ctx);
    if (title === null) return null;
    const agentName = nameChangeTarget(accepted, ctx);
    const expected =
      accepted.includes(title) ||
      (agentName !== null
        ? carriesAgentName(title, agentName)
        : isDoneRequest(accepted) && isWritableDoneTitle(title));
    if (!expected) return null;
    // Antigravity's PostToolUse omits tool_response on success and reports
    // failures via its `error` field (which arrives on PostToolUseFailure).
    if (ctx.adapter === "antigravity" && done.toolResponse === undefined) return title;
    return renameSucceeded(done.toolResponse, title) ? title : null;
  },
  failedAttempt(done: CompletedToolCall, ctx: TitleSurfaceContext) {
    if (!isT3ThreadUpdateTool(done.toolName)) return false;
    const input = asRecord(done.toolInput) ?? {};
    if (input.action !== "rename") return false;
    // A failed rename of some other thread says nothing about this one.
    if (!namesThread(input) && !calledOnOwnServer(done, ctx)) return false;
    const title = typeof input.title === "string" ? input.title : "";
    if (ctx.adapter === "antigravity" && done.toolResponse === undefined) return !title;
    return !title || !renameSucceeded(done.toolResponse, title);
  },
};
