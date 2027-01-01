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
  closedTurn,
  createHarneryOpenCodePlugin,
  HarneryDeny,
  type HookPayload,
  harneryToolName,
  interpretHookStdout,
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

  test("reads the closed turn's reply from its newest assistant text", () => {
    const turn = [
      user("u1", 1),
      assistant(2, text("Working on it."), { type: "tool", name: "shell" }),
      assistant(3, { type: "reasoning", text: "hidden" }, text("Answer."), text("box")),
    ];
    expect(closedTurn(turn)?.reply).toBe("Answer.\n\nbox");
    // The box came with a last tool call, and the message after it has no text.
    expect(
      closedTurn([
        user("u1", 1),
        assistant(2, text("box"), { type: "tool" }),
        assistant(3, { type: "reasoning", text: "done" }),
      ])?.reply,
    ).toBe("box");
    // Read, and the agent wrote nothing: that is an answer, not a failed read.
    expect(closedTurn([user("u1", 1), assistant(2, { type: "tool" })])?.reply).toBe("");
    // Nothing of this turn is there, so nothing is known about it.
    expect(closedTurn([assistant(1, text("old")), idle("e0", 2), user("u1", 3)])).toBeUndefined();
    expect(closedTurn([])).toBeUndefined();
    expect(closedTurn(undefined)).toBeUndefined();
  });

  test("a turn end handled late still reads its own turn", () => {
    const messages = [
      user("u1", 1),
      assistant(2, text("first")),
      idle("e1", 4),
      // OpenCode delivered this prompt in the same millisecond the turn ended.
      user("u2", 4),
      assistant(5, text("second")),
      idle("e2", 6),
    ];
    expect(closedTurn(messages, { id: "evt_e1", created: 4 })).toMatchObject({
      reply: "first",
      promptIDs: ["u1"],
    });
    expect(closedTurn(messages, { id: "evt_e2", created: 6 })).toMatchObject({
      reply: "second",
      promptIDs: ["u2"],
    });
    // Without the event's id, its time picks the turn.
    expect(closedTurn(messages.slice(0, 3), { created: 4 })?.reply).toBe("first");
    expect(
      closedTurn([user("u1", 1), assistant(2, text("first")), user("u2", 5)], { created: 4 })
        ?.reply,
    ).toBe("first");
  });

  test("text before a prompt that joined the turn does not answer that prompt", () => {
    const joined = [user("u1", 1), assistant(2, text("box")), user("u2", 3)];
    expect(closedTurn(joined)).toMatchObject({ promptIDs: ["u2", "u1"] });
    expect(closedTurn(joined)).not.toHaveProperty("reply");
    expect(closedTurn([...joined, assistant(4, text("new"))])?.reply).toBe("new");
  });

  test("collects the one-line code blocks that open a text, and no other text", () => {
    const block = "```\nAgent Maya - Auth\n```";
    const turn = closedTurn([
      assistant(1, text("```\nolder turn\n```")),
      idle("e0", 2),
      user("u1", 3),
      assistant(4, text(`${block}\nprivate prose`), { type: "tool" }),
      assistant(5, text("```\ntwo\nlines\n```"), text("prose first\n```\nx\n```")),
      assistant(6, text("Answer.")),
    ]);
    expect(turn?.openingBlocks).toEqual([block]);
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
    // OpenCode shows `output` only while `content` is empty, so adding the
    // notice alone would hide the tool's own output from the model.
    expect(append({ output: "a", content: [] }).result).toEqual({
      output: "a",
      content: [{ type: "text", text: "a" }, added],
    });
    // Structured output stays structured for a script, and readable for the model.
    expect(append({ output: { n: 1 } }).result).toEqual({
      output: { n: 1 },
      content: [{ type: "text", text: '{"n":1}' }, added],
    });
    expect(append({ output: { n: 1 }, content: [{ type: "text", text: "one" }] }).result).toEqual({
      output: { n: 1 },
      content: [{ type: "text", text: "one" }, added],
    });
    expect(append({ content: [] }).result).toEqual({ content: [added] });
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

  describe("tool context reaches the right call", () => {
    const M1 = { sessionID: "ses_1", messageID: "msg_a1" };
    const script = (id: string, at = M1) => ({ ...at, tool: "execute", id, input: { code: "x" } });
    const inner = (id: string, at = M1) => ({ ...at, tool: "t3-code-666f_x", id, input: {} });
    const shell = (id: string, at = M1) => ({ ...at, tool: "shell", id, input: { command: id } });
    /** Every event answers with its own name, so a misplaced notice is visible. */
    const named = () =>
      harness({}, ok(""), {}, (subcommand, payload) =>
        subcommand.startsWith("p") && payload.tool_use_id
          ? ok(
              context(
                "PostToolUse",
                `<${subcommand === "pre-tool-use" ? "pre" : "post"}:${payload.tool_use_id}>`,
              ),
            )
          : ok(""),
      );
    type H = Awaited<ReturnType<typeof harness>>;
    const start = (h: H, call: object) => h.fire("tool:execute.before", call);
    const finish = async (h: H, call: object, result: unknown = { output: "out" }) => {
      const event = { ...call, status: "completed", result };
      await h.fire("tool:execute.after", event);
      return tags(event.result);
    };
    const fail = (h: H, call: object) =>
      h.fire("tool:execute.after", { ...call, status: "error", error: new Error("no") });
    const nextModelCall = async (h: H) => {
      const request = { sessionID: "ses_1", system: [] as unknown[] };
      await h.fire("session:context", request);
      return tags(request.system);
    };
    const tags = (value: unknown) => JSON.stringify(value).match(/<(pre|post):[^>]+>/g) ?? [];

    test("overlapping calls each keep their own", async () => {
      const h = await named();
      await Promise.all([start(h, shell("a")), start(h, shell("b"))]);
      expect(await finish(h, shell("b"))).toEqual(["<pre:b>", "<post:b>"]);
      expect(await finish(h, shell("a"))).toEqual(["<pre:a>", "<post:a>"]);
      expect(await nextModelCall(h)).toEqual([]);
    });

    test("a script's inner calls report on the script, whose result the model reads", async () => {
      const h = await named();
      await start(h, script("s"));
      await start(h, inner("i"));
      expect(await finish(h, inner("i"))).toEqual([]);
      expect(await finish(h, script("s"))).toEqual(["<pre:s>", "<pre:i>", "<post:i>", "<post:s>"]);
    });

    test("a tool the model called beside a script keeps its own", async () => {
      const h = await named();
      await start(h, script("s"));
      await Promise.all([start(h, shell("d")), start(h, inner("i"))]);
      expect(await finish(h, shell("d"))).toEqual(["<pre:d>", "<post:d>"]);
      await finish(h, inner("i"));
      expect(await finish(h, script("s"))).toEqual(["<pre:s>", "<pre:i>", "<post:i>", "<post:s>"]);
    });

    test("without a tool list, a call beside a script reports on the script", async () => {
      const h = await named();
      h.tools.list = async () => {
        throw new Error("not available");
      };
      await start(h, script("s"));
      await start(h, shell("d"));
      expect(await finish(h, shell("d"))).toEqual([]);
      expect(await finish(h, script("s"))).toContain("<post:d>");
      expect(h.logs.map((l) => l.event)).toContain("tool_list_failure");
    });

    test("two parallel scripts deliver each inner notice once", async () => {
      const h = await named();
      await Promise.all([start(h, script("s1")), start(h, script("s2"))]);
      await start(h, inner("i1"));
      await finish(h, inner("i1"));
      await start(h, inner("i2"));
      const first = await finish(h, script("s1"));
      await finish(h, inner("i2"));
      const second = await finish(h, script("s2"));
      expect(first).toEqual(["<pre:s1>", "<pre:i1>", "<post:i1>", "<pre:i2>", "<post:s1>"]);
      expect(second).toEqual(["<pre:s2>", "<post:i2>", "<post:s2>"]);
    });

    test("a failed script hands its notices to the next model call", async () => {
      const h = await named();
      await start(h, script("s"));
      await start(h, inner("i"));
      await fail(h, inner("i"));
      await fail(h, script("s"));
      expect(await nextModelCall(h)).toEqual(["<pre:s>", "<pre:i>", "<post:i>", "<post:s>"]);
      expect(await nextModelCall(h)).toEqual([]);
    });

    test("an aborted script holds back nothing that comes after it", async () => {
      const h = await named();
      await start(h, script("s"));
      // No execute.after: OpenCode does not run it for an interrupted call.
      const later = { sessionID: "ses_1", messageID: "msg_a2" };
      await start(h, shell("same-turn", later));
      expect(await finish(h, shell("same-turn", later))).toHaveLength(2);
      await h.bus({ type: "session.execution.interrupted", data: { sessionID: "ses_1" } });
      await start(h, inner("direct"));
      expect(await finish(h, inner("direct"))).toEqual(["<pre:direct>", "<post:direct>"]);
      expect(await nextModelCall(h)).toEqual([]);
    });

    test("a script still running after its turn reports on its own result", async () => {
      const h = await named();
      await start(h, script("s"));
      await h.bus({ type: "session.execution.succeeded", data: { sessionID: "ses_1" } });
      await start(h, inner("i"));
      await finish(h, inner("i"));
      const later = { sessionID: "ses_1", messageID: "msg_b1" };
      await start(h, shell("d", later));
      expect(await finish(h, shell("d", later))).toEqual(["<pre:d>", "<post:d>"]);
      expect(await finish(h, script("s"))).toContain("<post:i>");
    });

    test("a turn end handled late leaves the newer turn's tools alone", async () => {
      const h = await named();
      const ended = Date.now() - 1_000;
      await start(h, script("s"));
      await start(h, inner("i"));
      await h.bus({
        type: "session.execution.interrupted",
        created: ended,
        data: { sessionID: "ses_1" },
      });
      await finish(h, inner("i"));
      expect(await finish(h, script("s"))).toEqual(["<pre:s>", "<pre:i>", "<post:i>", "<post:s>"]);
    });
  });

  describe("prompt context lasts for its own turn", () => {
    const echo = () =>
      harness({}, ok(""), {}, (subcommand, payload) =>
        subcommand === "user-prompt-submit"
          ? ok(context("UserPromptSubmit", `for ${payload.turn_id}`))
          : ok(""),
      );
    type H = Awaited<ReturnType<typeof harness>>;
    const prompt = (h: H, messageID: string) =>
      h.fire("session:prompt", { sessionID: "ses_1", messageID, prompt: { text: "hi" } });
    const delivered = (h: H, inboxID: string) =>
      h.bus({ type: "session.inbox.delivered", data: { sessionID: "ses_1", inboxID } });
    const ended = (h: H, created = Date.now()) =>
      h.bus({ type: "session.execution.succeeded", created, data: { sessionID: "ses_1" } });
    const system = async (h: H) => {
      const request = { sessionID: "ses_1", system: [] as Array<{ text: string }> };
      await h.fire("session:context", request);
      return request.system.map((part) => part.text);
    };

    test("a prompt waiting behind a turn keeps its context when that turn ends", async () => {
      const h = await echo();
      await prompt(h, "m1");
      await delivered(h, "m1");
      await prompt(h, "m2");
      await ended(h);
      expect(await system(h)).toEqual(["for m2"]);
      await delivered(h, "m2");
      await ended(h);
      expect(await system(h)).toEqual([]);
    });

    test("prompts that join one turn both reach the model and end together", async () => {
      const h = await echo();
      await Promise.all([prompt(h, "m1"), prompt(h, "m2")]);
      expect(await system(h)).toEqual(["for m1", "for m2"]);
      await delivered(h, "m1");
      await delivered(h, "m2");
      await ended(h);
      expect(await system(h)).toEqual([]);
    });

    test("a late turn end spares a newer prompt when deliveries are not reported", async () => {
      const h = await echo();
      await prompt(h, "m2");
      await ended(h, Date.now() - 1_000);
      expect(await system(h)).toEqual(["for m2"]);
      await ended(h);
      expect(await system(h)).toEqual([]);
    });

    test("a cancelled prompt leaves nothing behind", async () => {
      const h = await echo();
      await prompt(h, "m1");
      await h.bus({
        type: "session.inbox.cancelled",
        data: { sessionID: "ses_1", inboxID: "m1" },
      });
      expect(await system(h)).toEqual([]);
    });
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
      payload: { last_assistant_message: "Answer.", assistant_opening_blocks: [] },
    });
    expect(h.calls[1]!.payload).not.toHaveProperty("last_assistant_message");
  });

  test("a turn read without any text says so, unlike one that could not be read", async () => {
    const h = await harness({}, undefined, {
      context: async () => [user("u1", 1), assistant(2, { type: "tool" })],
    });
    await h.bus({ type: "session.execution.succeeded", data: { sessionID: "ses_1" } });
    expect(h.calls[0]!.payload.last_assistant_message).toBe("");

    const blind = await harness();
    await blind.bus({ type: "session.execution.succeeded", data: { sessionID: "ses_1" } });
    expect(blind.calls[0]!.payload).not.toHaveProperty("last_assistant_message");
    expect(blind.calls[0]!.payload).not.toHaveProperty("assistant_opening_blocks");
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

  test("a reload starts a running session once more, as a resume", async () => {
    const h = await harness({}, undefined, {
      get: async () => ({ id: "ses_1" }),
      context: async () => [user("u1", 1), assistant(2, text("earlier"))],
    });
    const prompt = { sessionID: "ses_1", prompt: { text: "hi" } };
    await Promise.all([h.fire("session:prompt", prompt), h.fire("session:prompt", prompt)]);
    expect(h.calls.map((c) => c.subcommand)).toEqual([
      "session-start",
      "user-prompt-submit",
      "user-prompt-submit",
    ]);
    expect(h.calls[0]!.payload.source).toBe("resume");
  });

  test("a child whose turn ends after a reload is still a child", async () => {
    const h = await harness({}, undefined, {
      get: async () => ({ id: "ses_child", parentID: "ses_parent" }),
    });
    await h.bus({ type: "session.execution.succeeded", data: { sessionID: "ses_child" } });
    expect(h.calls.map((c) => c.subcommand)).toEqual(["sub-agent-stop"]);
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

  test("a missed closing step is never re-prompted", async () => {
    // agent-hook always answers 0 for OpenCode; any other code is a failure.
    const h = await harness({ stop: { exitCode: 2, stdout: "", stderr: "x", timedOut: false } });
    await h.bus({ type: "session.execution.succeeded", data: { sessionID: "ses_1" } });
    expect(h.synthetic).toEqual([]);
    expect(h.logs).toContainEqual(expect.objectContaining({ event: "bridge_failure" }));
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

const text = (value: string) => ({ type: "text", text: value });
const user = (id: string, created: number) => ({ id, type: "user", time: { created } });
const assistant = (created: number, ...content: unknown[]) => ({
  type: "assistant",
  time: { created },
  content,
});
const idle = (id: string, created: number) => ({
  id: `msg_${id}`,
  type: "idle",
  time: { created },
});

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
  respond?: (subcommand: string, payload: HookPayload) => BridgeResult,
): Promise<{
  tools: { list: () => Promise<unknown> };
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
    return respond?.(subcommand, payload) ?? responses[subcommand] ?? fallback;
  };
  // OpenCode offers built-in tools directly and connected servers' tools to scripts.
  const tools = {
    list: async (): Promise<unknown> => [
      { id: "shell", options: { codemode: false } },
      { id: "t3-code-666f_x", options: {} },
    ],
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
    tool: { hook: register("tool"), list: () => tools.list() },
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
    tools,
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
