/**
 * Harnery OpenCode plugin: bridges OpenCode V2 in-process lifecycle hooks to
 * `agent-hook <subcommand> --adapter opencode`, so an interactive OpenCode
 * session (TUI, `opencode run`, the desktop app) produces the same Event Ledger
 * V3 evidence as a Claude Code, Cursor, or Codex session.
 *
 * OpenCode V2 has no settings-file command hooks; its only interception point
 * is a plugin loaded into the shared background service. `harn init --adapter
 * opencode` copies this file, verbatim under a hash-stamped ownership header,
 * to `.opencode/plugins/harnery/index.ts` with a sibling `harnery.json` that
 * names the `agent-hook` launcher. OpenCode auto-discovers that directory, so
 * no `opencode.json` edit is needed.
 *
 * Contract this file keeps, because it is copied into consumer repositories:
 * - self-contained: `node:*` imports only, no relative imports, no Harnery
 *   package imports (the consumer may not have Harnery resolvable from here);
 * - fail-open: a hook that cannot reach `agent-hook` logs and returns, so a
 *   broken bridge never breaks the operator's OpenCode session;
 * - observe-only at turn end: the `stop` verdict is recorded and never
 *   re-prompts. The one exception is the status-box pilot, which is off unless
 *   `HARNERY_OPENCODE_STATUS_BOX_PILOT=1` is set for the OpenCode process.
 *
 * Event map (OpenCode → agent-hook subcommand), kept in sync with
 * `OPENCODE_EVENTS` in `src/core/hooks/adapter/events.ts`:
 *   event session.created                 → session-start (child → sub-agent-start)
 *   session.hook("prompt")                → user-prompt-submit (session-start first when
 *                                           this plugin instance has not seen the session)
 *   tool.hook("execute.before")           → pre-tool-use (deny → throw)
 *   tool.hook("execute.after")            → post-tool-use | post-tool-use-failure
 *   permission.hook("evaluate")           → permission-request
 *   session.hook("compaction"),
 *   event session.compaction.started      → pre-compact (whichever sees a compaction first)
 *   event session.compaction.ended,
 *   session.hook("context")               → post-compact (same), then context-recovered
 *   event session.inbox.delivered         → prompt-delivered (a prompt that had to wait)
 *   event session.step.started / .ended   → token counts attached to stop, post-tool-use
 *                                           and pre-compact
 *   session.hook("experimental.idle")     → stop-check (pilot only)
 *   event session.execution.succeeded     → stop (child → sub-agent-stop)
 *   event session.execution.failed        → stop-failure (child → sub-agent-stop)
 *   event session.execution.interrupted   → stop-failure (child → sub-agent-stop)
 *   event session.deleted                 → session-end
 *   shell.hook("create.before")           → PATH and platform for a tool shell
 *
 * The hook does not say which session a shell belongs to. OpenCode 2.3.2 stamps
 * `OPENCODE_SESSION_ID` itself, after this hook, so the plugin only removes ids
 * the server inherited from whatever launched it. An older runtime leaves the
 * shell without an id, which fails visibly; a guessed one would act as another agent.
 *
 * Context returned for a tool event is appended to that call's own result, so
 * the model reads it with the output and it stays in the conversation. A script
 * run by the `execute` tool makes tool calls of its own; their context goes on
 * the `execute` result, because the inner results go to the script. When several
 * scripts run at once the hooks do not say which one made a call, and a script
 * that outlived an interrupted turn has no result the model is sure to read:
 * those notices go into the next model call instead.
 *
 * A tool event names its assistant message, not the prompt it serves, so tool
 * payloads carry no `turn_id`; Harnery files them under the session's open turn.
 *
 * OpenCode also runs the "compaction" hook to write a summary ahead of time,
 * with no compaction under way. Only a compaction its own messages or events
 * report is bridged.
 *
 * The bus is asynchronous: a turn-end event can be handled after the next
 * prompt was accepted, or after its turn began. Turn state is therefore cleared
 * by what the event covers, never by session alone.
 *
 * `opencode run --standalone` stops its private server as soon as the turn ends,
 * with a signal to the server's whole process group. A hook therefore runs in a
 * process group of its own, and cleanup first lets the events already on the
 * bus finish, or the turn's `stop` would be killed or never sent.
 *
 * The `stop` payload carries the turn's last reply, which is how the status box
 * is seen. An empty `last_assistant_message` means the turn was read and had no
 * text; a missing one means the conversation could not be read.
 *
 * A turn end leaves a small marker in `.harnery/debug/opencode-pending/` while
 * its hook runs: ids and a time, never any text. One that outlived its hook is
 * logged by a later setup as `turn_end_unconfirmed`. On Linux and macOS the hook
 * may still have recorded the turn after OpenCode was gone. Nothing is sent again.
 */

import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { delimiter, dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const HARNERY_OPENCODE_PLUGIN_ID = "harnery";
export const HARNERY_OPENCODE_CONFIG_FILE = "harnery.json";
export const HARNERY_OPENCODE_CONFIG_SCHEMA = "harnery-opencode-plugin/v1";
/** Env var OpenCode stamps on a tool shell so a coord CLI run there finds its session. */
export const OPENCODE_SESSION_ENV = "OPENCODE_SESSION_ID";
/**
 * Session ids an OpenCode server can inherit from the agent shell that started
 * it. In a tool shell they name the wrong session.
 */
const INHERITED_SESSION_ENV = [
  OPENCODE_SESSION_ENV,
  "CLAUDE_CODE_SESSION_ID",
  "CURSOR_SESSION_ID",
  "CURSOR_CONVERSATION_ID",
  "CODEX_SESSION_ID",
  "CODEX_THREAD_ID",
  "ANTIGRAVITY_CONVERSATION_ID",
];
/** Turns on the status-box pilot for the whole OpenCode process. */
export const STATUS_BOX_PILOT_ENV = "HARNERY_OPENCODE_STATUS_BOX_PILOT";
const ADAPTER = "opencode";
const DEFAULT_TIMEOUT_MS = 20_000;
/** OpenCode's tool that runs a script which calls other tools. */
const CODE_MODE_TOOL = "execute";
const CONTEXT_DESCRIPTION = "Harnery coordination context";

// ── OpenCode plugin API (the subset this plugin touches) ─────────────────────

export interface OpenCodeRegistration {
  dispose(): Promise<void>;
}
export interface OpenCodeToolBefore {
  tool: string;
  readonly sessionID: string;
  readonly agent?: string;
  readonly messageID?: string;
  readonly id: string;
  input: unknown;
}
export type OpenCodeToolAfter = {
  readonly tool: string;
  readonly sessionID: string;
  readonly agent?: string;
  readonly messageID?: string;
  readonly id: string;
  readonly input: unknown;
} & (
  | { readonly status: "completed"; result: unknown }
  | { readonly status: "error"; error: unknown }
);
export interface OpenCodeSessionPrompt {
  readonly sessionID: string;
  readonly messageID?: string;
  prompt: { text?: string; [k: string]: unknown };
  metadata?: Record<string, unknown>;
  delivery?: string;
}
export interface OpenCodeSystemPart {
  type: "text";
  text: string;
  [k: string]: unknown;
}
export interface OpenCodeSessionRequest {
  readonly sessionID: string;
  readonly agent?: string;
  readonly model?: { providerID?: string; id?: string; variant?: string };
  system: OpenCodeSystemPart[];
  messages?: readonly unknown[];
  [k: string]: unknown;
}
/** `experimental.idle`: an execution is about to complete. Input added here continues it. */
export interface OpenCodeSessionIdle {
  readonly sessionID: string;
  readonly background?: ReadonlyArray<unknown>;
}
export interface OpenCodePermissionEvaluation {
  readonly sessionID: string;
  readonly agent?: string;
  readonly action: string;
  readonly resources: ReadonlyArray<string>;
  readonly metadata?: Record<string, unknown>;
  readonly source?: { type?: string; messageID?: string; id?: string };
  effect: "allow" | "ask" | "deny";
  message?: string;
}
export interface OpenCodeShellCreateBefore {
  command: string;
  cwd: string;
  timeout?: number;
  shell?: string;
  env: Record<string, string | undefined>;
}
export interface OpenCodeBusEvent {
  id?: string;
  created?: number;
  type: string;
  location?: { directory?: string };
  data?: Record<string, unknown>;
}
type Hook<T> = (
  name: string,
  callback: (event: T) => Promise<void> | void,
) => Promise<OpenCodeRegistration>;
export interface OpenCodePluginContext {
  readonly app?: { name?: string; version?: string; channel?: string };
  readonly location: { directory: string; project?: { id?: string; directory?: string } };
  readonly options?: Record<string, unknown>;
  readonly session: {
    hook: Hook<OpenCodeSessionPrompt | OpenCodeSessionRequest | OpenCodeSessionIdle>;
    synthetic(input: { sessionID: string; text: string; description?: string }): Promise<unknown>;
    /** The session's messages since its last compaction, oldest first. */
    context?(input: { sessionID: string }): Promise<unknown>;
    get?(input: { sessionID: string }): Promise<unknown>;
  };
  readonly tool: {
    hook: Hook<OpenCodeToolBefore | OpenCodeToolAfter>;
    list?(): Promise<unknown>;
  };
  /** The models this location offers, each with `limit.context` in tokens. */
  readonly model?: { list?(): Promise<unknown> };
  readonly permission: { hook: Hook<OpenCodePermissionEvaluation> };
  readonly shell: { hook: Hook<OpenCodeShellCreateBefore> };
  readonly event: {
    subscribe(options?: { signal?: AbortSignal }): AsyncIterable<OpenCodeBusEvent>;
  };
}

// ── Configuration ────────────────────────────────────────────────────────────

export interface HarneryOpenCodeConfig {
  schema: string;
  /** `agent-hook` launcher: repo-relative path (run through `bash`) or the bare `agent-hook` on PATH. */
  agentHook: string;
  /** Project root that `agent-hook` resolves its coord root from (its cwd). */
  projectRoot: string;
  timeoutMs: number;
  /** Ask once for a missed closing step before a turn completes. Off by default. */
  statusBoxPilot?: boolean;
}

/**
 * Resolve the plugin's config from the sibling `harnery.json`. The plugin lives
 * at `<root>/.opencode/plugins/harnery/index.ts`, so the project root is three
 * directories up; `agentHook` is relative to that root, as `harn init` writes it.
 */
export function loadHarneryOpenCodeConfig(
  pluginDir: string,
  env: Record<string, string | undefined> = process.env,
): HarneryOpenCodeConfig {
  const projectRoot = resolve(pluginDir, "..", "..", "..");
  let agentHook = "agent-hook";
  let timeoutMs = DEFAULT_TIMEOUT_MS;
  const path = resolve(pluginDir, HARNERY_OPENCODE_CONFIG_FILE);
  if (existsSync(path)) {
    try {
      const parsed = JSON.parse(readFileSync(path, "utf8")) as {
        agentHook?: unknown;
        timeoutMs?: unknown;
      };
      if (typeof parsed.agentHook === "string" && parsed.agentHook.length > 0) {
        agentHook = parsed.agentHook;
      }
      if (typeof parsed.timeoutMs === "number" && parsed.timeoutMs > 0) {
        timeoutMs = parsed.timeoutMs;
      }
    } catch {
      /* unreadable config → PATH launcher, default timeout */
    }
  }
  return {
    schema: HARNERY_OPENCODE_CONFIG_SCHEMA,
    agentHook,
    projectRoot,
    timeoutMs,
    statusBoxPilot: env[STATUS_BOX_PILOT_ENV] === "1",
  };
}

/**
 * Hash of the plugin source in `pluginDir`, in the form init writes to the
 * ownership header, so a log line shows which build a server loaded.
 */
export function pluginSourceHash(pluginDir: string): string | undefined {
  try {
    const body = readFileSync(join(pluginDir, "index.ts"), "utf8")
      .replace(/^\/\/ harnery:generated opencode-plugin [^\n]*\n/, "")
      .trim();
    return createHash("sha256").update(body).digest("hex").slice(0, 8);
  } catch {
    return undefined;
  }
}

/**
 * argv for one bridge call, mirroring `hookCommand` in `src/core/hooks/adapter/wiring.ts`.
 * Windows cannot run the POSIX launcher script, so there a launcher path runs its
 * sibling `run.mjs` through Node, as init's native hook command does.
 */
export function agentHookArgv(
  config: HarneryOpenCodeConfig,
  subcommand: string,
  platform: NodeJS.Platform = process.platform,
): string[] {
  const tail = [subcommand, "--adapter", ADAPTER];
  if (config.agentHook === "agent-hook") return ["agent-hook", ...tail];
  const launcher = isAbsolute(config.agentHook)
    ? config.agentHook
    : resolve(config.projectRoot, config.agentHook);
  if (platform === "win32") {
    return ["node", join(dirname(launcher), "run.mjs"), "agent-hook", ...tail];
  }
  return ["bash", launcher, ...tail];
}

/**
 * Directories a tool shell needs so the project's bare launchers resolve: its
 * own `bin/`, plus whichever Bun install directory exists (a project launcher is
 * commonly a shim that execs `bun`). Only existing directories are returned, so
 * a PATH is never padded with dead entries.
 */
export function shellPathDirs(projectRoot: string, home = homedir()): string[] {
  const dirs = [join(projectRoot, "bin")];
  const bun = process.platform === "win32" ? "bun.exe" : "bun";
  for (const bin of [join(home, ".bun", "bin"), "/usr/local/bin", "/opt/homebrew/bin"]) {
    if (existsSync(join(bin, bun))) dirs.push(bin);
  }
  return dirs.filter((dir) => existsSync(dir));
}

/**
 * Prepend {@link shellPathDirs} to a tool shell's PATH, preserving order and
 * skipping entries already present. An OpenCode server can start from a
 * GUI-launched environment whose PATH lacks the project's own tools, which would
 * make an otherwise-valid `bin/<launcher>` call fail as "command not found".
 */
export function prependShellPath(
  env: Record<string, string | undefined>,
  projectRoot: string,
  home = homedir(),
): void {
  const current = env.PATH ?? process.env.PATH ?? "";
  const parts = current.split(delimiter).filter((part) => part.length > 0);
  const additions = shellPathDirs(projectRoot, home).filter((dir) => !parts.includes(dir));
  env.PATH = [...additions, ...parts].join(delimiter);
}

// ── Payload translation (pure; unit-tested) ──────────────────────────────────

export type HookPayload = Record<string, unknown>;

/**
 * OpenCode names tools in lowercase (`shell`, `read`, `edit`); Harnery's
 * parsers key command extraction on `Bash`/`Shell` and target hashing on the
 * capitalized Claude Code names, so capitalize and map `shell` → `Shell`.
 */
export function harneryToolName(tool: string | undefined): string {
  if (!tool) return "unknown";
  if (tool === "shell" || tool === "bash") return tool === "shell" ? "Shell" : "Bash";
  return tool.charAt(0).toUpperCase() + tool.slice(1);
}

function modelLabel(model: unknown): string | undefined {
  if (!model || typeof model !== "object") return undefined;
  const m = model as { providerID?: unknown; id?: unknown; variant?: unknown };
  if (typeof m.id !== "string") return undefined;
  const base = typeof m.providerID === "string" ? `${m.providerID}/${m.id}` : m.id;
  return typeof m.variant === "string" && m.variant ? `${base}#${m.variant}` : base;
}

function str(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

export function sessionStartPayload(
  data: Record<string, unknown>,
  cwd: string,
  source: "startup" | "resume" = "startup",
): HookPayload {
  return {
    hook_event_name: "SessionStart",
    session_id: data.sessionID,
    cwd: str(data.directory) ?? cwd,
    source,
    ...(str(data.parentID) ? { parent_session_id: data.parentID } : {}),
    ...(modelLabel(data.model) ? { model: modelLabel(data.model) } : {}),
  };
}

export function subagentStartPayload(data: Record<string, unknown>, cwd: string): HookPayload {
  return {
    hook_event_name: "SubagentStart",
    session_id: data.parentID,
    parent_session_id: data.parentID,
    subagent_id: data.sessionID,
    agent_type: str(data.agent) ?? "subagent",
    cwd: str(data.directory) ?? cwd,
  };
}

/** What marks a payload as a child session's own. `{}` for a top-level session. */
export function childFields(sessionID: string, parentID?: string | null): HookPayload {
  return parentID ? { agent_id: sessionID, parent_session_id: parentID } : {};
}

export function promptPayload(
  event: OpenCodeSessionPrompt,
  cwd: string,
  parentID?: string | null,
): HookPayload {
  return {
    hook_event_name: "UserPromptSubmit",
    session_id: event.sessionID,
    ...childFields(event.sessionID, parentID),
    cwd,
    ...(event.messageID ? { turn_id: event.messageID } : {}),
    ...(typeof event.prompt?.text === "string" ? { prompt: event.prompt.text } : {}),
  };
}

export function toolBeforePayload(
  event: OpenCodeToolBefore,
  cwd: string,
  parentID?: string | null,
): HookPayload {
  return {
    hook_event_name: "PreToolUse",
    session_id: event.sessionID,
    ...childFields(event.sessionID, parentID),
    cwd,
    tool_name: harneryToolName(event.tool),
    tool_input: event.input ?? null,
    tool_use_id: event.id,
  };
}

export function toolAfterPayload(
  event: OpenCodeToolAfter,
  cwd: string,
  parentID?: string | null,
): { subcommand: "post-tool-use" | "post-tool-use-failure"; payload: HookPayload } {
  const base = {
    session_id: event.sessionID,
    ...childFields(event.sessionID, parentID),
    cwd,
    tool_name: harneryToolName(event.tool),
    tool_input: event.input ?? null,
    tool_use_id: event.id,
  };
  if (event.status === "error") {
    return {
      subcommand: "post-tool-use-failure",
      payload: {
        hook_event_name: "PostToolUseFailure",
        ...base,
        tool_response: errorText(event.error),
        reason: errorText(event.error),
      },
    };
  }
  return {
    subcommand: "post-tool-use",
    payload: {
      hook_event_name: "PostToolUse",
      ...base,
      tool_response: toolResultText(event.result),
    },
  };
}

/** Flatten an OpenCode `Tool.Result` to the text agent-hook summarizes. */
export function toolResultText(result: unknown): unknown {
  if (!result || typeof result !== "object") return result;
  const r = result as { output?: unknown; content?: unknown };
  if (typeof r.output === "string") return r.output;
  if (typeof r.content === "string") return r.content;
  if (Array.isArray(r.content)) {
    const texts = r.content
      .map((part) =>
        part && typeof part === "object" ? (part as { text?: unknown }).text : undefined,
      )
      .filter((t): t is string => typeof t === "string");
    if (texts.length > 0) return texts.join("\n");
  }
  return result;
}

function errorText(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (
    error &&
    typeof error === "object" &&
    typeof (error as { message?: unknown }).message === "string"
  ) {
    return (error as { message: string }).message;
  }
  return typeof error === "string" ? error : JSON.stringify(error ?? null);
}

export function permissionPayload(
  event: OpenCodePermissionEvaluation,
  cwd: string,
  parentID?: string | null,
): HookPayload {
  return {
    hook_event_name: "PermissionRequest",
    session_id: event.sessionID,
    ...childFields(event.sessionID, parentID),
    cwd,
    tool_name: harneryToolName(event.action),
    tool_input: {
      resources: [...event.resources],
      ...(event.message ? { description: event.message } : {}),
      effect: event.effect,
    },
    ...(event.source?.id ? { tool_use_id: event.source.id } : {}),
  };
}

/** One compaction, named by the conversation message OpenCode keeps for it. */
export interface CompactionInfo {
  /** Absent only when the runtime gives no way to read it. */
  id?: string;
  trigger: "auto" | "manual";
  model?: string;
}

export function compactionPayload(
  name: "PreCompact" | "PostCompact",
  sessionID: string,
  info: CompactionInfo,
  cwd: string,
  parentID?: string | null,
): HookPayload {
  return {
    hook_event_name: name,
    session_id: sessionID,
    ...childFields(sessionID, parentID),
    cwd,
    trigger: info.trigger,
    ...(info.id ? { compaction_id: info.id } : {}),
    ...(info.model ? { model: info.model } : {}),
  };
}

export function turnEndPayload(
  type:
    | "session.execution.succeeded"
    | "session.execution.failed"
    | "session.execution.interrupted",
  data: Record<string, unknown>,
  cwd: string,
  parentID?: string | null,
  turn?: ClosedTurn,
  telemetry: HookPayload = {},
): { subcommand: "stop" | "stop-failure" | "sub-agent-stop"; payload: HookPayload } {
  const ok = type === "session.execution.succeeded";
  const status = ok ? "ok" : type === "session.execution.failed" ? "error" : "interrupted";
  const reason = ok ? undefined : (str(data.reason) ?? errorText(data.error));
  if (parentID) {
    return {
      subcommand: "sub-agent-stop",
      payload: {
        hook_event_name: "SubagentStop",
        // The parent's record closes the delegation, as for SubagentStart.
        session_id: parentID,
        parent_session_id: parentID,
        subagent_id: data.sessionID,
        cwd,
        exit_status: status,
        ...(reason ? { reason } : {}),
      },
    };
  }
  if (ok) {
    return {
      subcommand: "stop",
      payload: {
        hook_event_name: "Stop",
        session_id: data.sessionID,
        cwd,
        stop_hook_active: false,
        // The oldest prompt the turn answered is the one that opened it.
        ...(turn?.promptIDs.length ? { turn_id: turn.promptIDs.at(-1) } : {}),
        ...(turn?.reply !== undefined ? { last_assistant_message: turn.reply } : {}),
        ...(turn ? { assistant_opening_blocks: turn.openingBlocks } : {}),
        ...telemetry,
      },
    };
  }
  return {
    subcommand: "stop-failure",
    payload: {
      hook_event_name: "StopFailure",
      session_id: data.sessionID,
      cwd,
      ...(reason ? { reason } : {}),
    },
  };
}

// ── Token counts (pure; unit-tested) ─────────────────────────────────────────

/** One finished model step, as OpenCode counted it. */
export interface StepSample {
  messageID?: string;
  at: number;
  model?: ModelRef;
  tokens: StepTokens;
  cost?: number;
}
interface ModelRef {
  providerID?: unknown;
  id?: unknown;
  variant?: unknown;
}
interface StepTokens {
  input: number;
  output: number;
  reasoning: number;
  cacheRead: number;
  cacheWrite: number;
}

function count(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

/** Undefined when OpenCode reported no input and output counts, which is not zero. */
export function stepTokens(value: unknown): StepTokens | undefined {
  if (!value || typeof value !== "object") return undefined;
  const t = value as { input?: unknown; output?: unknown; reasoning?: unknown; cache?: unknown };
  const cache = (t.cache ?? {}) as { read?: unknown; write?: unknown };
  const input = count(t.input);
  const output = count(t.output);
  if (input === undefined || output === undefined) return undefined;
  return {
    input,
    output,
    reasoning: count(t.reasoning) ?? 0,
    cacheRead: count(cache.read) ?? 0,
    cacheWrite: count(cache.write) ?? 0,
  };
}

/** The context a step filled, by the formula OpenCode's own display uses. */
export function usedTokens(tokens: StepTokens): number {
  return tokens.input + tokens.output + tokens.reasoning + tokens.cacheRead + tokens.cacheWrite;
}

/** The newest step that counted anything. */
function lastMeasured(steps: readonly StepSample[]): StepSample | undefined {
  return steps.filter((step) => usedTokens(step.tokens) > 0).at(-1);
}

/** Sum a turn's steps. OpenCode counts reasoning apart from output; Harnery counts it in. */
export function turnUsage(steps: readonly StepSample[]): HookPayload {
  if (steps.length === 0) return {};
  const sum = (pick: (step: StepSample) => number): number =>
    steps.reduce((total, step) => total + pick(step), 0);
  const cost = sum((step) => step.cost ?? 0);
  return {
    usage: {
      input_tokens: sum((step) => step.tokens.input),
      output_tokens: sum((step) => step.tokens.output + step.tokens.reasoning),
      cache_read_tokens: sum((step) => step.tokens.cacheRead),
      cache_write_tokens: sum((step) => step.tokens.cacheWrite),
    },
    // OpenCode reports 0 for a model whose price it does not know.
    ...(cost > 0 ? { cost_usd: cost } : {}),
  };
}

function modelKey(model: ModelRef | undefined): string | undefined {
  return str(model?.providerID) && str(model?.id) ? `${model?.providerID}/${model?.id}` : undefined;
}

/** Context limits by `provider/model`, without models that state none. */
export function contextLimits(catalog: unknown): Map<string, number> {
  const limits = new Map<string, number>();
  for (const row of listOf(catalog) ?? []) {
    const model = row as (ModelRef & { limit?: { context?: unknown } }) | null;
    const key = modelKey(model ?? undefined);
    const limit = count(model?.limit?.context);
    if (key && limit) limits.set(key, limit);
  }
  return limits;
}

/** OpenCode wraps some lists as `{ location, data }`. */
function listOf(value: unknown): unknown[] | undefined {
  if (Array.isArray(value)) return value;
  const data = (value as { data?: unknown } | null | undefined)?.data;
  return Array.isArray(data) ? data : undefined;
}

/** What one finished turn said, read from the session's messages. */
export interface ClosedTurn {
  /** Text of the turn's newest assistant message that has any; "" when none has. */
  reply?: string;
  /** One-line code blocks that open an assistant text, where a session name is shown. */
  openingBlocks: string[];
  /** Prompts the turn answered, newest first. */
  promptIDs: string[];
  /** Token counts of the turn's model steps, oldest first. */
  steps: StepSample[];
}

interface SessionMessage {
  id?: unknown;
  type?: unknown;
  content?: unknown;
  time?: { created?: unknown };
  /** On an assistant message. */
  model?: unknown;
  tokens?: unknown;
  cost?: unknown;
  /** On a compaction message. */
  status?: unknown;
  reason?: unknown;
}

const OPENING_BLOCK = /^\s*(`{3,})[^\n`]*\n[^\n]*\n\1[ \t]*(?=\r?\n|$)/;
const OPENING_BLOCK_LIMIT = 20;

/**
 * Read the turn that `end` closed. OpenCode writes an `idle` message for each
 * turn end, with the event's own id, so a turn is the messages between two of
 * them even when a newer turn is already running. Without that message, `end`'s
 * time decides. Returns undefined when the turn is not in `messages`, which
 * says nothing about what the agent wrote.
 */
export function closedTurn(
  messages: unknown,
  end: { id?: string; created?: number } = {},
): ClosedTurn | undefined {
  const rows = listOf(messages) as Array<SessionMessage | null | undefined> | undefined;
  if (!rows) return undefined;
  const idleID = end.id?.replace(/^evt_/, "msg_");
  let last = idleID ? rows.findIndex((row) => row?.type === "idle" && row.id === idleID) : -1;
  if (last < 0) {
    last = rows.length;
    const isNewer = (row: SessionMessage | null | undefined): boolean => {
      const created = row?.time?.created;
      return end.created !== undefined && typeof created === "number" && created > end.created;
    };
    while (last > 0 && isNewer(rows[last - 1])) last -= 1;
    // Without an id to match, a trailing `idle` is this turn's own end.
    if (!idleID && last > 0 && rows[last - 1]?.type === "idle") last -= 1;
  }

  const turn: ClosedTurn = { openingBlocks: [], promptIDs: [], steps: [] };
  let assistants = 0;
  for (let i = last - 1; i >= 0; i -= 1) {
    const row = rows[i];
    if (row?.type === "idle") break;
    if (row?.type === "user") {
      if (typeof row.id === "string") turn.promptIDs.push(row.id);
      continue;
    }
    if (row?.type !== "assistant" || !Array.isArray(row.content)) continue;
    assistants += 1;
    const tokens = stepTokens(row.tokens);
    if (tokens) {
      const cost = count(row.cost);
      turn.steps.unshift({
        ...(str(row.id) ? { messageID: row.id as string } : {}),
        at: count(row.time?.created) ?? 0,
        ...(row.model ? { model: row.model as ModelRef } : {}),
        tokens,
        ...(cost !== undefined ? { cost } : {}),
      });
    }
    const texts = (row.content as Array<{ type?: unknown; text?: unknown } | null>)
      .filter((part) => part?.type === "text" && typeof part.text === "string")
      .map((part) => part?.text as string);
    for (const text of texts) {
      const block = OPENING_BLOCK.exec(text)?.[0];
      if (block && turn.openingBlocks.length < OPENING_BLOCK_LIMIT) turn.openingBlocks.push(block);
    }
    // A prompt sent while the turn ran ends the search: text written before it
    // does not answer it.
    if (!turn.reply && turn.promptIDs.length === 0) turn.reply = texts.join("\n\n");
  }
  return assistants > 0 ? turn : undefined;
}

/** The newest compaction in a conversation, and whether the model has answered since. */
export function latestCompaction(
  messages: unknown,
): (CompactionInfo & { status: string; answered: boolean }) | undefined {
  const rows = (listOf(messages) ?? []) as Array<SessionMessage | null | undefined>;
  const index = rows.map((row) => row?.type).lastIndexOf("compaction");
  const row = rows[index];
  if (!row) return undefined;
  return {
    ...(str(row.id) ? { id: row.id as string } : {}),
    trigger: row.reason === "manual" ? "manual" : "auto",
    ...(modelLabel(row.model) ? { model: modelLabel(row.model) } : {}),
    status: str(row.status) ?? "unknown",
    answered: rows.slice(index + 1).some((later) => later?.type === "assistant"),
  };
}

/**
 * Append Harnery's text to a completed tool result. OpenCode sends the model
 * `content`, and falls back to `output` only when `content` is empty, so the
 * notice always goes in `content` and `output` stays as the tool returned it.
 * Returns false for a result with neither, which the caller delivers another way.
 */
export function appendToToolResult(event: { result?: unknown }, text: string): boolean {
  const note = `[Harnery notice, not part of the tool output]\n${text}`;
  const result = event.result;
  if (typeof result === "string") {
    event.result = `${result}\n\n${note}`;
    return true;
  }
  if (!result || typeof result !== "object") return false;
  const { content, output } = result as { content?: unknown; output?: unknown };
  let own: unknown[];
  if (Array.isArray(content) && content.length > 0) own = content;
  else if (typeof content === "string" && content) own = [{ type: "text", text: content }];
  else if (output !== undefined) own = [{ type: "text", text: outputText(output) }];
  else if (content !== undefined) own = [];
  else return false;
  event.result = { ...result, content: [...own, { type: "text", text: note }] };
  return true;
}

/** The text OpenCode itself shows the model for an `output` without content. */
function outputText(output: unknown): string {
  if (typeof output === "string") return output;
  try {
    return JSON.stringify(output) ?? String(output);
  } catch {
    return String(output);
  }
}

export function sessionEndPayload(
  data: Record<string, unknown>,
  cwd: string,
  parentID?: string | null,
): HookPayload {
  return {
    hook_event_name: "SessionEnd",
    session_id: data.sessionID,
    ...childFields(str(data.sessionID) ?? "", parentID),
    cwd,
    clean_exit: true,
    reason: "deleted",
  };
}

// ── agent-hook stdout interpretation (pure; unit-tested) ─────────────────────

export interface HookOutcome {
  /** `additionalContext` text agent-hook asked to inject, if any. */
  context?: string;
  /** A PreToolUse deny reason, if agent-hook blocked the call. */
  deny?: string;
  /** What `context-recovered` must return once the briefing was inserted. */
  contextRecovery?: Record<string, unknown>;
  /** What `stop-check` found missing; absent when the turn may end. */
  missedStep?: string;
  /** agent-hook could not be run, failed or timed out, so nothing was recorded. */
  failed?: true;
}

/** Read the Claude-shaped `hookSpecificOutput` envelope agent-hook writes for this adapter. */
export function interpretHookStdout(stdout: string): HookOutcome {
  const outcome: HookOutcome = {};
  for (const line of stdout.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) continue;
    let json: { hookSpecificOutput?: Record<string, unknown> } & Record<string, unknown>;
    try {
      json = JSON.parse(trimmed) as typeof json;
    } catch {
      continue;
    }
    if (json.schema === "harnery-stop-check/v1") {
      const reason = str(json.reason) ?? str(json.rule);
      if (json.state === "evaluated" && json.allow === false && reason) outcome.missedStep = reason;
      continue;
    }
    const out = json.hookSpecificOutput;
    if (!out) continue;
    if (out.contextRecovery && typeof out.contextRecovery === "object") {
      outcome.contextRecovery = out.contextRecovery as Record<string, unknown>;
    }
    if (typeof out.additionalContext === "string" && out.additionalContext) {
      outcome.context = outcome.context
        ? `${outcome.context}\n\n${out.additionalContext}`
        : out.additionalContext;
    }
    if (out.permissionDecision === "deny") {
      outcome.deny =
        typeof out.permissionDecisionReason === "string" && out.permissionDecisionReason
          ? out.permissionDecisionReason
          : "Blocked by Harnery coordination guard.";
    }
  }
  return outcome;
}

// ── Bridge runtime ───────────────────────────────────────────────────────────

export interface BridgeResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  error?: string;
}
export type Bridge = (subcommand: string, payload: HookPayload) => Promise<BridgeResult>;

/** Spawn `agent-hook` with the payload on stdin. Never throws. */
export function createAgentHookBridge(config: HarneryOpenCodeConfig): Bridge {
  // A signal meant for OpenCode's process group must not end a hook that is
  // recording. On Windows `detached` would open a console window instead.
  const ownGroup = process.platform !== "win32";
  return (subcommand, payload) =>
    new Promise<BridgeResult>((resolvePromise) => {
      const [bin, ...args] = agentHookArgv(config, subcommand);
      let stdout = "";
      let stderr = "";
      let settled = false;
      let timedOut = false;
      // Declared first: a spawn that throws finishes before the timer is set.
      let timer: ReturnType<typeof setTimeout> | undefined;
      const finish = (result: BridgeResult): void => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        resolvePromise(result);
      };
      let child: ReturnType<typeof spawn>;
      try {
        child = spawn(bin!, args, {
          cwd: config.projectRoot,
          env: { ...process.env, HARNERY_AGENT_COORD_PLATFORM: ADAPTER },
          stdio: ["pipe", "pipe", "pipe"],
          detached: ownGroup,
        });
      } catch (error) {
        finish({ exitCode: null, stdout, stderr, timedOut, error: errorText(error) });
        return;
      }
      timer = setTimeout(() => {
        timedOut = true;
        try {
          // The launcher may have started the process that hangs.
          if (ownGroup && child.pid) process.kill(-child.pid, "SIGKILL");
          else child.kill("SIGKILL");
        } catch {
          /* already gone */
        }
      }, config.timeoutMs);
      child.stdout?.on("data", (chunk: Buffer) => {
        stdout += chunk.toString("utf8");
      });
      child.stderr?.on("data", (chunk: Buffer) => {
        stderr += chunk.toString("utf8");
      });
      child.on("error", (error) =>
        finish({ exitCode: null, stdout, stderr, timedOut, error: errorText(error) }),
      );
      child.on("close", (code) => finish({ exitCode: code, stdout, stderr, timedOut }));
      try {
        child.stdin?.on("error", () => undefined);
        child.stdin?.end(JSON.stringify(payload));
      } catch (error) {
        finish({ exitCode: null, stdout, stderr, timedOut, error: errorText(error) });
      }
    });
}

/** Context for one prompt, pushed into every model call until its turn ends. */
interface PromptContext {
  messageID?: string;
  text: string;
  at: number;
  /** OpenCode has put this prompt into the conversation. */
  delivered: boolean;
}

/** Context from a tool event that has not reached the model yet. */
interface ToolNote {
  text: string;
  /** Calls whose result can carry it. Empty: it goes into the next model call. */
  carriers: readonly string[];
  at: number;
  /** When it began to wait for the next model call. */
  waiting?: number;
}

/** An `execute` call in flight. Its inner calls share its `messageID`. */
interface OpenScript {
  id: string;
  messageID?: string;
  at: number;
  /** Its turn was interrupted, so nothing shows that the model will read its result. */
  detached?: true;
}

/** A prompt OpenCode has accepted and not yet finished answering. */
interface OpenPrompt {
  payload: HookPayload;
  at: number;
  /** The session was, or may have been, busy when it arrived. */
  waited: boolean;
}

/** One compaction this plugin instance knows about. */
interface Compaction extends CompactionInfo {
  status: "running" | "completed" | "failed";
  checkpoint?: Promise<unknown>;
  recovery?: Promise<void>;
  attempts: number;
}

/** The recovery briefing of a compaction, kept until the turn that read it ends. */
interface Briefing {
  text: string;
  receipt?: Record<string, unknown>;
  insertedAt?: number;
}

/** Bounds context kept for a session whose turn ends are never reported. */
const PROMPT_CONTEXT_LIMIT = 8;
const OPEN_PROMPT_LIMIT = 32;
/** Bounds notices waiting for a model call that may never come. */
const WAITING_NOTE_LIMIT = 20;
const WAITING_NOTE_BYTES = 16_384;
const WAITING_NOTE_MS = 30 * 60_000;
/** Bounds scripts whose end is never reported. */
const OPEN_SCRIPT_LIMIT = 32;
const OPEN_SCRIPT_MS = 6 * 60 * 60_000;
const COMPACTION_LIMIT = 4;
const RECOVERY_ATTEMPTS = 2;
const STEP_LIMIT = 500;
const MODEL_CATALOG_MS = 10 * 60_000;
const MODEL_CATALOG_RETRY_MS = 30_000;
const MODEL_LIST_TIMEOUT_MS = 2_000;
/** The pilot holds up the end of a turn, so it gets less time than a hook. */
const STOP_CHECK_TIMEOUT_MS = 5_000;
/**
 * How long cleanup waits for events already on the bus. OpenCode 2.3.2 kills a
 * standalone server about three seconds after asking it to stop.
 */
const DRAIN_LIMIT_MS = 2_500;
/** The bus counts as empty once nothing has been handled for this long. */
const DRAIN_QUIET_MS = 50;
const DRAIN_POLL_MS = 10;

export interface PluginDependencies {
  bridge?: Bridge;
  config?: HarneryOpenCodeConfig;
  log?: Log;
  /** Where pending turn ends are marked; null marks none (tests). */
  pendingDir?: string | null;
  /** Override the plugin directory (tests); defaults to this file's directory. */
  pluginDir?: string;
  /** Override the clock (tests). */
  now?: () => number;
}

function defaultPluginDir(): string {
  try {
    return dirname(fileURLToPath(import.meta.url));
  } catch {
    return process.cwd();
  }
}

function fileLogger(projectRoot: string): Log {
  const dir = resolve(projectRoot, ".harnery", "debug");
  const file = resolve(dir, "opencode-plugin.ndjson");
  return (event, detail) => {
    try {
      mkdirSync(dir, { recursive: true });
      appendFileSync(
        file,
        `${JSON.stringify({ ts: new Date().toISOString(), event, ...detail })}\n`,
      );
    } catch {
      /* logging is best-effort */
    }
  };
}

type Log = (event: string, detail?: Record<string, unknown>) => void;

/** What a pending marker holds. Never the reply, the prompt or a failure's reason. */
interface PendingTurnEnd {
  subcommand: string;
  session_id?: string;
  turn_id?: string;
  started_at: string;
  pid: number;
}
const PENDING_NAME = /^(\d+)-[0-9a-f-]{36}\.json$/;
/** Added to the hook timeout before a marker counts as left behind. */
const PENDING_GRACE_MS = 10_000;

/** Write the marker of a turn end about to be sent. Returns what removes it. */
function markPending(dir: string, marker: PendingTurnEnd, at: number, log: Log): () => void {
  const file = join(dir, `${at}-${randomUUID()}.json`);
  try {
    mkdirSync(dir, { recursive: true });
    writeFileSync(file, JSON.stringify(marker), { flag: "wx", mode: 0o600 });
  } catch (error) {
    log("pending_marker_failure", { error: errorText(error) });
  }
  return () => {
    try {
      unlinkSync(file);
    } catch {
      /* never written, or already reported; a later setup clears the rest */
    }
  };
}

/**
 * Log and remove the markers whose hook can no longer be running. Age decides,
 * not the process id: another OpenCode process may still be sending a recent
 * one, and that one is left for a later setup.
 */
function reportUnconfirmed(dir: string, timeoutMs: number, at: number, log: Log): void {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return; // no turn end was ever marked here
  }
  for (const name of names) {
    const started = Number(PENDING_NAME.exec(name)?.[1] ?? Number.NaN);
    // A start far in the future means the clock was set back since.
    if (!(Math.abs(at - started) > timeoutMs + PENDING_GRACE_MS)) continue;
    const file = join(dir, name);
    let marker: Partial<Record<keyof PendingTurnEnd, unknown>> = {};
    try {
      marker = (JSON.parse(readFileSync(file, "utf8")) ?? {}) as typeof marker;
    } catch {
      /* cut off while it was written; the name still says when */
    }
    try {
      // Whoever removes it reports it, so two setups at once log it once.
      unlinkSync(file);
    } catch {
      continue;
    }
    log("turn_end_unconfirmed", {
      subcommand: str(marker.subcommand),
      session_id: str(marker.session_id),
      turn_id: str(marker.turn_id),
      started_at: str(marker.started_at),
      started_ms: started,
      pid: count(marker.pid),
    });
  }
}

/** Undefined when `work` has not finished in time. Its own rejection passes through. */
async function within<T>(ms: number, work: Promise<T>): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<undefined>((done) => {
        timer = setTimeout(() => done(undefined), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Build the plugin definition. `deps` exist for tests: a fake bridge records
 * the payloads instead of spawning `agent-hook`.
 */
export function createHarneryOpenCodePlugin(deps: PluginDependencies = {}) {
  return {
    id: HARNERY_OPENCODE_PLUGIN_ID,
    async setup(ctx: OpenCodePluginContext): Promise<() => Promise<void>> {
      const pluginDir = deps.pluginDir ?? defaultPluginDir();
      const config = deps.config ?? loadHarneryOpenCodeConfig(pluginDir);
      const now = deps.now ?? Date.now;
      // agent-hook resolves its coord root from cwd, so the bridge runs from
      // the project root. Prefer OpenCode's own location for the payload cwd.
      const cwd = ctx.location?.directory || config.projectRoot;
      const log = deps.log ?? fileLogger(config.projectRoot);
      const bridge = deps.bridge ?? createAgentHookBridge(config);
      const pendingDir =
        deps.pendingDir === undefined
          ? join(config.projectRoot, ".harnery", "debug", "opencode-pending")
          : deps.pendingDir;
      /** Each known session's parent; null for a top-level one. */
      const parents = new Map<string, string | null>();
      /** Session starts sent by this plugin instance, so each session starts once. */
      const starts = new Map<string, Promise<HookOutcome>>();
      /** Missed starts being looked up, so two prompts at once start a session once. */
      const lookups = new Map<string, Promise<string | undefined>>();
      const promptContexts = new Map<string, PromptContext[]>();
      const openPrompts = new Map<string, Map<string, OpenPrompt>>();
      /** Sessions known to run nothing. Any other one may be busy. */
      const idle = new Set<string>();
      const toolNotes = new Map<string, ToolNote[]>();
      const openScripts = new Map<string, OpenScript[]>();
      const compactions = new Map<string, Map<string, Compaction>>();
      /** The compaction the bus last reported as started, whose end carries no id. */
      const startedCompactions = new Map<string, string>();
      const briefings = new Map<string, Briefing>();
      /** When each session was last compacted. Earlier token counts no longer hold. */
      const compactedAt = new Map<string, number>();
      /** Messages in each session's last model call; fewer means it was compacted. */
      const messageCounts = new Map<string, number>();
      const steps = new Map<string, StepSample[]>();
      /** Model of a step that has started, by assistant message. */
      const stepModels = new Map<string, { messageID?: string; model?: ModelRef }>();
      let catalog: { limits: Map<string, number>; at: number } | undefined;
      let catalogRead: Promise<void> | undefined;
      /** Status-box pilot: the prompt already asked about, and the answer it had. */
      const asked = new Map<string, { promptID: string; reply: string }>();
      /** True once OpenCode has reported a prompt's delivery on the bus. */
      let reportsDelivery = false;

      const run = async (subcommand: string, payload: HookPayload): Promise<HookOutcome> => {
        const result = await bridge(subcommand, payload);
        if (result.error || result.timedOut || result.exitCode !== 0) {
          log("bridge_failure", {
            subcommand,
            exit_code: result.exitCode,
            timed_out: result.timedOut,
            error: result.error,
            stderr: result.stderr.slice(0, 2000),
          });
          return { failed: true };
        }
        return interpretHookStdout(result.stdout);
      };

      const keep = <T>(
        map: Map<string, T[]>,
        sessionID: string,
        wanted: (item: T) => boolean,
      ): T[] => {
        const removed: T[] = [];
        const kept: T[] = [];
        for (const item of map.get(sessionID) ?? []) (wanted(item) ? kept : removed).push(item);
        if (kept.length > 0) map.set(sessionID, kept);
        else map.delete(sessionID);
        return removed;
      };
      const add = <T>(map: Map<string, T[]>, sessionID: string, item: T): void => {
        map.set(sessionID, [...(map.get(sessionID) ?? []), item]);
      };

      /**
       * A tool the model calls itself, as opposed to one only a script can call.
       * While `execute` is offered, OpenCode gives every tool exactly one of the
       * two routes. An unknown tool counts as a script's: its context then
       * still reaches the model, on the script's result.
       */
      const isDirectTool = async (tool: string): Promise<boolean> => {
        try {
          const tools = await ctx.tool.list?.();
          if (!Array.isArray(tools)) return false;
          const row = tools.find((item) => item?.id === tool) as
            | { options?: { codemode?: unknown } }
            | undefined;
          return row?.options?.codemode === false;
        } catch (error) {
          log("tool_list_failure", { tool, error: errorText(error) });
          return false;
        }
      };
      /** Move notes that no result will carry to the next model call. */
      const waitForModelCall = (note: ToolNote): ToolNote =>
        note.carriers.length > 0 || note.waiting !== undefined ? note : { ...note, waiting: now() };
      const boundWaitingNotes = (sessionID: string): void => {
        const drop = (reason: string, wanted: (note: ToolNote) => boolean): void => {
          const dropped = keep(toolNotes, sessionID, (note) => !wanted(note));
          if (dropped.length === 0) return;
          log("notices_dropped", { session_id: sessionID, reason, count: dropped.length });
        };
        const oldest = now() - WAITING_NOTE_MS;
        drop("expired", (note) => note.waiting !== undefined && note.waiting < oldest);
        // The newest notice always stays, whatever its size.
        let room = WAITING_NOTE_LIMIT;
        let bytes = WAITING_NOTE_BYTES;
        const excess = new Set<ToolNote>();
        const waiting = (toolNotes.get(sessionID) ?? []).filter((n) => n.waiting !== undefined);
        for (const [index, note] of waiting.reverse().entries()) {
          room -= 1;
          bytes -= Buffer.byteLength(note.text);
          if (index > 0 && (room < 0 || bytes < 0)) excess.add(note);
        }
        drop("queue_full", (note) => excess.has(note));
      };
      const mapNotes = (sessionID: string, change: (note: ToolNote) => ToolNote): void => {
        const notes = toolNotes.get(sessionID);
        if (!notes) return;
        toolNotes.set(
          sessionID,
          notes.map((note) => waitForModelCall(change(note))),
        );
        boundWaitingNotes(sessionID);
      };
      const noteToolContext = async (
        event: { tool: string; sessionID: string; messageID?: string; id: string },
        text: string | undefined,
        at: number,
      ): Promise<void> => {
        if (!text) return;
        const scripts = openScripts.get(event.sessionID) ?? [];
        const addNote = (note: ToolNote): void => {
          add(toolNotes, event.sessionID, waitForModelCall(note));
          boundWaitingNotes(event.sessionID);
        };
        const unplaced = `[Harnery coordination notice. It came with a \`${event.tool}\` call made during a script, not with the latest message.]\n${text}`;
        if (event.tool === CODE_MODE_TOOL) {
          const detached = scripts.some((script) => script.id === event.id && script.detached);
          addNote(
            detached ? { text: unplaced, carriers: [], at } : { text, carriers: [event.id], at },
          );
          return;
        }
        const callers = scripts.filter((script) => script.messageID === event.messageID);
        if (callers.length === 0 || (await isDirectTool(event.tool))) {
          addNote({ text, carriers: [event.id], at });
        } else if (callers.length === 1 && !callers[0]!.detached) {
          addNote({ text, carriers: [callers[0]!.id], at });
        } else {
          // Nothing in the hooks names the caller. Equal tools or inputs, or the
          // order the scripts finish in, would only be a guess.
          addNote({ text: unplaced, carriers: [], at });
        }
      };
      const takeToolNotes = (
        sessionID: string,
        wanted: (note: ToolNote) => boolean,
      ): string | undefined => {
        const taken = keep(toolNotes, sessionID, (note) => !wanted(note));
        return taken.length > 0 ? taken.map((note) => note.text).join("\n\n") : undefined;
      };
      /** A call that cannot carry its notes leaves them to the next model call. */
      const releaseCarrier = (sessionID: string, callID: string): void =>
        mapNotes(sessionID, (note) => ({
          ...note,
          carriers: note.carriers.filter((id) => id !== callID),
        }));
      const boundScripts = (sessionID: string): void => {
        const oldest = now() - OPEN_SCRIPT_MS;
        const scripts = openScripts.get(sessionID) ?? [];
        const recent = new Set(scripts.slice(-OPEN_SCRIPT_LIMIT));
        const dropped = keep(
          openScripts,
          sessionID,
          (script) => script.at >= oldest && recent.has(script),
        );
        if (dropped.length === 0) return;
        log("scripts_expired", { session_id: sessionID, count: dropped.length });
        for (const script of dropped) releaseCarrier(sessionID, script.id);
      };

      /**
       * Drop what belongs to the turn that ended at `ended`. The event can be
       * handled late, so tool state recorded after that time is a newer turn's,
       * and so is a prompt OpenCode has not delivered yet. A notice no result
       * carried is not dropped: Harnery counts it as shown, so the next model
       * call gets it.
       */
      const forgetTurn = (sessionID: string, ended: number, succeeded: boolean): void => {
        keep(promptContexts, sessionID, (prompt) => {
          if (prompt.delivered) return false;
          return (reportsDelivery && prompt.messageID !== undefined) || prompt.at > ended;
        });
        // A script can outlive its turn in the background. Its calls keep the
        // script's `messageID`, so they never match a later turn's.
        const scripts = (openScripts.get(sessionID) ?? [])
          .filter((script) => script.at > ended || script.messageID !== undefined)
          .map((script) =>
            script.at > ended || succeeded ? script : { ...script, detached: true as const },
          );
        if (scripts.length > 0) openScripts.set(sessionID, scripts);
        else openScripts.delete(sessionID);
        const running = new Set(scripts.filter((s) => !s.detached).map((script) => script.id));
        mapNotes(sessionID, (note) =>
          note.at > ended || note.carriers.some((id) => running.has(id))
            ? note
            : { ...note, carriers: [] },
        );
        const briefing = briefings.get(sessionID);
        if (briefing?.insertedAt !== undefined && briefing.insertedAt <= ended) {
          briefings.delete(sessionID);
        }
      };
      const forgetSession = (sessionID: string): void => {
        for (const map of [
          parents,
          starts,
          promptContexts,
          openPrompts,
          toolNotes,
          openScripts,
          compactions,
          startedCompactions,
          briefings,
          compactedAt,
          messageCounts,
          steps,
          stepModels,
          asked,
        ]) {
          map.delete(sessionID);
        }
        idle.delete(sessionID);
      };

      const readMessages = async (sessionID: string, purpose: string): Promise<unknown> => {
        if (!ctx.session.context) return undefined;
        try {
          return await ctx.session.context({ sessionID });
        } catch (error) {
          log(purpose, { session_id: sessionID, error: errorText(error) });
          return undefined;
        }
      };
      /** Best effort: without the conversation, `stop` still records the turn. */
      const readClosedTurn = async (
        event: OpenCodeBusEvent,
        sessionID: string,
      ): Promise<ClosedTurn | undefined> => {
        const messages = await readMessages(sessionID, "closing_reply_unavailable");
        if (messages === undefined) return undefined;
        const turn = closedTurn(messages, event);
        if (!turn) log("closing_reply_unavailable", { session_id: sessionID });
        return turn;
      };

      const lookUpSession = async (
        sessionID: string,
      ): Promise<Record<string, unknown> | undefined> => {
        if (!ctx.session.get) return undefined;
        try {
          const info = ((await ctx.session.get({ sessionID })) ?? {}) as Record<string, unknown>;
          parents.set(sessionID, str(info.parentID) ?? null);
          return info;
        } catch (error) {
          log("session_lookup_failure", { session_id: sessionID, error: errorText(error) });
          return undefined;
        }
      };
      /**
       * A session's parent, or null for a top-level session. A reload forgets
       * which sessions are children, so an unknown one is looked up; undefined
       * means that failed.
       */
      const parentOf = async (sessionID: string): Promise<string | null | undefined> => {
        if (!parents.has(sessionID)) await lookUpSession(sessionID);
        return parents.get(sessionID);
      };
      const hasEarlierPrompt = async (sessionID: string): Promise<boolean> => {
        try {
          const messages = listOf(await ctx.session.context?.({ sessionID }));
          return messages?.some((row) => (row as SessionMessage | null)?.type === "user") ?? false;
        } catch {
          return false;
        }
      };

      /** A start that did not reach agent-hook is forgotten, so the next prompt sends it again. */
      const startSession = (
        data: Record<string, unknown>,
        source?: "startup" | "resume",
      ): Promise<HookOutcome> => {
        const sessionID = str(data.sessionID) ?? "";
        const known = starts.get(sessionID);
        if (known) return known;
        const started = run("session-start", sessionStartPayload(data, cwd, source)).then(
          (outcome) => {
            if (outcome.failed && starts.get(sessionID) === started) starts.delete(sessionID);
            return outcome;
          },
        );
        starts.set(sessionID, started);
        return started;
      };
      /**
       * OpenCode loads this plugin with the first session of a directory and
       * may reload it later, so `session.created` can precede the subscription.
       * Harnery records nothing for a session it never saw start, and answers a
       * second start of a running session without opening another one.
       */
      const startMissedSession = async (sessionID: string): Promise<string | undefined> => {
        if (starts.has(sessionID)) {
          await starts.get(sessionID);
          return undefined;
        }
        if (parents.get(sessionID)) return undefined;
        const pending = lookups.get(sessionID);
        if (pending) {
          await pending;
          return undefined;
        }
        const lookup = (async () => {
          const info = await lookUpSession(sessionID);
          if (!info || parents.get(sessionID)) return undefined;
          const location = info.location as { directory?: unknown } | undefined;
          const source = (await hasEarlierPrompt(sessionID)) ? "resume" : "startup";
          const outcome = await startSession(
            { sessionID, directory: location?.directory, model: info.model },
            source,
          );
          return outcome.context;
        })();
        lookups.set(sessionID, lookup);
        try {
          return await lookup;
        } finally {
          lookups.delete(sessionID);
        }
      };

      // ── Token counts ───────────────────────────────────────────────────────

      const readCatalog = async (): Promise<void> => {
        if (!ctx.model?.list) return;
        try {
          const list = await within(MODEL_LIST_TIMEOUT_MS, ctx.model.list());
          if (list === undefined) log("model_list_failure", { error: "timed out" });
          else catalog = { limits: contextLimits(list), at: now() };
        } catch (error) {
          log("model_list_failure", { error: errorText(error) });
        }
      };
      /** Undefined when OpenCode states no limit for this exact model. Never a guess. */
      const contextLimit = async (model: ModelRef | undefined): Promise<number | undefined> => {
        const key = modelKey(model);
        if (!key) return undefined;
        const age = catalog ? now() - catalog.at : Number.POSITIVE_INFINITY;
        const wanted = catalog?.limits.has(key) ? MODEL_CATALOG_MS : MODEL_CATALOG_RETRY_MS;
        if (age > wanted) {
          catalogRead ??= readCatalog().finally(() => {
            catalogRead = undefined;
          });
          await catalogRead;
        }
        return catalog?.limits.get(key);
      };
      const contextWindow = async (step: StepSample | undefined): Promise<HookPayload> => {
        if (!step) return {};
        const limit = await contextLimit(step.model);
        return {
          context_window: {
            used_tokens: usedTokens(step.tokens),
            ...(limit ? { context_window_size: limit } : {}),
          },
        };
      };
      const latestStep = (sessionID: string): StepSample | undefined => {
        const since = compactedAt.get(sessionID) ?? Number.NEGATIVE_INFINITY;
        return lastMeasured((steps.get(sessionID) ?? []).filter((step) => step.at > since));
      };
      /**
       * The steps of the turn that ended at `ended`. The conversation is the
       * better record, but holds only what followed the last compaction; the
       * bus supplies the rest.
       */
      const turnSteps = (
        sessionID: string,
        ended: number,
        turn: ClosedTurn | undefined,
      ): StepSample[] => {
        const read = turn?.steps ?? [];
        const ids = new Set(read.map((step) => step.messageID));
        const seen = (steps.get(sessionID) ?? []).filter(
          (step) => step.at <= ended && !ids.has(step.messageID),
        );
        return [...seen, ...read];
      };
      const recordStep = (sessionID: string, data: Record<string, unknown>, at: number): void => {
        const tokens = stepTokens(data.tokens);
        if (!tokens) return;
        const messageID = str(data.assistantMessageID);
        const started = stepModels.get(sessionID);
        const cost = count(data.cost);
        // A repeated or retried step replaces its earlier count.
        if (messageID) keep(steps, sessionID, (step) => step.messageID !== messageID);
        add(steps, sessionID, {
          ...(messageID ? { messageID } : {}),
          at,
          ...(started?.model && started.messageID === messageID ? { model: started.model } : {}),
          tokens,
          ...(cost !== undefined ? { cost } : {}),
        });
        steps.set(sessionID, (steps.get(sessionID) ?? []).slice(-STEP_LIMIT));
      };

      // ── Compaction ─────────────────────────────────────────────────────────

      const compactionsOf = (sessionID: string): Map<string, Compaction> => {
        const known = compactions.get(sessionID) ?? new Map<string, Compaction>();
        compactions.set(sessionID, known);
        return known;
      };
      const trackCompaction = (sessionID: string, id: string, info: CompactionInfo): Compaction => {
        const known = compactionsOf(sessionID);
        const existing = known.get(id);
        if (existing) {
          existing.model ??= info.model;
          return existing;
        }
        const entry: Compaction = { ...info, id, status: "running", attempts: 0 };
        known.set(id, entry);
        for (const old of [...known.keys()].slice(0, -COMPACTION_LIMIT)) known.delete(old);
        return entry;
      };
      const sendCheckpoint = async (sessionID: string, info: CompactionInfo): Promise<void> => {
        const parentID = await parentOf(sessionID);
        await run("pre-compact", {
          ...compactionPayload("PreCompact", sessionID, info, cwd, parentID),
          ...(await contextWindow(latestStep(sessionID))),
        });
      };
      /** Save the checkpoint of a compaction that is really under way, once. */
      const beginCompaction = async (
        sessionID: string,
        id: string,
        info: CompactionInfo,
      ): Promise<void> => {
        const entry = trackCompaction(sessionID, id, info);
        entry.checkpoint ??= sendCheckpoint(sessionID, entry);
        await entry.checkpoint;
      };
      /** Report a compaction that succeeded, once, and keep the briefing it returns. */
      const finishCompaction = async (
        sessionID: string,
        id: string,
        info: CompactionInfo,
      ): Promise<void> => {
        const entry = trackCompaction(sessionID, id, info);
        if (entry.status === "failed" || (await parentOf(sessionID))) return;
        entry.status = "completed";
        if (!entry.recovery && entry.attempts >= RECOVERY_ATTEMPTS) return;
        entry.recovery ??= (async () => {
          entry.attempts += 1;
          await entry.checkpoint;
          compactedAt.set(sessionID, now());
          const outcome = await run(
            "post-compact",
            compactionPayload("PostCompact", sessionID, entry, cwd),
          );
          if (outcome.failed) {
            entry.recovery = undefined;
            return;
          }
          if (!outcome.context) return;
          briefings.set(sessionID, {
            text: outcome.context,
            ...(outcome.contextRecovery ? { receipt: outcome.contextRecovery } : {}),
          });
        })();
        await entry.recovery;
      };
      /**
       * The bus can lag behind the model call that follows a compaction, and a
       * reloaded plugin never heard of it. The conversation itself says whether
       * one has finished. It is read only when something suggests that.
       */
      const settleCompaction = async (event: OpenCodeSessionRequest): Promise<void> => {
        const { sessionID } = event;
        const size = Array.isArray(event.messages) ? event.messages.length : 0;
        const before = messageCounts.get(sessionID);
        messageCounts.set(sessionID, size);
        const known = [...(compactions.get(sessionID)?.values() ?? [])];
        const open = known.some(
          (entry) =>
            entry.status === "running" ||
            (entry.status === "completed" && !entry.recovery && entry.attempts < RECOVERY_ATTEMPTS),
        );
        await Promise.all(known.map((entry) => entry.recovery));
        if (before !== undefined && size >= before && !open) return;
        const found = latestCompaction(await readMessages(sessionID, "compaction_lookup_failure"));
        if (!found?.id) return;
        const entry = compactions.get(sessionID)?.get(found.id);
        if (entry && found.status === "failed") entry.status = "failed";
        if (found.status !== "completed") return;
        const tracked = entry !== undefined;
        // One that has been answered was settled before this instance loaded.
        if (!tracked && found.answered) return;
        // This instance saw the session before it was compacted, so nobody else
        // saved its checkpoint. After a reload the earlier instance did.
        if (!tracked && before !== undefined) await beginCompaction(sessionID, found.id, found);
        await finishCompaction(sessionID, found.id, found);
      };
      const insertBriefing = (event: OpenCodeSessionRequest): void => {
        const briefing = briefings.get(event.sessionID);
        if (!briefing) return;
        event.system.push({ type: "text", text: briefing.text });
        if (briefing.insertedAt !== undefined) return;
        briefing.insertedAt = now();
        if (!briefing.receipt) return;
        // Recovery is complete only once the briefing is in a model call. The
        // call itself does not wait for the record.
        void run("context-recovered", {
          session_id: event.sessionID,
          cwd,
          context_recovery: briefing.receipt,
        }).catch((error) => log("handler_failure", { hook: "context", error: errorText(error) }));
      };

      const inject = async (sessionID: string, text: string): Promise<void> => {
        if (!text) return;
        try {
          await ctx.session.synthetic({ sessionID, text, description: CONTEXT_DESCRIPTION });
        } catch (error) {
          log("synthetic_failure", { session_id: sessionID, error: errorText(error) });
        }
      };

      const registrations: OpenCodeRegistration[] = [];
      const register = async <T>(
        hook: Hook<T>,
        name: string,
        cb: (event: T) => Promise<void> | void,
      ) => {
        registrations.push(
          await hook(name, async (event) => {
            try {
              await cb(event);
            } catch (error) {
              if (error instanceof HarneryDeny) throw error;
              log("handler_failure", { hook: name, error: errorText(error) });
            }
          }),
        );
      };

      await register<OpenCodeSessionPrompt>(
        ctx.session.hook as Hook<OpenCodeSessionPrompt>,
        "prompt",
        async (event) => {
          const { sessionID, messageID } = event;
          const open = openPrompts.get(sessionID) ?? new Map<string, OpenPrompt>();
          const waited = !idle.delete(sessionID) || open.size > 0;
          const entry: OpenPrompt = { payload: {}, at: now(), waited };
          if (messageID) {
            openPrompts.set(sessionID, open.set(messageID, entry));
            for (const old of [...open.keys()].slice(0, -OPEN_PROMPT_LIMIT)) open.delete(old);
          }
          const startContext = await startMissedSession(sessionID);
          entry.payload = promptPayload(event, cwd, await parentOf(sessionID));
          const outcome = await run("user-prompt-submit", entry.payload);
          const text = [startContext, outcome.context].filter(Boolean).join("\n\n");
          if (!text) return;
          // Harnery also recovers at a prompt. Its text is then already here.
          const briefing = briefings.get(sessionID);
          if (briefing && briefing.insertedAt === undefined) {
            const heading = briefing.text.split("\n", 1)[0] ?? "";
            if (heading && text.includes(heading)) briefings.delete(sessionID);
          }
          add(promptContexts, sessionID, {
            ...(messageID ? { messageID } : {}),
            text,
            at: now(),
            delivered: false,
          });
          const prompts = promptContexts.get(sessionID) ?? [];
          promptContexts.set(sessionID, prompts.slice(-PROMPT_CONTEXT_LIMIT));
        },
      );
      await register<OpenCodeSessionRequest>(
        ctx.session.hook as Hook<OpenCodeSessionRequest>,
        "context",
        async (event) => {
          if (!Array.isArray(event.system)) return;
          if (!(await parentOf(event.sessionID))) {
            await settleCompaction(event);
            insertBriefing(event);
          }
          // A prompt can join the running turn or wait behind it, and the bus may
          // not have said which yet, so every open prompt's context is given.
          const texts = new Set((promptContexts.get(event.sessionID) ?? []).map((p) => p.text));
          for (const text of texts) event.system.push({ type: "text", text });
          boundScripts(event.sessionID);
          boundWaitingNotes(event.sessionID);
          const late = takeToolNotes(event.sessionID, (note) => note.carriers.length === 0);
          if (late) event.system.push({ type: "text", text: late });
        },
      );
      await register<OpenCodeSessionRequest>(
        ctx.session.hook as Hook<OpenCodeSessionRequest>,
        "compaction",
        async (event) => {
          const { sessionID } = event;
          const model = modelLabel(event.model);
          const messages = await readMessages(sessionID, "compaction_lookup_failure");
          if (messages === undefined) {
            await sendCheckpoint(sessionID, { trigger: "auto", ...(model ? { model } : {}) });
            return;
          }
          const found = latestCompaction(messages);
          // Otherwise this is a summary written ahead of time.
          if (found?.status !== "running" || !found.id) return;
          await beginCompaction(sessionID, found.id, { ...found, ...(model ? { model } : {}) });
        },
      );
      await register<OpenCodeToolBefore>(
        ctx.tool.hook as Hook<OpenCodeToolBefore>,
        "execute.before",
        async (event) => {
          const at = now();
          const parentID = await parentOf(event.sessionID);
          const outcome = await run("pre-tool-use", toolBeforePayload(event, cwd, parentID));
          if (outcome.deny) throw new HarneryDeny(outcome.deny);
          await noteToolContext(event, outcome.context, at);
          if (event.tool === CODE_MODE_TOOL) {
            add(openScripts, event.sessionID, {
              id: event.id,
              ...(event.messageID ? { messageID: event.messageID } : {}),
              at,
            });
            boundScripts(event.sessionID);
          }
        },
      );
      await register<OpenCodeToolAfter>(
        ctx.tool.hook as Hook<OpenCodeToolAfter>,
        "execute.after",
        async (event) => {
          const at = now();
          const parentID = await parentOf(event.sessionID);
          const { subcommand, payload } = toolAfterPayload(event, cwd, parentID);
          const outcome = await run(subcommand, {
            ...payload,
            ...(await contextWindow(latestStep(event.sessionID))),
          });
          await noteToolContext(event, outcome.context, at);
          keep(openScripts, event.sessionID, (script) => script.id !== event.id);
          if (event.status === "completed") {
            const text = takeToolNotes(event.sessionID, (note) => note.carriers.includes(event.id));
            if (text && !appendToToolResult(event, text)) {
              add(toolNotes, event.sessionID, waitForModelCall({ text, carriers: [], at }));
              boundWaitingNotes(event.sessionID);
            }
            return;
          }
          releaseCarrier(event.sessionID, event.id);
        },
      );
      await register<OpenCodePermissionEvaluation>(
        ctx.permission.hook,
        "evaluate",
        async (event) => {
          const parentID = await parentOf(event.sessionID);
          await run("permission-request", permissionPayload(event, cwd, parentID));
        },
      );
      await register<OpenCodeShellCreateBefore>(ctx.shell.hook, "create.before", (event) => {
        if (!event.env) return;
        prependShellPath(event.env, config.projectRoot);
        for (const name of INHERITED_SESSION_ENV) delete event.env[name];
        event.env.HARNERY_AGENT_COORD_PLATFORM = ADAPTER;
      });
      if (config.statusBoxPilot) {
        // An older runtime may refuse the hook name, which must not stop setup.
        try {
          await register<OpenCodeSessionIdle>(
            ctx.session.hook as Hook<OpenCodeSessionIdle>,
            "experimental.idle",
            (event) => askForMissedStep(event),
          );
        } catch (error) {
          log("status_box_pilot_unavailable", { error: errorText(error) });
        }
      }

      /**
       * Status-box pilot. Before a turn completes, ask agent-hook whether a
       * closing step is missing and, once per prompt, ask the model for it in
       * the same execution. Anything unclear lets the turn end.
       */
      async function askForMissedStep(event: OpenCodeSessionIdle): Promise<void> {
        const { sessionID } = event;
        if (process.env.HARNERY_WORKFLOW_CHILD === "1") return;
        if (!Array.isArray(event.background) || event.background.length > 0) return;
        if ((await parentOf(sessionID)) !== null) return;
        const turn = closedTurn(await readMessages(sessionID, "closing_reply_unavailable"));
        const promptID = turn?.promptIDs[0];
        if (!turn?.reply || !promptID || asked.get(sessionID)?.promptID === promptID) return;
        const check = await within(
          STOP_CHECK_TIMEOUT_MS,
          run("stop-check", await stopPayload(sessionID, now(), turn)),
        );
        if (!check?.missedStep) return;
        asked.set(sessionID, { promptID, reply: turn.reply });
        await inject(
          sessionID,
          `[Harnery] Your answer stands and the person has it. Do not repeat or change it. Finish only the closing steps below, then print only the status box.\n${check.missedStep}`,
        );
      }
      /** The prompt that opened the turn that ended at `ended`. */
      const openerOf = (sessionID: string, ended: number): string | undefined =>
        [...(openPrompts.get(sessionID) ?? [])].find(
          ([, prompt]) => prompt.at <= ended && !prompt.waited,
        )?.[0];
      const stopPayload = async (
        sessionID: string,
        ended: number,
        turn: ClosedTurn | undefined,
      ): Promise<HookPayload> => {
        const spent = turnSteps(sessionID, ended, turn);
        const last = lastMeasured(spent);
        const model = modelLabel(last?.model);
        // A compaction takes the turn's own prompt out of the conversation.
        const opener = openerOf(sessionID, ended);
        return turnEndPayload("session.execution.succeeded", { sessionID }, cwd, null, turn, {
          ...(opener ? { turn_id: opener } : {}),
          ...(await contextWindow(last)),
          ...turnUsage(spent),
          ...(model ? { model } : {}),
        }).payload;
      };

      const controller = new AbortController();
      let handling = false;
      /** When cleanup began. Later events belong to the next plugin instance. */
      let closingAt: number | undefined;
      const drainBus = async (): Promise<void> => {
        closingAt = now();
        const began = performance.now();
        let quietSince = began;
        while (performance.now() - quietSince < DRAIN_QUIET_MS) {
          await new Promise((done) => setTimeout(done, DRAIN_POLL_MS));
          if (!handling) continue;
          quietSince = performance.now();
          if (quietSince - began < DRAIN_LIMIT_MS) continue;
          log("drain_timeout", { waited_ms: Math.round(quietSince - began) });
          return;
        }
      };
      const handleBus = async (event: OpenCodeBusEvent): Promise<void> => {
        if (event.type === "model.updated") {
          catalog = undefined;
          return;
        }
        if (
          event.location?.directory &&
          ctx.location?.directory &&
          event.location.directory !== ctx.location.directory
        ) {
          return;
        }
        const data = event.data ?? {};
        const sessionID = str(data.sessionID);
        if (!sessionID) return;
        switch (event.type) {
          case "session.created": {
            const parentID = str(data.parentID);
            parents.set(sessionID, parentID ?? null);
            if (parentID) {
              const outcome = await run("sub-agent-start", subagentStartPayload(data, cwd));
              if (outcome.context) await inject(sessionID, outcome.context);
              return;
            }
            if (!openPrompts.get(sessionID)?.size) idle.add(sessionID);
            const outcome = await startSession(data);
            if (outcome.context) await inject(sessionID, outcome.context);
            return;
          }
          case "session.inbox.delivered": {
            reportsDelivery = true;
            for (const prompt of promptContexts.get(sessionID) ?? []) {
              if (prompt.messageID === data.inboxID) prompt.delivered = true;
            }
            // A prompt that waited behind a turn opens its own only now.
            const prompt = openPrompts.get(sessionID)?.get(String(data.inboxID));
            if (prompt?.waited && prompt.payload.session_id) {
              prompt.waited = false;
              await run("prompt-delivered", prompt.payload);
            }
            return;
          }
          case "session.inbox.cancelled": {
            keep(promptContexts, sessionID, (prompt) => prompt.messageID !== data.inboxID);
            openPrompts.get(sessionID)?.delete(String(data.inboxID));
            return;
          }
          case "session.step.started": {
            stepModels.set(sessionID, {
              messageID: str(data.assistantMessageID),
              ...(data.model ? { model: data.model as ModelRef } : {}),
            });
            return;
          }
          case "session.step.ended": {
            recordStep(sessionID, data, event.created ?? now());
            return;
          }
          case "session.compaction.started": {
            const id = str(data.inputID) ?? event.id?.replace(/^evt_/, "msg_");
            if (!id) return;
            startedCompactions.set(sessionID, id);
            await beginCompaction(sessionID, id, {
              trigger: data.reason === "manual" ? "manual" : "auto",
            });
            return;
          }
          case "session.compaction.ended": {
            // OpenCode keeps one message per compaction, named by its start.
            const id =
              startedCompactions.get(sessionID) ??
              latestCompaction(await readMessages(sessionID, "compaction_lookup_failure"))?.id ??
              event.id?.replace(/^evt_/, "msg_");
            startedCompactions.delete(sessionID);
            if (!id) return;
            const model = modelLabel(data.model);
            await finishCompaction(sessionID, id, {
              trigger: data.reason === "manual" ? "manual" : "auto",
              ...(model ? { model } : {}),
            });
            return;
          }
          case "session.compaction.failed": {
            const id = str(data.inputID) ?? startedCompactions.get(sessionID);
            startedCompactions.delete(sessionID);
            const entry = id ? compactions.get(sessionID)?.get(id) : undefined;
            if (entry?.status === "running") entry.status = "failed";
            return;
          }
          case "session.execution.succeeded":
          case "session.execution.failed":
          case "session.execution.interrupted": {
            const succeeded = event.type === "session.execution.succeeded";
            const ended = event.created ?? now();
            forgetTurn(sessionID, ended, succeeded);
            const parentID = await parentOf(sessionID);
            const turn =
              succeeded && !parentID ? await readClosedTurn(event, sessionID) : undefined;
            // The conversation also shows a delivery the bus reported before
            // this plugin subscribed.
            keep(
              promptContexts,
              sessionID,
              (prompt) => !prompt.messageID || !turn?.promptIDs.includes(prompt.messageID),
            );
            // The pilot's follow-up holds only the box. The answer came before it.
            const earlier = asked.get(sessionID);
            if (earlier && turn?.promptIDs.includes(earlier.promptID)) {
              asked.delete(sessionID);
              if (turn.reply !== undefined && !turn.reply.includes(earlier.reply)) {
                turn.reply = [earlier.reply, turn.reply].filter(Boolean).join("\n\n");
              }
            }
            const end =
              succeeded && !parentID
                ? { subcommand: "stop", payload: await stopPayload(sessionID, ended, turn) }
                : turnEndPayload(event.type, data, cwd, parentID);
            const turnID = str(end.payload.turn_id) ?? openerOf(sessionID, ended);
            keep(steps, sessionID, (step) => step.at > ended);
            const open = openPrompts.get(sessionID);
            for (const [id, prompt] of open ?? []) {
              const queued = reportsDelivery && prompt.waited;
              if (turn?.promptIDs.includes(id) || (prompt.at <= ended && !queued)) open?.delete(id);
            }
            if (!open?.size) idle.add(sessionID);
            const at = now();
            const settle =
              parentID || !pendingDir
                ? undefined
                : markPending(
                    pendingDir,
                    {
                      subcommand: end.subcommand,
                      session_id: sessionID,
                      ...(turnID ? { turn_id: turnID } : {}),
                      started_at: new Date(at).toISOString(),
                      pid: process.pid,
                    },
                    at,
                    log,
                  );
            try {
              await run(end.subcommand, end.payload);
            } finally {
              settle?.();
            }
            return;
          }
          case "session.deleted": {
            const payload = sessionEndPayload(data, cwd, parents.get(sessionID));
            forgetSession(sessionID);
            await run("session-end", payload);
            return;
          }
          default:
            return;
        }
      };
      void (async () => {
        try {
          for await (const event of ctx.event.subscribe({ signal: controller.signal })) {
            if (closingAt !== undefined && (event.created ?? 0) > closingAt) continue;
            handling = true;
            try {
              await handleBus(event);
            } catch (error) {
              log("bus_handler_failure", { type: event.type, error: errorText(error) });
            } finally {
              handling = false;
            }
          }
        } catch (error) {
          if (!controller.signal.aborted)
            log("bus_subscription_ended", { error: errorText(error) });
        }
      })();

      log("plugin_ready", {
        project_root: config.projectRoot,
        agent_hook: config.agentHook,
        cwd,
        plugin_hash: pluginSourceHash(pluginDir),
        opencode_version: ctx.app?.version,
        pid: process.pid,
        status_box_pilot: config.statusBoxPilot === true,
      });

      if (pendingDir) reportUnconfirmed(pendingDir, config.timeoutMs, now(), log);

      return async () => {
        await drainBus();
        controller.abort();
        for (const registration of registrations.splice(0)) {
          try {
            await registration.dispose();
          } catch {
            /* disposing on shutdown */
          }
        }
      };
    },
  };
}

/** Thrown from `execute.before` to reject a tool call; OpenCode surfaces the message to the model. */
export class HarneryDeny extends Error {
  constructor(reason: string) {
    super(reason);
    this.name = "HarneryDeny";
  }
}

export default createHarneryOpenCodePlugin();
