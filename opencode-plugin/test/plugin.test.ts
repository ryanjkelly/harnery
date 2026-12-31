import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { removeDir } from "../../tests/helpers/remove-dir.ts";
import {
  agentHookArgv,
  appendToToolResult,
  type Bridge,
  type BridgeResult,
  createHarneryOpenCodePlugin,
  HarneryDeny,
  type HookPayload,
  harneryToolName,
  interpretHookStdout,
  lastAssistantText,
  loadHarneryOpenCodeConfig,
  OPENCODE_SESSION_ENV,
  type OpenCodeBusEvent,
  type OpenCodePluginContext,
  prependShellPath,
  shellPathDirs,
  toolResultText,
} from "../src/index.ts";

const CWD = "/repo";

describe("pure translation helpers", () => {
  test("maps OpenCode tool names onto Harnery's capitalized names", () => {
    expect(harneryToolName("shell")).toBe("Shell");
    expect(harneryToolName("bash")).toBe("Bash");
    expect(harneryToolName("read")).toBe("Read");
    expect(harneryToolName("webfetch")).toBe("Webfetch");
    expect(harneryToolName(undefined)).toBe("unknown");
  });

  test("flattens a Tool.Result to its text", () => {
    expect(toolResultText({ output: "ok" })).toBe("ok");
    expect(toolResultText({ content: "text" })).toBe("text");
    expect(
      toolResultText({
        content: [
          { type: "text", text: "a" },
          { type: "text", text: "b" },
        ],
      }),
    ).toBe("a\nb");
    expect(toolResultText("raw")).toBe("raw");
  });

  test("reads context and deny from the Claude-shaped hook envelope", () => {
    const stdout = [
      "not json",
      JSON.stringify({
        hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: "peers" },
      }),
      JSON.stringify({
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          permissionDecision: "deny",
          permissionDecisionReason: "claimed by agent-Kirk",
        },
      }),
    ].join("\n");
    expect(interpretHookStdout(stdout)).toEqual({
      context: "peers",
      deny: "claimed by agent-Kirk",
    });
    expect(interpretHookStdout("")).toEqual({});
  });

  test("builds the launcher argv like init's hook command", () => {
    const base = { schema: "s", projectRoot: "/repo", timeoutMs: 1 };
    expect(agentHookArgv({ ...base, agentHook: "agent-hook" }, "stop")).toEqual([
      "agent-hook",
      "stop",
      "--adapter",
      "opencode",
    ]);
    const launcher = resolve("/repo", "harnery/bin/agent-hook");
    expect(
      agentHookArgv({ ...base, agentHook: "harnery/bin/agent-hook" }, "stop", "linux"),
    ).toEqual(["bash", launcher, "stop", "--adapter", "opencode"]);
    expect(
      agentHookArgv({ ...base, agentHook: "harnery/bin/agent-hook" }, "stop", "win32"),
    ).toEqual([
      "node",
      join(dirname(launcher), "run.mjs"),
      "agent-hook",
      "stop",
      "--adapter",
      "opencode",
    ]);
  });

  test("reads the closing reply from the newest assistant message", () => {
    const assistant = (created: number, ...content: unknown[]) => ({
      type: "assistant",
      time: { created },
      content,
    });
    const text = (value: string) => ({ type: "text", text: value });
    const user = { type: "user", time: { created: 1 }, text: "hi" };
    const turn = [
      user,
      assistant(2, text("Working on it."), { type: "tool", name: "shell" }),
      assistant(3, { type: "reasoning", text: "hidden" }, text("Answer."), text("box")),
    ];
    expect(lastAssistantText(turn)).toBe("Answer.\n\nbox");
    // A newer turn that has already started does not replace this one's reply.
    expect(
      lastAssistantText(
        [...turn, { type: "user", time: { created: 5 } }, assistant(6, text("next"))],
        4,
      ),
    ).toBe("Answer.\n\nbox");
    // An earlier message is not the closing reply of a turn that ended on a tool.
    expect(
      lastAssistantText([user, assistant(2, text("a")), assistant(3, { type: "tool" })]),
    ).toBeUndefined();
    expect(lastAssistantText([assistant(1, text("old")), user])).toBeUndefined();
    expect(lastAssistantText(undefined)).toBeUndefined();
  });

  test("appends a labeled notice to every known result shape", () => {
    const note = "[Harnery notice, not part of the tool output]\nnote";
    const append = (result: unknown) => {
      const event = { result };
      return { ok: appendToToolResult(event, "note"), result: event.result };
    };
    expect(append("raw")).toEqual({ ok: true, result: `raw\n\n${note}` });
    const added = { type: "text", text: note };
    expect(append({ content: [{ type: "text", text: "a" }], metadata: { exit: 0 } })).toEqual({
      ok: true,
      result: { content: [{ type: "text", text: "a" }, added], metadata: { exit: 0 } },
    });
    expect(append({ content: "a" }).result).toEqual({
      content: [{ type: "text", text: "a" }, added],
    });
    expect(append({ output: "a" }).result).toEqual({
      output: "a",
      content: [{ type: "text", text: "a" }, added],
    });
    expect(append({ other: 1 })).toEqual({ ok: false, result: { other: 1 } });
    expect(append(undefined).ok).toBe(false);
  });

  test("loads harnery.json beside the plugin and derives the project root", () => {
    const root = mkdtempSync(join(tmpdir(), "harnery-oc-plugin-"));
    try {
      const pluginDir = join(root, ".opencode", "plugins", "harnery");
      mkdirSync(pluginDir, { recursive: true });
      writeFileSync(
        join(pluginDir, "harnery.json"),
        JSON.stringify({
          schema: "harnery-opencode-plugin/v1",
          agentHook: "harnery/bin/agent-hook",
        }),
      );
      const config = loadHarneryOpenCodeConfig(pluginDir);
      expect(config.projectRoot).toBe(root);
      expect(config.agentHook).toBe("harnery/bin/agent-hook");
      expect(loadHarneryOpenCodeConfig(join(root, "elsewhere")).agentHook).toBe("agent-hook");
    } finally {
      removeDir(root);
    }
  });
});

describe("Harnery OpenCode plugin", () => {
  test("registers every lifecycle hook and reports ready", async () => {
    const h = await harness();
    expect([...h.hooks.keys()].sort()).toEqual(
      [
        "permission:evaluate",
        "session:compaction",
        "session:context",
        "session:prompt",
        "shell:create.before",
        "tool:execute.after",
        "tool:execute.before",
      ].sort(),
    );
    expect(h.logs.map((l) => l.event)).toContain("plugin_ready");
  });

  test("prompt hook bridges user-prompt-submit and injects returned context into the next model call", async () => {
    const h = await harness({
      "user-prompt-submit": ok(context("UserPromptSubmit", "Session name pending")),
    });
    await h.fire("session:prompt", {
      sessionID: "ses_1",
      messageID: "msg_1",
      prompt: { text: "hi" },
    });
    expect(h.calls).toEqual([
      {
        subcommand: "user-prompt-submit",
        payload: {
          hook_event_name: "UserPromptSubmit",
          session_id: "ses_1",
          cwd: CWD,
          turn_id: "msg_1",
          prompt: "hi",
        },
      },
    ]);
    const request = { sessionID: "ses_1", system: [] as Array<{ type: string; text: string }> };
    await h.fire("session:context", request);
    expect(request.system).toEqual([{ type: "text", text: "Session name pending" }]);
    // Another session sees nothing.
    const other = { sessionID: "ses_2", system: [] as Array<{ type: string; text: string }> };
    await h.fire("session:context", other);
    expect(other.system).toEqual([]);
    // Turn end clears it.
    await h.bus({ type: "session.execution.succeeded", data: { sessionID: "ses_1" } });
    const after = { sessionID: "ses_1", system: [] as Array<{ type: string; text: string }> };
    await h.fire("session:context", after);
    expect(after.system).toEqual([]);
  });

  test("execute.before bridges pre-tool-use with Harnery tool names and throws on a deny", async () => {
    const h = await harness({
      "pre-tool-use": ok(deny("path claimed by a peer")),
    });
    await expect(
      h.fire("tool:execute.before", {
        tool: "shell",
        sessionID: "ses_1",
        messageID: "msg_1",
        id: "call_1",
        input: { command: "git status" },
      }),
    ).rejects.toBeInstanceOf(HarneryDeny);
    expect(h.calls[0]).toEqual({
      subcommand: "pre-tool-use",
      payload: {
        hook_event_name: "PreToolUse",
        session_id: "ses_1",
        cwd: CWD,
        turn_id: "msg_1",
        tool_name: "Shell",
        tool_input: { command: "git status" },
        tool_use_id: "call_1",
      },
    });
  });

  test("execute.after splits completed and error into post-tool-use and post-tool-use-failure", async () => {
    const h = await harness();
    await h.fire("tool:execute.after", {
      tool: "read",
      sessionID: "ses_1",
      id: "call_1",
      input: { filePath: "a.ts" },
      status: "completed",
      result: { output: "contents" },
    });
    await h.fire("tool:execute.after", {
      tool: "shell",
      sessionID: "ses_1",
      id: "call_2",
      input: { command: "false" },
      status: "error",
      error: new Error("exit 1"),
    });
    expect(h.calls.map((c) => c.subcommand)).toEqual(["post-tool-use", "post-tool-use-failure"]);
    expect(h.calls[0]!.payload).toMatchObject({ tool_name: "Read", tool_response: "contents" });
    expect(h.calls[1]!.payload).toMatchObject({
      tool_name: "Shell",
      tool_response: "exit 1",
      reason: "exit 1",
    });
  });

  test("tool context reaches the model on the result of the tool that produced it", async () => {
    const h = await harness({
      "pre-tool-use": ok(context("PreToolUse", "before")),
      "post-tool-use": ok(context("PostToolUse", "after")),
    });
    const call = { tool: "shell", sessionID: "ses_1", id: "c1", input: { command: "ls" } };
    await h.fire("tool:execute.before", call);
    const event = { ...call, status: "completed", result: { output: "files" } };
    await h.fire("tool:execute.after", event);
    expect(toolResultText(event.result)).toContain("files");
    expect(JSON.stringify(event.result)).toContain("before\\n\\nafter");
    // Delivered once: the next model call carries no copy.
    const request = { sessionID: "ses_1", system: [] as unknown[] };
    await h.fire("session:context", request);
    expect(request.system).toEqual([]);
  });

  test("context from calls inside an execute script lands on the script's own result", async () => {
    const h = await harness({ "post-tool-use": ok(context("PostToolUse", "note")) });
    const script = { tool: "execute", sessionID: "ses_1", id: "c1", input: { code: "x" } };
    const inner = { tool: "t3-code-666ff6ccaa5b3c07_x", sessionID: "ses_1", id: "c2", input: {} };
    await h.fire("tool:execute.before", script);
    await h.fire("tool:execute.before", inner);
    const innerDone = { ...inner, status: "completed", result: { output: "{}" } };
    await h.fire("tool:execute.after", innerDone);
    expect(innerDone.result).toEqual({ output: "{}" });
    const scriptDone = { ...script, status: "completed", result: { output: "ok" } };
    await h.fire("tool:execute.after", scriptDone);
    expect(JSON.stringify(scriptDone.result)).toContain("note\\n\\nnote");
  });

  test("context from a failed tool goes into the next model call once", async () => {
    const h = await harness({ "post-tool-use-failure": ok(context("PostToolUse", "fallback")) });
    await h.fire("tool:execute.after", {
      tool: "shell",
      sessionID: "ses_1",
      id: "c1",
      input: {},
      status: "error",
      error: new Error("exit 1"),
    });
    const first = { sessionID: "ses_1", system: [] as unknown[] };
    await h.fire("session:context", first);
    expect(first.system).toEqual([{ type: "text", text: "fallback" }]);
    const second = { sessionID: "ses_1", system: [] as unknown[] };
    await h.fire("session:context", second);
    expect(second.system).toEqual([]);
  });

  test("stop carries the turn's closing reply, and only for a turn that succeeded", async () => {
    const h = await harness({}, undefined, {
      context: async () => [
        { type: "user", time: { created: 1 } },
        { type: "assistant", time: { created: 2 }, content: [{ type: "text", text: "Answer." }] },
      ],
    });
    await h.bus({ type: "session.execution.succeeded", data: { sessionID: "ses_1" } });
    await h.bus({ type: "session.execution.failed", data: { sessionID: "ses_1" } });
    expect(h.calls[0]).toMatchObject({
      subcommand: "stop",
      payload: { last_assistant_message: "Answer." },
    });
    expect(h.calls[1]!.payload).not.toHaveProperty("last_assistant_message");
  });

  test("an unreadable conversation still records the turn, without a reply", async () => {
    const h = await harness({}, undefined, {
      context: async () => {
        throw new Error("gone");
      },
    });
    await h.bus({ type: "session.execution.succeeded", data: { sessionID: "ses_1" } });
    expect(h.calls.map((c) => c.subcommand)).toEqual(["stop"]);
    expect(h.calls[0]!.payload).not.toHaveProperty("last_assistant_message");
    expect(h.logs.map((l) => l.event)).toContain("closing_reply_unavailable");
  });

  test("a session created before the plugin loaded is started at its first prompt, once", async () => {
    const h = await harness(
      { "session-start": ok(context("SessionStart", "You are agent-Damon.")) },
      undefined,
      { get: async () => ({ id: "ses_1", location: { directory: "/repo/sub" } }) },
    );
    const prompt = { sessionID: "ses_1", prompt: { text: "hi" } };
    await h.fire("session:prompt", prompt);
    const request = { sessionID: "ses_1", system: [] as unknown[] };
    await h.fire("session:context", request);
    expect(request.system).toEqual([{ type: "text", text: "You are agent-Damon." }]);
    await h.fire("session:prompt", prompt);
    await h.bus({ type: "session.created", data: { sessionID: "ses_1" } });
    expect(h.calls.map((c) => c.subcommand)).toEqual([
      "session-start",
      "user-prompt-submit",
      "user-prompt-submit",
    ]);
    expect(h.calls[0]!.payload).toMatchObject({ session_id: "ses_1", cwd: "/repo/sub" });
  });

  test("a child session's first prompt never starts it as a session of its own", async () => {
    const h = await harness({}, undefined, {
      get: async () => ({ id: "ses_child", parentID: "ses_parent" }),
    });
    await h.fire("session:prompt", { sessionID: "ses_child", prompt: { text: "hi" } });
    await h.bus({ type: "session.execution.succeeded", data: { sessionID: "ses_child" } });
    expect(h.calls.map((c) => c.subcommand)).toEqual(["user-prompt-submit", "sub-agent-stop"]);
  });

  test("permission.evaluate bridges permission-request without changing the decision", async () => {
    const h = await harness();
    const event = {
      sessionID: "ses_1",
      action: "shell",
      resources: ["rm -rf build"],
      effect: "ask" as const,
      message: "delete build output",
      source: { type: "tool", id: "call_9" },
    };
    await h.fire("permission:evaluate", event);
    expect(event.effect).toBe("ask");
    expect(h.calls[0]).toEqual({
      subcommand: "permission-request",
      payload: {
        hook_event_name: "PermissionRequest",
        session_id: "ses_1",
        cwd: CWD,
        tool_name: "Shell",
        tool_input: {
          resources: ["rm -rf build"],
          description: "delete build output",
          effect: "ask",
        },
        tool_use_id: "call_9",
      },
    });
  });

  test("shell.create.before stamps the originating session id into the tool shell env", async () => {
    const h = await harness();
    await h.fire("tool:execute.before", {
      tool: "shell",
      sessionID: "ses_7",
      id: "call_1",
      input: { command: "harn agents whoami" },
    });
    const shell = {
      command: "harn agents whoami",
      cwd: CWD,
      env: {} as Record<string, string | undefined>,
    };
    await h.fire("shell:create.before", shell);
    expect(shell.env[OPENCODE_SESSION_ENV]).toBe("ses_7");
    expect(shell.env.HARNERY_AGENT_COORD_PLATFORM).toBe("opencode");
    // A shell with no matching pending command falls back to the last tool session.
    const other = {
      command: "echo other",
      cwd: CWD,
      env: {} as Record<string, string | undefined>,
    };
    await h.fire("shell:create.before", other);
    expect(other.env[OPENCODE_SESSION_ENV]).toBe("ses_7");
  });

  test("shell PATH stamping adds the project bin and an existing Bun dir once", () => {
    const root = mkdtempSync(join(tmpdir(), "harnery-opencode-root-"));
    const home = mkdtempSync(join(tmpdir(), "harnery-opencode-home-"));
    try {
      mkdirSync(join(root, "bin"));
      mkdirSync(join(home, ".bun", "bin"), { recursive: true });
      const bun = process.platform === "win32" ? "bun.exe" : "bun";
      writeFileSync(join(home, ".bun", "bin", bun), "");
      expect(shellPathDirs(root, home)).toEqual([join(root, "bin"), join(home, ".bun", "bin")]);
      const env: Record<string, string | undefined> = { PATH: "/usr/bin" };
      prependShellPath(env, root, home);
      expect(env.PATH?.split(delimiter)).toEqual([
        join(root, "bin"),
        join(home, ".bun", "bin"),
        "/usr/bin",
      ]);
      prependShellPath(env, root, home);
      expect(env.PATH?.split(delimiter).filter((dir) => dir === join(root, "bin")).length).toBe(1);
    } finally {
      removeDir(root);
      removeDir(home);
    }
  });

  test("compaction hook bridges pre-compact", async () => {
    const h = await harness();
    await h.fire("session:compaction", {
      sessionID: "ses_1",
      model: { providerID: "openrouter", id: "x/y", variant: "high" },
      system: [],
    });
    expect(h.calls[0]).toEqual({
      subcommand: "pre-compact",
      payload: {
        hook_event_name: "PreCompact",
        session_id: "ses_1",
        cwd: CWD,
        trigger: "auto",
        model: "openrouter/x/y#high",
      },
    });
  });

  test("bus events map session lifecycle to session-start, stop, stop-failure, and session-end", async () => {
    const h = await harness({
      "session-start": ok(context("SessionStart", "You are agent-Damon.")),
    });
    await h.bus({
      type: "session.created",
      data: { sessionID: "ses_1", directory: "/repo/sub", model: { providerID: "p", id: "m" } },
    });
    await h.bus({ type: "session.execution.succeeded", data: { sessionID: "ses_1" } });
    await h.bus({
      type: "session.execution.failed",
      data: { sessionID: "ses_1", error: { message: "provider down" } },
    });
    await h.bus({
      type: "session.execution.interrupted",
      data: { sessionID: "ses_1", reason: "user" },
    });
    await h.bus({ type: "session.deleted", data: { sessionID: "ses_1" } });
    expect(h.calls.map((c) => c.subcommand)).toEqual([
      "session-start",
      "stop",
      "stop-failure",
      "stop-failure",
      "session-end",
    ]);
    expect(h.calls[0]!.payload).toEqual({
      hook_event_name: "SessionStart",
      session_id: "ses_1",
      cwd: "/repo/sub",
      source: "startup",
      model: "p/m",
    });
    expect(h.calls[1]!.payload).toMatchObject({ hook_event_name: "Stop", stop_hook_active: false });
    expect(h.calls[2]!.payload).toMatchObject({
      hook_event_name: "StopFailure",
      reason: "provider down",
    });
    expect(h.calls[3]!.payload).toMatchObject({ hook_event_name: "StopFailure", reason: "user" });
    expect(h.calls[4]!.payload).toMatchObject({ hook_event_name: "SessionEnd", clean_exit: true });
    expect(h.synthetic).toEqual([
      {
        sessionID: "ses_1",
        text: "You are agent-Damon.",
        description: "Harnery coordination context",
      },
    ]);
  });

  test("child sessions map to sub-agent-start and sub-agent-stop", async () => {
    const h = await harness();
    await h.bus({
      type: "session.created",
      data: { sessionID: "ses_child", parentID: "ses_parent", agent: "explore" },
    });
    await h.bus({ type: "session.execution.succeeded", data: { sessionID: "ses_child" } });
    await h.bus({
      type: "session.execution.failed",
      data: { sessionID: "ses_child", error: "boom" },
    });
    expect(h.calls.map((c) => c.subcommand)).toEqual([
      "sub-agent-start",
      "sub-agent-stop",
      "sub-agent-stop",
    ]);
    expect(h.calls[0]!.payload).toEqual({
      hook_event_name: "SubagentStart",
      session_id: "ses_parent",
      parent_session_id: "ses_parent",
      subagent_id: "ses_child",
      agent_type: "explore",
      cwd: CWD,
    });
    expect(h.calls[1]!.payload).toMatchObject({ exit_status: "ok" });
    expect(h.calls[2]!.payload).toMatchObject({ exit_status: "error", reason: "boom" });
  });

  test("ignores bus events from another location and events without a session id", async () => {
    const h = await harness();
    await h.bus({
      type: "session.created",
      location: { directory: "/other" },
      data: { sessionID: "x" },
    });
    await h.bus({ type: "session.created", data: {} });
    await h.bus({ type: "server.connected", data: {} });
    expect(h.calls).toEqual([]);
  });

  test("a failing bridge never escapes a hook and is logged", async () => {
    const h = await harness(
      {},
      { exitCode: 1, stdout: "", stderr: "agent-hook: boom", timedOut: false },
    );
    await h.fire("session:prompt", { sessionID: "ses_1", prompt: { text: "hi" } });
    await h.bus({ type: "session.execution.succeeded", data: { sessionID: "ses_1" } });
    expect(h.logs.filter((l) => l.event === "bridge_failure")).toHaveLength(2);
  });

  test("a Stop verdict (exit 2) is observed, never re-prompted", async () => {
    const h = await harness({
      stop: { exitCode: 2, stdout: "", stderr: "End-of-turn ritual incomplete.", timedOut: false },
    });
    await h.bus({ type: "session.execution.succeeded", data: { sessionID: "ses_1" } });
    expect(h.synthetic).toEqual([]);
    expect(h.logs).toContainEqual(expect.objectContaining({ event: "stop_verdict_observed" }));
  });

  test("cleanup aborts the bus subscription and disposes every registration", async () => {
    const h = await harness();
    await h.cleanup();
    expect(h.disposed).toBe(7);
    expect(h.aborted).toBe(true);
  });
});

// ── harness ──────────────────────────────────────────────────────────────────

type Handler = (event: unknown) => Promise<void> | void;

function ok(stdout: string): BridgeResult {
  return { exitCode: 0, stdout, stderr: "", timedOut: false };
}
function context(hookEventName: string, additionalContext: string): string {
  return `${JSON.stringify({ hookSpecificOutput: { hookEventName, additionalContext } })}\n`;
}
function deny(reason: string): string {
  return `${JSON.stringify({
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      permissionDecision: "deny",
      permissionDecisionReason: reason,
    },
  })}\n`;
}

async function harness(
  responses: Record<string, BridgeResult> = {},
  fallback: BridgeResult = ok(""),
  session: Pick<OpenCodePluginContext["session"], "context" | "get"> = {},
): Promise<{
  hooks: Map<string, Handler>;
  calls: Array<{ subcommand: string; payload: HookPayload }>;
  logs: Array<{ event: string; detail?: Record<string, unknown> }>;
  synthetic: Array<{ sessionID: string; text: string; description?: string }>;
  fire(hook: string, event: unknown): Promise<void>;
  bus(event: OpenCodeBusEvent): Promise<void>;
  cleanup(): Promise<void>;
  disposed: number;
  aborted: boolean;
}> {
  const hooks = new Map<string, Handler>();
  const calls: Array<{ subcommand: string; payload: HookPayload }> = [];
  const logs: Array<{ event: string; detail?: Record<string, unknown> }> = [];
  const synthetic: Array<{ sessionID: string; text: string; description?: string }> = [];
  const state = { disposed: 0, aborted: false };
  const bridge: Bridge = async (subcommand, payload) => {
    calls.push({ subcommand, payload });
    return responses[subcommand] ?? fallback;
  };
  // The bus is driven by the test: a queue the async iterator drains.
  const queue: OpenCodeBusEvent[] = [];
  let wake: (() => void) | null = null;
  let signal: AbortSignal | undefined;
  const drained: Array<() => void> = [];
  const register = (domain: string) => async (name: string, callback: Handler) => {
    hooks.set(`${domain}:${name}`, callback);
    return {
      dispose: async () => {
        state.disposed += 1;
      },
    };
  };
  const ctx = {
    location: { directory: CWD },
    session: {
      ...session,
      hook: register("session"),
      synthetic: async (input: { sessionID: string; text: string; description?: string }) =>
        void synthetic.push(input),
    },
    tool: { hook: register("tool") },
    permission: { hook: register("permission") },
    shell: { hook: register("shell") },
    event: {
      subscribe(options?: { signal?: AbortSignal }) {
        signal = options?.signal;
        signal?.addEventListener("abort", () => {
          state.aborted = true;
          wake?.();
        });
        return {
          async *[Symbol.asyncIterator]() {
            while (!signal?.aborted) {
              const next = queue.shift();
              if (next) {
                yield next;
                drained.shift()?.();
                continue;
              }
              await new Promise<void>((r) => {
                wake = r;
              });
              wake = null;
            }
          },
        };
      },
    },
  } as unknown as OpenCodePluginContext;

  const plugin = createHarneryOpenCodePlugin({
    bridge,
    log: (event, detail) => void logs.push({ event, detail }),
    config: { schema: "s", agentHook: "agent-hook", projectRoot: CWD, timeoutMs: 100 },
  });
  const cleanup = await plugin.setup(ctx);
  // Let the subscription loop start and park on the queue.
  await Promise.resolve();

  return {
    hooks,
    calls,
    logs,
    synthetic,
    fire: async (hook, event) => {
      const handler = hooks.get(hook);
      if (!handler) throw new Error(`no handler for ${hook}`);
      await handler(event);
    },
    bus: (event) =>
      new Promise<void>((resolveDone) => {
        drained.push(resolveDone);
        queue.push(event);
        wake?.();
      }),
    cleanup,
    get disposed() {
      return state.disposed;
    },
    get aborted() {
      return state.aborted;
    },
  };
}
