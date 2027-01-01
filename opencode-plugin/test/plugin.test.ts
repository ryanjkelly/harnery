import { describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import {
  openCodePluginSource,
  renderOpenCodePluginEntry,
} from "../../src/core/hooks/adapter/opencode-plugin.ts";
import { removeDir } from "../../tests/helpers/remove-dir.ts";
import {
  agentHookArgv,
  appendToToolResult,
  type Bridge,
  type BridgeResult,
  closedTurn,
  contextLimits,
  createAgentHookBridge,
  createHarneryOpenCodePlugin,
  HarneryDeny,
  type HookPayload,
  harneryToolName,
  interpretHookStdout,
  latestCompaction,
  loadHarneryOpenCodeConfig,
  OPENCODE_SESSION_ENV,
  type OpenCodeBusEvent,
  type OpenCodePluginContext,
  pluginSourceHash,
  prependShellPath,
  STATUS_BOX_PILOT_ENV,
  shellPathDirs,
  stepTokens,
  toolResultText,
  turnUsage,
  usedTokens,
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

  test("counts a step's context the way OpenCode displays it", () => {
    const tokens = stepTokens({
      input: 10,
      output: 3,
      reasoning: 2,
      cache: { read: 40, write: 5 },
    });
    expect(tokens && usedTokens(tokens)).toBe(60);
    expect(stepTokens({ output: 3 })).toBeUndefined();
    expect(stepTokens({ input: Number.NaN, output: 1 })).toBeUndefined();
    expect(stepTokens(undefined)).toBeUndefined();
    expect(turnUsage([{ at: 1, tokens: tokens!, cost: 0 }])).toEqual({
      usage: { input_tokens: 10, output_tokens: 5, cache_read_tokens: 40, cache_write_tokens: 5 },
    });
    expect(turnUsage([])).toEqual({});
  });

  test("keeps only the context limits the catalog states", () => {
    const rows = [
      { providerID: "p", id: "known", limit: { context: 1000 } },
      { providerID: "p", id: "zero", limit: { context: 0 } },
      { providerID: "p", id: "none" },
      null,
    ];
    expect([...contextLimits(rows)]).toEqual([["p/known", 1000]]);
    expect([...contextLimits({ location: {}, data: rows })]).toEqual([["p/known", 1000]]);
    expect(contextLimits("nonsense").size).toBe(0);
  });

  test("finds the newest compaction and whether the model has answered since", () => {
    const rows = [
      { id: "msg_c1", type: "compaction", status: "completed", reason: "manual" },
      assistant(2, text("a")),
      { id: "msg_c2", type: "compaction", status: "running", reason: "auto" },
    ];
    expect(latestCompaction(rows)).toMatchObject({ id: "msg_c2", status: "running" });
    expect(latestCompaction(rows.slice(0, 2))).toEqual({
      id: "msg_c1",
      trigger: "manual",
      status: "completed",
      answered: true,
    });
    expect(latestCompaction([user("u", 1)])).toBeUndefined();
  });

  test("hashes the source the way init stamps it, with or without the header", () => {
    const dir = mkdtempSync(join(tmpdir(), "harnery-oc-hash-"));
    try {
      expect(pluginSourceHash(dir)).toBeUndefined();
      writeFileSync(join(dir, "index.ts"), renderOpenCodePluginEntry("harn"));
      const installed = pluginSourceHash(dir);
      expect(installed).toBe(
        /v=([0-9a-f]{8})/.exec(renderOpenCodePluginEntry("harn"))![1] as string,
      );
      writeFileSync(join(dir, "index.ts"), openCodePluginSource());
      expect(pluginSourceHash(dir)).toBe(installed);
    } finally {
      removeDir(dir);
    }
  });

  test("the status-box pilot is off unless its variable is set to 1", () => {
    expect(loadHarneryOpenCodeConfig("/x", {}).statusBoxPilot).toBe(false);
    expect(loadHarneryOpenCodeConfig("/x", { [STATUS_BOX_PILOT_ENV]: "0" }).statusBoxPilot).toBe(
      false,
    );
    expect(loadHarneryOpenCodeConfig("/x", { [STATUS_BOX_PILOT_ENV]: "1" }).statusBoxPilot).toBe(
      true,
    );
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
    const tags = (value: unknown): string[] =>
      JSON.stringify(value).match(/<(pre|post):[^>]+>/g) ?? [];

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

    test("with two scripts running, an inner notice goes to the next model call once", async () => {
      const h = await named();
      await Promise.all([start(h, script("s1")), start(h, script("s2"))]);
      await Promise.all([start(h, inner("i1")), start(h, inner("i2"))]);
      await finish(h, inner("i2"));
      await finish(h, inner("i1"));
      // The scripts end in the other order, and neither claims a call.
      expect(await finish(h, script("s2"))).toEqual(["<pre:s2>", "<post:s2>"]);
      expect(await finish(h, script("s1"))).toEqual(["<pre:s1>", "<post:s1>"]);
      const request = { sessionID: "ses_1", system: [] as Array<{ text: string }> };
      await h.fire("session:context", request);
      expect(tags(request.system)).toEqual(["<pre:i1>", "<pre:i2>", "<post:i2>", "<post:i1>"]);
      expect(request.system[0]!.text).toContain("It came with a `t3-code-666f_x` call");
      expect(request.system[0]!.text).not.toMatch(/\bs[12]\b/);
      expect(await nextModelCall(h)).toEqual([]);
    });

    test("two scripts, one failed, beside a direct call: each notice arrives once", async () => {
      const h = await named();
      await Promise.all([start(h, script("s1")), start(h, script("s2"))]);
      await Promise.all([start(h, inner("i")), start(h, shell("d"))]);
      expect(await finish(h, shell("d"))).toEqual(["<pre:d>", "<post:d>"]);
      await finish(h, inner("i"));
      await fail(h, script("s1"));
      expect(await finish(h, script("s2"))).toEqual(["<pre:s2>", "<post:s2>"]);
      expect((await nextModelCall(h)).sort()).toEqual(
        ["<post:i>", "<post:s1>", "<pre:i>", "<pre:s1>"].sort(),
      );
      expect(await nextModelCall(h)).toEqual([]);
    });

    test("a script in another session never makes a call ambiguous", async () => {
      const h = await named();
      const other = { sessionID: "ses_2", messageID: M1.messageID };
      await Promise.all([start(h, script("s1")), start(h, script("s2", other))]);
      await start(h, inner("i"));
      await finish(h, inner("i"));
      expect(await finish(h, script("s2", other))).toEqual(["<pre:s2>", "<post:s2>"]);
      expect(await finish(h, script("s1"))).toContain("<post:i>");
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
      await start(h, inner("direct", later));
      expect(await finish(h, inner("direct", later))).toEqual(["<pre:direct>", "<post:direct>"]);
      // Harnery counts the script's own notice as shown, so it is not lost.
      expect(await nextModelCall(h)).toEqual(["<pre:s>"]);
      expect(await nextModelCall(h)).toEqual([]);
    });

    test("a script that outlives an interrupted turn reports to the next model call", async () => {
      const h = await named();
      await start(h, script("s"));
      await start(h, inner("i"));
      await h.bus({ type: "session.execution.interrupted", data: { sessionID: "ses_1" } });
      // The next prompt is already running when the old call ends.
      const later = { sessionID: "ses_1", messageID: "msg_b1" };
      await start(h, shell("new", later));
      await finish(h, inner("i"));
      // Its result may never be read, so nothing is left on it.
      expect(await finish(h, script("s"))).toEqual([]);
      expect(await finish(h, shell("new", later))).toEqual(["<pre:new>", "<post:new>"]);
      expect(await nextModelCall(h)).toEqual(["<pre:s>", "<pre:i>", "<post:i>", "<post:s>"]);
      expect(await nextModelCall(h)).toEqual([]);
    });

    test("waiting notices expire, are capped, and go with their session", async () => {
      const clock = { now: 1_000_000 };
      const h = await harness(
        {},
        ok(""),
        {},
        (_, payload) => ok(context("PostToolUse", `<post:${payload.tool_use_id}> secret`)),
        { now: () => clock.now },
      );
      await fail(h, shell("old"));
      clock.now += 31 * 60_000;
      for (let i = 0; i < 25; i += 1) await fail(h, shell(`n${i}`));
      const kept = await nextModelCall(h);
      expect(kept).toHaveLength(20);
      expect(kept.at(-1)).toBe("<post:n24>");
      expect(kept).not.toContain("<post:old>");
      const dropped = h.logs.filter((l) => l.event === "notices_dropped");
      expect(dropped[0]!.detail).toEqual({ session_id: "ses_1", reason: "expired", count: 1 });
      expect(dropped.some((l) => l.detail?.reason === "queue_full")).toBe(true);
      expect(JSON.stringify(dropped)).not.toContain("secret");

      await fail(h, shell("gone"));
      await h.bus({ type: "session.deleted", data: { sessionID: "ses_1" } });
      expect(await nextModelCall(h)).toEqual([]);
    });

    test("a script whose end never comes is forgotten after six hours", async () => {
      const clock = { now: 1_000_000 };
      const h = await harness(
        {},
        ok(""),
        {},
        (_, payload) => ok(context("PostToolUse", `<post:${payload.tool_use_id}>`)),
        { now: () => clock.now },
      );
      await start(h, script("s"));
      clock.now += 7 * 60 * 60_000;
      expect(await nextModelCall(h)).toEqual(["<post:s>"]);
      await start(h, inner("i"));
      expect(await finish(h, inner("i"))).toEqual(["<post:i>", "<post:i>"]);
      expect(h.logs.map((l) => l.event)).toContain("scripts_expired");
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

  test("a start that timed out is sent again at the next prompt, and then only once", async () => {
    let starts = 0;
    const h = await harness({}, ok(""), { get: async () => ({ id: "ses_1" }) }, (subcommand) => {
      if (subcommand !== "session-start") return undefined;
      starts += 1;
      return starts === 1
        ? { exitCode: null, stdout: "", stderr: "", timedOut: true }
        : ok(context("SessionStart", "You are agent-Damon."));
    });
    const prompt = { sessionID: "ses_1", prompt: { text: "hi" } };
    await h.bus({ type: "session.created", data: { sessionID: "ses_1" } });
    await Promise.all([h.fire("session:prompt", prompt), h.fire("session:prompt", prompt)]);
    await h.fire("session:prompt", prompt);
    expect(h.calls.map((c) => c.subcommand)).toEqual([
      "session-start",
      "session-start",
      "user-prompt-submit",
      "user-prompt-submit",
      "user-prompt-submit",
    ]);
    const request = { sessionID: "ses_1", system: [] as unknown[] };
    await h.fire("session:context", request);
    expect(request.system).toEqual([{ type: "text", text: "You are agent-Damon." }]);
  });

  test("after a reload, everything a child session sends names the child and its parent", async () => {
    const h = await harness({}, undefined, {
      get: async ({ sessionID }) =>
        sessionID === "ses_child" ? { id: sessionID, parentID: "ses_parent" } : { id: sessionID },
    });
    const call = { tool: "shell", sessionID: "ses_child", messageID: "m", id: "c", input: {} };
    await h.fire("tool:execute.before", call);
    await h.fire("tool:execute.after", { ...call, status: "completed", result: "" });
    await h.fire("permission:evaluate", { sessionID: "ses_child", action: "shell", resources: [] });
    await h.fire("session:prompt", { sessionID: "ses_child", prompt: { text: "hi" } });
    expect(h.calls.map((c) => c.subcommand)).not.toContain("session-start");
    for (const { payload } of h.calls) {
      expect(payload).toMatchObject({
        session_id: "ses_child",
        agent_id: "ses_child",
        parent_session_id: "ses_parent",
      });
      expect(payload).not.toHaveProperty("turn_id");
    }
    await h.fire("tool:execute.before", { ...call, sessionID: "ses_top" });
    expect(h.calls.at(-1)!.payload).not.toHaveProperty("agent_id");
    expect(h.calls.at(-1)!.payload).not.toHaveProperty("parent_session_id");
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

  describe("a tool shell's session", () => {
    type Env = Record<string, string | undefined>;
    /** What OpenCode 2.3.2 does: run the hook, then stamp the calling session itself. */
    const create = async (
      h: Awaited<ReturnType<typeof harness>>,
      sessionID?: string,
      env: Env = {},
    ) => {
      const shell = { command: "harn agents whoami", cwd: CWD, env };
      await h.fire("shell:create.before", shell);
      if (sessionID) shell.env[OPENCODE_SESSION_ENV] = sessionID;
      return shell.env;
    };
    const call = (sessionID: string, id: string) => ({
      tool: "shell",
      sessionID,
      id,
      input: { command: "harn agents whoami" },
    });

    test("the same command in two sessions keeps each session's own id", async () => {
      const h = await harness();
      await Promise.all([
        h.fire("tool:execute.before", call("ses_1", "c1")),
        h.fire("tool:execute.before", call("ses_2", "c2")),
      ]);
      const second = await create(h, "ses_2");
      const first = await create(h, "ses_1");
      await h.fire("tool:execute.after", {
        ...call("ses_2", "c2"),
        status: "completed",
        result: "",
      });
      await h.fire("tool:execute.after", {
        ...call("ses_1", "c1"),
        status: "completed",
        result: "",
      });
      expect(first[OPENCODE_SESSION_ENV]).toBe("ses_1");
      expect(second[OPENCODE_SESSION_ENV]).toBe("ses_2");
      expect(first.HARNERY_AGENT_COORD_PLATFORM).toBe("opencode");
    });

    test("a shell OpenCode does not attribute gets no id, not the last tool's", async () => {
      const h = await harness({ "pre-tool-use": ok(deny("claimed")) });
      await expect(h.fire("tool:execute.before", call("ses_1", "c1"))).rejects.toBeInstanceOf(
        HarneryDeny,
      );
      expect(await create(h)).not.toHaveProperty(OPENCODE_SESSION_ENV);
      // A background shell is created after its tool call returned.
      await h.fire("tool:execute.after", {
        ...call("ses_2", "c2"),
        status: "completed",
        result: "",
      });
      expect(await create(h)).not.toHaveProperty(OPENCODE_SESSION_ENV);
    });

    test("ids inherited from the shell that started the server are removed", async () => {
      const h = await harness();
      const inherited = {
        CODEX_THREAD_ID: "t",
        CODEX_SESSION_ID: "t",
        CLAUDE_CODE_SESSION_ID: "c",
        [OPENCODE_SESSION_ENV]: "ses_old",
        HARNERY_AGENT_COORD_SESSION_ID: "explicit",
        HOME: "/home/x",
      };
      const env = await create(h, undefined, { ...inherited });
      expect(Object.keys(env).sort()).toEqual(
        ["HARNERY_AGENT_COORD_PLATFORM", "HARNERY_AGENT_COORD_SESSION_ID", "HOME", "PATH"].sort(),
      );
    });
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

  describe("compaction", () => {
    const MODEL = { providerID: "openrouter", id: "x/y", variant: "high" };
    const RECEIPT = { session_id: "ses_1", instance_id: "i", generation: 1, capsule_id: "c" };
    const briefing = (text = "[continuity] generation 1\nTask: x") =>
      ok(
        `${JSON.stringify({
          hookSpecificOutput: {
            hookEventName: "PostCompact",
            additionalContext: text,
            contextRecovery: RECEIPT,
          },
        })}\n`,
      );
    const compaction = (id: string, status: string, reason = "auto") => ({
      id,
      type: "compaction",
      status,
      reason,
      time: { created: 5 },
    });
    /** A session whose conversation the test edits. */
    const session = async (
      post: () => BridgeResult = briefing,
      info: Record<string, unknown> = { id: "ses_1" },
    ) => {
      const rows: unknown[] = [user("u1", 1), assistant(2, text("working"))];
      const h = await harness(
        {},
        ok(""),
        { context: async () => [...rows], get: async () => info },
        (subcommand) => (subcommand === "post-compact" ? post() : undefined),
      );
      const system = async (messages = 10) => {
        const request = {
          sessionID: "ses_1",
          system: [] as Array<{ text: string }>,
          messages: Array.from({ length: messages }),
        };
        await h.fire("session:context", request);
        return request.system.map((part) => part.text);
      };
      const hook = () =>
        h.fire("session:compaction", { sessionID: "ses_1", model: MODEL, system: [] });
      const started = (reason = "auto", inputID?: string) =>
        h.bus({
          id: "evt_c1",
          type: "session.compaction.started",
          data: { sessionID: "ses_1", reason, ...(inputID ? { inputID } : {}) },
        });
      const ended = (reason = "auto") =>
        h.bus({
          id: "evt_c1_end",
          type: "session.compaction.ended",
          data: { sessionID: "ses_1", reason, model: MODEL, text: "summary" },
        });
      const sent = (...names: string[]) =>
        h.calls.map((c) => c.subcommand).filter((name) => names.includes(name));
      return { h, rows, system, hook, started, ended, sent };
    };
    const BRIEFING = "[continuity] generation 1\nTask: x";

    test("an automatic one mid-turn: checkpoint, then one briefing until the turn ends", async () => {
      const s = await session();
      expect(await s.system()).toEqual([]);
      s.rows.push(compaction("msg_c1", "running"));
      await s.started();
      await s.hook();
      s.rows.splice(0, s.rows.length, compaction("msg_c1", "completed"));
      await s.ended();
      // The turn goes on without a prompt, and nothing is added to the conversation.
      expect(await s.system(2)).toEqual([BRIEFING]);
      expect(await s.system(4)).toEqual([BRIEFING]);
      expect(s.h.synthetic).toEqual([]);
      const mine = s.h.calls.filter((c) => c.subcommand !== "stop");
      expect(mine.map((c) => c.subcommand)).toEqual([
        "pre-compact",
        "post-compact",
        "context-recovered",
      ]);
      expect(mine[0]!.payload).toEqual({
        hook_event_name: "PreCompact",
        session_id: "ses_1",
        cwd: CWD,
        trigger: "auto",
        compaction_id: "msg_c1",
      });
      expect(mine[1]!.payload).toMatchObject({
        hook_event_name: "PostCompact",
        compaction_id: "msg_c1",
        model: "openrouter/x/y#high",
      });
      expect(mine[2]!.payload).toEqual({
        session_id: "ses_1",
        cwd: CWD,
        context_recovery: RECEIPT,
      });
      await s.h.bus({ type: "session.execution.succeeded", data: { sessionID: "ses_1" } });
      expect(await s.system(5)).toEqual([]);
    });

    test("a manual one names its own message, and its briefing waits for the next turn", async () => {
      const s = await session();
      await s.system();
      await s.started("manual", "msg_in");
      s.rows.splice(0, s.rows.length, compaction("msg_in", "completed", "manual"));
      await s.ended("manual");
      await s.h.bus({ type: "session.execution.succeeded", data: { sessionID: "ses_1" } });
      expect(s.sent("context-recovered")).toEqual([]);
      expect(await s.system(2)).toEqual([BRIEFING]);
      expect(s.h.calls.find((c) => c.subcommand === "post-compact")!.payload).toMatchObject({
        trigger: "manual",
        compaction_id: "msg_in",
      });
    });

    test("the next model call does not wait for a bus that lags", async () => {
      const s = await session();
      await s.system(10);
      s.rows.splice(0, s.rows.length, compaction("msg_c1", "completed"));
      expect(await s.system(2)).toEqual([BRIEFING]);
      // Late and repeated reports of the same compaction change nothing.
      await s.started();
      await s.ended();
      await s.ended();
      expect(await s.system(4)).toEqual([BRIEFING]);
      expect(s.sent("pre-compact", "post-compact", "context-recovered")).toEqual([
        "pre-compact",
        "post-compact",
        "context-recovered",
      ]);
    });

    test("a summary written ahead of time is not a compaction", async () => {
      const s = await session();
      await s.system();
      await s.hook();
      expect(await s.system()).toEqual([]);
      expect(s.h.calls).toEqual([]);
    });

    test("a runtime that hides its conversation still gets its checkpoint", async () => {
      const h = await harness();
      await h.fire("session:compaction", { sessionID: "ses_1", model: MODEL, system: [] });
      expect(h.calls).toEqual([
        {
          subcommand: "pre-compact",
          payload: {
            hook_event_name: "PreCompact",
            session_id: "ses_1",
            cwd: CWD,
            trigger: "auto",
            model: "openrouter/x/y#high",
          },
        },
      ]);
    });

    test("a failed one never completes recovery, and the next one starts afresh", async () => {
      const s = await session();
      await s.system();
      await s.started();
      s.rows.push(compaction("msg_c1", "failed"));
      await s.h.bus({
        type: "session.compaction.failed",
        data: { sessionID: "ses_1", reason: "auto", error: {} },
      });
      // Not even a stray report of its end.
      await s.ended();
      expect(await s.system()).toEqual([]);
      expect(s.sent("post-compact")).toEqual([]);
      s.rows.splice(0, s.rows.length, compaction("msg_c2", "completed"));
      expect(await s.system(2)).toEqual([BRIEFING]);
      const ids = s.h.calls.map((c) => [c.subcommand, c.payload.compaction_id]);
      expect(ids.slice(0, 3)).toEqual([
        ["pre-compact", "msg_c1"],
        ["pre-compact", "msg_c2"],
        ["post-compact", "msg_c2"],
      ]);
    });

    test("after a reload, only a compaction nobody has answered yet is recovered", async () => {
      const fresh = await session();
      fresh.rows.splice(0, fresh.rows.length, compaction("msg_c1", "completed"), user("u2", 6));
      expect(await fresh.system(2)).toEqual([BRIEFING]);
      // The instance before the reload saved the checkpoint.
      expect(fresh.sent("pre-compact", "post-compact")).toEqual(["post-compact"]);

      const settled = await session();
      settled.rows.splice(0, settled.rows.length, compaction("msg_c1", "completed"));
      settled.rows.push(assistant(7, text("after")));
      expect(await settled.system(3)).toEqual([]);
      expect(settled.h.calls).toEqual([]);
    });

    test("a recovery that fails is tried once more", async () => {
      let tries = 0;
      const s = await session(() => {
        tries += 1;
        return tries === 1 ? { ...ok(""), exitCode: 1 } : briefing();
      });
      await s.system();
      await s.started();
      s.rows.splice(0, s.rows.length, compaction("msg_c1", "completed"));
      await s.ended();
      expect(await s.system(2)).toEqual([BRIEFING]);
      expect(await s.system(3)).toEqual([BRIEFING]);
      expect(tries).toBe(2);
    });

    test("a briefing the prompt already brought is not given twice", async () => {
      const s = await session();
      await s.system();
      await s.started("manual");
      await s.ended("manual");
      s.h.respondTo("user-prompt-submit", ok(context("UserPromptSubmit", `${BRIEFING}\n\nritual`)));
      await s.h.fire("session:prompt", { sessionID: "ses_1", messageID: "m2", prompt: {} });
      expect(await s.system(2)).toEqual([`${BRIEFING}\n\nritual`]);
      expect(s.sent("context-recovered")).toEqual([]);
    });

    test("a child session gets a checkpoint but no briefing", async () => {
      const s = await session(briefing, { id: "ses_1", parentID: "ses_parent" });
      await s.system();
      await s.started();
      s.rows.splice(0, s.rows.length, compaction("msg_c1", "completed"));
      await s.ended();
      expect(await s.system(2)).toEqual([]);
      expect(s.h.calls.map((c) => c.subcommand)).toEqual(["pre-compact"]);
      expect(s.h.calls[0]!.payload).toMatchObject({
        agent_id: "ses_1",
        parent_session_id: "ses_parent",
      });
    });
  });

  describe("token counts", () => {
    const A = { providerID: "p", id: "a" };
    const B = { providerID: "p", id: "b" };
    const catalog = [
      { ...A, limit: { context: 1000 } },
      { ...B, limit: { context: 2000 } },
    ];
    const tokens = (input: number) => ({
      input,
      output: 5,
      reasoning: 1,
      cache: { read: 100, write: 10 },
    });
    type H = Awaited<ReturnType<typeof harness>>;
    const step = async (h: H, id: string, model: object, input: number, created: number) => {
      const data = { sessionID: "ses_1", assistantMessageID: id };
      await h.bus({ type: "session.step.started", created, data: { ...data, model } });
      const end = { type: "session.step.ended", created } as const;
      await h.bus({ ...end, data: { ...data, cost: 0.5, tokens: tokens(input) } });
    };
    const stop = async (h: H, created: number) => {
      await h.bus({
        type: "session.execution.succeeded",
        created,
        data: { sessionID: "ses_1" },
      });
      return h.calls.at(-1)!.payload;
    };

    test("stop reports the last step's context and the turn's sum, across a model switch", async () => {
      const h = await harness({}, ok(""), {}, undefined, { models: async () => catalog });
      await step(h, "m1", A, 10, 1);
      await step(h, "m2", B, 20, 2);
      // The same step reported again counts once.
      await step(h, "m2", B, 20, 2);
      const payload = await stop(h, 3);
      expect(payload).toMatchObject({
        context_window: { used_tokens: 136, context_window_size: 2000 },
        usage: {
          input_tokens: 30,
          output_tokens: 12,
          cache_read_tokens: 200,
          cache_write_tokens: 20,
        },
        cost_usd: 1,
        model: "p/b",
      });
      // The next turn starts from nothing.
      expect(await stop(h, 4)).not.toHaveProperty("context_window");
    });

    test("a turn end handled late leaves the newer turn's steps out", async () => {
      const h = await harness({}, ok(""), {}, undefined, { models: async () => catalog });
      await step(h, "m1", A, 10, 1);
      await step(h, "m2", A, 500, 5);
      expect((await stop(h, 2)).context_window).toEqual({
        used_tokens: 126,
        context_window_size: 1000,
      });
      expect((await stop(h, 6)).context_window).toMatchObject({ used_tokens: 616 });
    });

    test("the conversation fills in steps the bus reported before a reload", async () => {
      const row = { ...assistant(2, text("a")), id: "m1", model: A, tokens: tokens(10), cost: 0.5 };
      const h = await harness(
        {},
        ok(""),
        { context: async () => [user("u1", 1), row] },
        undefined,
        {
          models: async () => catalog,
        },
      );
      await step(h, "m1", A, 10, 2);
      expect(await stop(h, 3)).toMatchObject({
        turn_id: "u1",
        context_window: { used_tokens: 126, context_window_size: 1000 },
        cost_usd: 0.5,
      });
    });

    test("an unknown, unstated or unreadable limit is left out, never guessed", async () => {
      const unknown = await harness({}, ok(""), {}, undefined, {
        models: async () => [{ ...A, limit: { context: 0 } }],
      });
      await step(unknown, "m1", A, 10, 1);
      expect((await stop(unknown, 2)).context_window).toEqual({ used_tokens: 126 });

      let reads = 0;
      const failing = await harness({}, ok(""), {}, undefined, {
        models: async () => {
          reads += 1;
          if (reads === 1) throw new Error("catalog down");
          return catalog;
        },
      });
      await step(failing, "m1", A, 10, 1);
      expect((await stop(failing, 2)).context_window).toEqual({ used_tokens: 126 });
      expect(failing.logs.map((l) => l.event)).toContain("model_list_failure");
      // A failure is not remembered.
      await step(failing, "m2", A, 10, 3);
      expect((await stop(failing, 4)).context_window).toMatchObject({ context_window_size: 1000 });
    });

    test("a step without counts reports nothing", async () => {
      const h = await harness();
      await h.bus({ type: "session.step.ended", created: 1, data: { sessionID: "ses_1" } });
      const payload = await stop(h, 2);
      expect(payload).not.toHaveProperty("usage");
      expect(payload).not.toHaveProperty("context_window");
    });

    test("tool results and the checkpoint carry the latest step; a compaction resets it", async () => {
      const clock = { now: 10 };
      const h = await harness({}, ok(""), {}, undefined, {
        models: async () => catalog,
        now: () => clock.now,
      });
      const after = { tool: "read", sessionID: "ses_1", id: "c", input: {}, status: "completed" };
      await step(h, "m1", A, 10, 5);
      await h.fire("tool:execute.after", { ...after, result: "" });
      expect(h.calls.at(-1)!.payload.context_window).toMatchObject({ used_tokens: 126 });
      const data = { sessionID: "ses_1", reason: "auto" };
      await h.bus({ id: "evt_c", type: "session.compaction.started", data });
      expect(h.calls.at(-1)!.payload.context_window).toMatchObject({ used_tokens: 126 });
      await h.bus({ id: "evt_d", type: "session.compaction.ended", data });
      await h.fire("tool:execute.after", { ...after, result: "" });
      expect(h.calls.at(-1)!.payload).not.toHaveProperty("context_window");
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
    expect(h.calls[1]!.payload).toEqual({
      hook_event_name: "SubagentStop",
      session_id: "ses_parent",
      parent_session_id: "ses_parent",
      subagent_id: "ses_child",
      cwd: CWD,
      exit_status: "ok",
    });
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

  test("a prompt that waited behind a turn opens its own after that turn's stop", async () => {
    const h = await harness();
    const prompt = (messageID: string) =>
      h.fire("session:prompt", { sessionID: "ses_1", messageID, prompt: { text: messageID } });
    const delivered = (inboxID: string) =>
      h.bus({ type: "session.inbox.delivered", data: { sessionID: "ses_1", inboxID } });
    const ended = () =>
      h.bus({ type: "session.execution.succeeded", data: { sessionID: "ses_1" } });
    await h.bus({ type: "session.created", data: { sessionID: "ses_1" } });
    await prompt("m1");
    await delivered("m1");
    await prompt("m2");
    await ended();
    // OpenCode also delivers follow-ups that are not prompts.
    await delivered("synthetic");
    await delivered("m2");
    await ended();
    await prompt("m3");
    await delivered("m3");
    expect(h.calls.map((c) => [c.subcommand, c.payload.turn_id])).toEqual([
      ["session-start", undefined],
      ["user-prompt-submit", "m1"],
      ["user-prompt-submit", "m2"],
      ["stop", "m1"],
      ["prompt-delivered", "m2"],
      ["stop", "m2"],
      ["user-prompt-submit", "m3"],
    ]);
    expect(h.calls[4]!.payload).toMatchObject({ session_id: "ses_1", cwd: CWD, prompt: "m2" });
  });

  test("plugin_ready says which plugin build and OpenCode version loaded", async () => {
    const h = await harness();
    expect(h.logs.find((l) => l.event === "plugin_ready")!.detail).toMatchObject({
      plugin_hash: expect.stringMatching(/^[0-9a-f]{8}$/),
      opencode_version: "2.3.2",
      pid: process.pid,
      status_box_pilot: false,
    });
  });

  describe("status-box pilot", () => {
    const missed = ok(
      `${JSON.stringify({
        schema: "harnery-stop-check/v1",
        state: "evaluated",
        allow: false,
        rule: "status-box",
        missed: ["status-box"],
        reason: "Print the status box.",
      })}\n`,
    );
    const pilot = (
      check: BridgeResult | (() => Promise<BridgeResult>) = missed,
      rows: unknown[] = [user("u1", 1), assistant(2, text("The answer."))],
      info: Record<string, unknown> | null = { id: "ses_1" },
    ) =>
      harness(
        {},
        ok(""),
        {
          context: async () => rows,
          get: async () => {
            if (!info) throw new Error("gone");
            return info;
          },
        },
        (subcommand) =>
          subcommand === "stop-check" ? (typeof check === "function" ? check() : check) : undefined,
        { statusBoxPilot: true },
      );
    const IDLE = { sessionID: "ses_1", background: [] as unknown[] };

    test("asks once per prompt, and the recorded reply keeps the answer", async () => {
      const rows: unknown[] = [user("u1", 1), assistant(2, text("The answer."))];
      const h = await pilot(missed, rows);
      await h.fire("session:experimental.idle", IDLE);
      expect(h.synthetic).toHaveLength(1);
      expect(h.synthetic[0]!.text).toContain("Your answer stands");
      expect(h.synthetic[0]!.text).toContain("Print the status box.");
      expect(h.calls[0]!.payload).toMatchObject({
        hook_event_name: "Stop",
        last_assistant_message: "The answer.",
      });
      // The model ignored it or answered: either way the turn may end now.
      rows.push({ type: "synthetic", id: "x" }, assistant(4, text("box")));
      await h.fire("session:experimental.idle", IDLE);
      expect(h.synthetic).toHaveLength(1);
      await h.bus({ type: "session.execution.succeeded", data: { sessionID: "ses_1" } });
      expect(h.calls.at(-1)!.payload.last_assistant_message).toBe("The answer.\n\nbox");
    });

    test("lets the turn end when nothing is missing or the check is unclear", async () => {
      const line = (value: object) => ok(`${JSON.stringify(value)}\n`);
      const schema = "harnery-stop-check/v1";
      for (const answer of [
        line({ schema, state: "evaluated", allow: true, missed: [] }),
        line({ schema, state: "unavailable", allow: false, reason: "x" }),
        line({ allow: false, reason: "x" }),
        ok("noise"),
        { exitCode: null, stdout: "", stderr: "", timedOut: true },
        { ...missed, exitCode: 1 },
      ]) {
        const h = await pilot(answer);
        await h.fire("session:experimental.idle", IDLE);
        expect(h.synthetic).toEqual([]);
      }
      const broken = await pilot(async () => {
        throw new Error("no bridge");
      });
      await broken.fire("session:experimental.idle", IDLE);
      expect(broken.synthetic).toEqual([]);
    });

    test("leaves out children, background work, unreadable replies and unknown sessions", async () => {
      const cases: Array<[Awaited<ReturnType<typeof pilot>>, object]> = [
        [await pilot(missed, undefined, { id: "ses_1", parentID: "p" }), IDLE],
        [await pilot(missed, undefined, null), IDLE],
        [await pilot(), { sessionID: "ses_1", background: [{ kind: "shell" }] }],
        [await pilot(), { sessionID: "ses_1" }],
        [await pilot(missed, []), IDLE],
        [await pilot(missed, [user("u1", 1), assistant(2, { type: "tool" })]), IDLE],
      ];
      for (const [h, event] of cases) {
        await h.fire("session:experimental.idle", event);
        expect(h.calls).toEqual([]);
        expect(h.synthetic).toEqual([]);
      }
      const before = process.env.HARNERY_WORKFLOW_CHILD;
      process.env.HARNERY_WORKFLOW_CHILD = "1";
      try {
        const h = await pilot();
        await h.fire("session:experimental.idle", IDLE);
        expect(h.calls).toEqual([]);
      } finally {
        if (before === undefined) delete process.env.HARNERY_WORKFLOW_CHILD;
        else process.env.HARNERY_WORKFLOW_CHILD = before;
      }
    });

    test("a runtime without the hook still loads the plugin", async () => {
      const h = await harness({}, ok(""), {}, undefined, {
        statusBoxPilot: true,
        refuses: "experimental.idle",
      });
      expect(h.logs.map((l) => l.event)).toEqual(["status_box_pilot_unavailable", "plugin_ready"]);
    });
  });

  test("cleanup aborts the bus subscription and disposes every registration", async () => {
    const h = await harness();
    await h.cleanup();
    expect(h.disposed).toBe(7);
    expect(h.aborted).toBe(true);
  });

  describe("a server told to stop as its turn ends", () => {
    const ended = { type: "session.execution.succeeded", data: { sessionID: "ses_1" } };

    test("cleanup first finishes the hook that is running and the turn end behind it", async () => {
      const h = await harness({}, ok(""), {}, async (subcommand) => {
        if (subcommand === "session-start") await Bun.sleep(80);
        return undefined;
      });
      void h.bus({ type: "session.created", data: { sessionID: "ses_1" } });
      void h.bus(ended);
      await h.cleanup();
      expect(h.calls.map((call) => call.subcommand)).toEqual(["session-start", "stop"]);
      expect(h.logs.map((l) => l.event)).toEqual(["plugin_ready"]);
      expect(h.aborted).toBe(true);
    });

    test("an event from after cleanup began is left to the next plugin instance", async () => {
      const h = await harness({}, ok(""), {}, undefined, { now: () => 1_000 });
      const closing = h.cleanup();
      void h.bus({ ...ended, created: 1_001 });
      await closing;
      expect(h.calls).toEqual([]);
    });

    test("a hook that hangs holds cleanup for a limited time", async () => {
      const h = await harness({}, ok(""), {}, () => new Promise(() => undefined));
      void h.bus(ended);
      const began = performance.now();
      await h.cleanup();
      const waited = performance.now() - began;
      expect(waited).toBeGreaterThan(2_000);
      expect(waited).toBeLessThan(3_000);
      expect(h.logs.map((l) => l.event)).toEqual(["plugin_ready", "drain_timeout"]);
      expect(h.disposed).toBe(7);
    });

    // Windows has no process groups to signal.
    test.skipIf(process.platform === "win32")(
      "a signal to the server's process group does not end the hook it started",
      async () => {
        const root = mkdtempSync(join(tmpdir(), "harn-opencode-group-"));
        try {
          writeFileSync(
            join(root, "agent-hook"),
            '#!/bin/sh\ncat > payload\ntouch started\nsleep 0.4\nmv payload "$1"\n',
          );
          writeFileSync(
            join(root, "server.ts"),
            `import { createAgentHookBridge } from ${JSON.stringify(resolve(import.meta.dir, "../src/index.ts"))};
             await createAgentHookBridge({ schema: "s", agentHook: "./agent-hook", projectRoot: ${JSON.stringify(root)}, timeoutMs: 5000 })("stop", { session_id: "ses_1" });`,
          );
          const until = async (file: string): Promise<boolean> => {
            for (let i = 0; i < 200 && !existsSync(join(root, file)); i++) await Bun.sleep(20);
            return existsSync(join(root, file));
          };
          const server = spawn(process.execPath, [join(root, "server.ts")], {
            detached: true,
            stdio: "ignore",
          });
          const exited = new Promise((done) => server.once("exit", (_, signal) => done(signal)));
          expect(await until("started")).toBe(true);
          process.kill(-server.pid!, "SIGKILL");
          expect(await exited).toBe("SIGKILL");
          expect(await until("stop")).toBe(true);
        } finally {
          removeDir(root);
        }
      },
    );

    test.skipIf(process.platform === "win32")(
      "a hook that times out takes the processes it started with it",
      async () => {
        const root = mkdtempSync(join(tmpdir(), "harn-opencode-timeout-"));
        try {
          writeFileSync(join(root, "agent-hook"), "#!/bin/sh\n(sleep 1; touch survived) &\nwait\n");
          const bridge = createAgentHookBridge({
            schema: "s",
            agentHook: "./agent-hook",
            projectRoot: root,
            timeoutMs: 200,
          });
          expect(await bridge("stop", {})).toMatchObject({ exitCode: null, timedOut: true });
          await Bun.sleep(1_200);
          expect(existsSync(join(root, "survived"))).toBe(false);
        } finally {
          removeDir(root);
        }
      },
    );
  });
});

describe("the agent-hook bridge when its launcher cannot start", () => {
  const launch = (agentHook: string, projectRoot: string): Promise<BridgeResult> =>
    createAgentHookBridge({ schema: "s", agentHook, projectRoot, timeoutMs: 5_000 })("stop", {});

  test("a spawn that throws at once is a failed result, not a rejection", async () => {
    // Node and Bun both refuse a NUL byte in an argument before starting anything.
    // It is in the folder name, because Windows runs another file of that folder.
    expect(await launch("./bin\0/agent-hook", tmpdir())).toMatchObject({
      exitCode: null,
      timedOut: false,
      error: expect.stringContaining("null bytes"),
    });
  });

  test("a spawn that fails afterwards is a failed result", async () => {
    const root = mkdtempSync(join(tmpdir(), "harn-opencode-spawn-"));
    removeDir(root);
    expect(await launch("./agent-hook", root)).toMatchObject({
      exitCode: null,
      timedOut: false,
      error: expect.stringContaining("ENOENT"),
    });
  });
});

describe("pending turn ends", () => {
  const SECRET = "the reply nobody may store";
  const T0 = 1_800_000_000_000;
  /** Past the harness's hook timeout and the grace period. */
  const LATER = T0 + 60_000;
  const never = () => new Promise<BridgeResult>(() => undefined);
  const succeeded = { type: "session.execution.succeeded", data: { sessionID: "ses_1" } };
  const failed = {
    type: "session.execution.failed",
    data: { sessionID: "ses_1", error: { message: SECRET } },
  };

  const inDir = async (work: (dir: string) => Promise<void>): Promise<void> => {
    const root = mkdtempSync(join(tmpdir(), "harn-opencode-pending-"));
    try {
      await work(join(root, ".harnery", "debug", "opencode-pending"));
    } finally {
      removeDir(root);
    }
  };
  const start = (
    pendingDir: string,
    at: number,
    respond?: (subcommand: string) => BridgeResult | undefined | Promise<BridgeResult | undefined>,
  ) =>
    harness(
      {},
      ok(""),
      {
        get: async () => ({ id: "ses_1" }),
        context: async () => [user("u1", 1), assistant(2, text(SECRET))],
      },
      respond,
      { pendingDir, now: () => at },
    );
  const until = async (done: () => boolean): Promise<void> => {
    for (let i = 0; i < 200 && !done(); i++) await Bun.sleep(5);
    expect(done()).toBe(true);
  };
  const markers = (dir: string): string[] => (existsSync(dir) ? readdirSync(dir) : []);
  const unconfirmed = (h: Awaited<ReturnType<typeof start>>) =>
    h.logs.filter((l) => l.event === "turn_end_unconfirmed").map((l) => l.detail);

  for (const [subcommand, event] of [
    ["stop", succeeded],
    ["stop-failure", failed],
  ] as const) {
    test(`${subcommand}: one that never returned is reported once by a later setup`, () =>
      inDir(async (dir) => {
        const h = await start(dir, T0, (name) => (name === subcommand ? never() : undefined));
        await h.bus({ type: "session.created", data: { sessionID: "ses_1" } });
        await h.fire("session:prompt", {
          sessionID: "ses_1",
          messageID: "u1",
          prompt: { text: SECRET },
        });
        void h.bus(event);
        await until(() => h.calls.at(-1)?.subcommand === subcommand);

        expect(markers(dir)).toHaveLength(1);
        const stored = readFileSync(join(dir, markers(dir)[0]!), "utf8");
        expect(JSON.parse(stored)).toEqual({
          subcommand,
          session_id: "ses_1",
          turn_id: "u1",
          started_at: new Date(T0).toISOString(),
          pid: process.pid,
        });

        const second = await start(dir, LATER);
        expect(unconfirmed(second)).toEqual([
          {
            subcommand,
            session_id: "ses_1",
            turn_id: "u1",
            started_at: new Date(T0).toISOString(),
            started_ms: T0,
            pid: process.pid,
          },
        ]);
        expect(JSON.stringify(second.logs)).not.toContain(SECRET);
        expect(second.calls).toEqual([]);
        expect(markers(dir)).toEqual([]);
        expect(unconfirmed(await start(dir, LATER))).toEqual([]);
      }));
  }

  test("the marker is there before the hook starts and gone once it returns", () =>
    inDir(async (dir) => {
      const seen: number[] = [];
      const answers: Array<() => BridgeResult> = [
        () => ok(""),
        () => ({ exitCode: 1, stdout: "", stderr: "x", timedOut: false }),
        () => {
          throw new Error("no bridge");
        },
      ];
      for (const answer of answers) {
        const h = await start(dir, T0, () => {
          seen.push(markers(dir).length);
          return answer();
        });
        await h.bus(succeeded);
        expect(markers(dir)).toEqual([]);
      }
      expect(seen).toEqual([1, 1, 1]);
    }));

  test("a setup leaves one that may still be running, and files it did not write", () =>
    inDir(async (dir) => {
      const h = await start(dir, T0, never);
      void h.bus(succeeded);
      await until(() => markers(dir).length === 1);
      writeFileSync(join(dir, "notes.json"), "{}");
      const second = await start(dir, T0 + 5_000);
      expect(unconfirmed(second)).toEqual([]);
      expect(markers(dir)).toHaveLength(2);
      expect(unconfirmed(await start(dir, LATER))).toHaveLength(1);
      expect(markers(dir)).toEqual(["notes.json"]);
    }));

  test("one cut off while it was written is reported by its time alone", () =>
    inDir(async (dir) => {
      mkdirSync(dir, { recursive: true });
      const id = "00000000-0000-4000-8000-000000000000";
      for (const [at, body] of [
        [T0, '{"session_id":"ses'],
        [T0 + 1, "null"],
        // The clock was set back after this one.
        [LATER + 60_000, '{"session_id":7}'],
      ] as const) {
        writeFileSync(join(dir, `${at}-${id}.json`), body);
      }
      const found = unconfirmed(await start(dir, LATER));
      expect(found.map((detail) => detail?.started_ms).sort()).toEqual([
        T0,
        T0 + 1,
        LATER + 60_000,
      ]);
      expect(found.map((detail) => detail?.session_id)).toEqual([undefined, undefined, undefined]);
      expect(markers(dir)).toEqual([]);
    }));

  test("cleanup keeps the marker of a hook it stopped waiting for, until that hook returns", () =>
    inDir(async (dir) => {
      let finish: (result: BridgeResult) => void = () => undefined;
      const h = await start(dir, T0, () => new Promise<BridgeResult>((done) => (finish = done)));
      void h.bus(succeeded);
      await h.cleanup();
      expect(h.aborted).toBe(true);
      expect(h.logs.map((l) => l.event)).toContain("drain_timeout");
      expect(markers(dir)).toHaveLength(1);
      finish(ok(""));
      await until(() => markers(dir).length === 0);
    }));

  test("cleanup that waited for the hook leaves no marker", () =>
    inDir(async (dir) => {
      const h = await start(dir, T0, async () => {
        await Bun.sleep(60);
        return undefined;
      });
      void h.bus(succeeded);
      await h.cleanup();
      expect(h.calls.map((call) => call.subcommand)).toEqual(["stop"]);
      expect(markers(dir)).toEqual([]);
    }));

  test("a child session's end is not marked", () =>
    inDir(async (dir) => {
      const h = await start(dir, T0);
      await h.bus({ type: "session.created", data: { sessionID: "ses_1", parentID: "p" } });
      await h.bus(succeeded);
      expect(h.calls.at(-1)!.subcommand).toBe("sub-agent-stop");
      expect(existsSync(dir)).toBe(false);
    }));

  test("a marker that cannot be written is logged and the turn end is still sent", () =>
    inDir(async (dir) => {
      mkdirSync(join(dir, ".."), { recursive: true });
      writeFileSync(dir, "a file where the directory belongs");
      const h = await start(dir, T0);
      await h.bus(succeeded);
      expect(h.calls.map((call) => call.subcommand)).toEqual(["stop"]);
      expect(h.logs.map((l) => l.event)).toEqual(["plugin_ready", "pending_marker_failure"]);
    }));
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
  respond?: (
    subcommand: string,
    payload: HookPayload,
  ) => BridgeResult | undefined | Promise<BridgeResult | undefined>,
  options: {
    now?: () => number;
    statusBoxPilot?: boolean;
    models?: () => Promise<unknown>;
    /** A hook name this runtime refuses. */
    refuses?: string;
    /** Where pending turn ends are marked. None by default. */
    pendingDir?: string;
  } = {},
): Promise<{
  tools: { list: () => Promise<unknown> };
  hooks: Map<string, Handler>;
  calls: Array<{ subcommand: string; payload: HookPayload }>;
  logs: Array<{ event: string; detail?: Record<string, unknown> }>;
  synthetic: Array<{ sessionID: string; text: string; description?: string }>;
  /** Answer one subcommand differently from now on. */
  respondTo(subcommand: string, result: BridgeResult): void;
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
  const overrides = new Map<string, BridgeResult>();
  const state = { disposed: 0, aborted: false };
  const bridge: Bridge = async (subcommand, payload) => {
    calls.push({ subcommand, payload });
    const override = overrides.get(subcommand);
    return override ?? (await respond?.(subcommand, payload)) ?? responses[subcommand] ?? fallback;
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
    if (name === options.refuses) throw new Error(`unknown hook ${name}`);
    hooks.set(`${domain}:${name}`, callback);
    return {
      dispose: async () => {
        state.disposed += 1;
      },
    };
  };
  const ctx = {
    app: { name: "opencode", version: "2.3.2" },
    location: { directory: CWD },
    ...(options.models ? { model: { list: options.models } } : {}),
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
    pendingDir: options.pendingDir ?? null,
    config: {
      schema: "s",
      agentHook: "agent-hook",
      projectRoot: CWD,
      timeoutMs: 100,
      ...(options.statusBoxPilot ? { statusBoxPilot: true } : {}),
    },
    ...(options.now ? { now: options.now } : {}),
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
    respondTo: (subcommand, result) => void overrides.set(subcommand, result),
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
