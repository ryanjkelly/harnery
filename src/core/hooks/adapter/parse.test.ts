import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { ADAPTER_SPECS } from "./events.ts";
import { normalizeEventName, parsePayload, unwrapToolProxy } from "./parse.ts";

describe("parsePayload session ids", () => {
  test("normalizes Cursor Glass bc- ids in parsed and owner-resolution fields", () => {
    const payload = parsePayload(
      JSON.stringify({
        session_id: "bc-session-one",
        conversation_id: "bc-session-one",
        parent_session_id: "bc-parent-one",
      }),
      "cursor",
    );

    expect(payload).toMatchObject({
      session_id: "session-one",
      conversation_id: "session-one",
      parent_session_id: "parent-one",
      raw: {
        session_id: "session-one",
        conversation_id: "session-one",
        parent_session_id: "parent-one",
      },
    });
  });

  test("classifies Cursor local and cloud execution surfaces without retaining mode text", () => {
    const local = parsePayload(
      JSON.stringify({ session_id: "local-session", is_background_agent: false }),
      "cursor",
    );
    const cloud = parsePayload(JSON.stringify({ conversation_id: "bc-cloud-session" }), "cursor");

    expect(local).toMatchObject({ session_id: "local-session", cursor_mode: "local" });
    expect(cloud).toMatchObject({ conversation_id: "cloud-session", cursor_mode: "cloud" });
  });

  test("does not rewrite bc- ids from other adapters", () => {
    const payload = parsePayload(
      JSON.stringify({ session_id: "bc-session-one", conversation_id: "bc-session-one" }),
      "claude-code",
    );

    expect(payload).toMatchObject({
      session_id: "bc-session-one",
      conversation_id: "bc-session-one",
      raw: { session_id: "bc-session-one", conversation_id: "bc-session-one" },
    });
  });
});

describe("Cursor shell hook payloads", () => {
  test("normalizes shell fallbacks into pairable tool payloads", () => {
    const before = parsePayload(
      JSON.stringify({
        conversation_id: "cursor-session",
        generation_id: "cursor-turn",
        hook_event_name: "beforeShellExecution",
        command: "harn agents status --end-turn",
      }),
      "cursor",
    );
    const after = parsePayload(
      JSON.stringify({
        conversation_id: "cursor-session",
        generation_id: "cursor-turn",
        hook_event_name: "afterShellExecution",
        command: "harn agents status --end-turn",
        output: "ok",
      }),
      "cursor",
    );

    expect(before).toMatchObject({
      turn_id: "cursor-turn",
      tool_name: "Shell",
      tool_input: { command: "harn agents status --end-turn" },
    });
    expect(after).toMatchObject({
      turn_id: "cursor-turn",
      tool_name: "Shell",
      tool_input: { command: "harn agents status --end-turn" },
      tool_response: "ok",
    });
    expect(normalizeEventName("after-shell-execution")).toEqual({
      event_type: "tool.completed",
      intra_turn: true,
    });
  });

  test("parses stringified generic tool input", () => {
    expect(
      parsePayload(
        JSON.stringify({ tool_name: "Shell", tool_input: '{"command":"harn doctor"}' }),
        "cursor",
      ),
    ).toMatchObject({ tool_input: { command: "harn doctor" } });
  });

  test("preserves PreToolUse agent_message for the display latch", () => {
    expect(
      parsePayload(
        JSON.stringify({
          hook_event_name: "preToolUse",
          agent_message: "```\nAgent Maya - Auth refactor\n```",
        }),
        "cursor",
      ),
    ).toMatchObject({ agent_message: "```\nAgent Maya - Auth refactor\n```" });
  });
});

describe("Codex PermissionRequest contract fixture", () => {
  test("normalizes verified adapter evidence to wait.started", () => {
    const raw = readFileSync(
      join(import.meta.dir, "../../../../tests/fixtures/adapters/codex/permission-request.json"),
      "utf8",
    );
    const payload = parsePayload(raw, "codex");

    expect(payload).toMatchObject({
      hook_event_name: "PermissionRequest",
      session_id: "019ff6e8-ba69-71e2-9d5f-3ae7a4bd918a",
      turn_id: "turn-7d0f4f9c",
      tool_name: "shell_command",
      tool_input: {
        description: "Inspect the working tree outside the sandbox",
      },
    });
    expect(normalizeEventName("permission-request")).toEqual({
      event_type: "wait.started",
      intra_turn: true,
    });
  });
});

describe("installed adapter events", () => {
  test("every installed hook is canonical or an explicit evidence-only boundary", () => {
    for (const [adapter, spec] of Object.entries(ADAPTER_SPECS)) {
      for (const event of spec.events) {
        if (event.subcommand === "after-agent-response") {
          expect(adapter).toBe("cursor");
          expect(normalizeEventName(event.subcommand)).toBeNull();
          continue;
        }
        expect(
          normalizeEventName(event.subcommand),
          `${adapter}:${event.settingsKey}`,
        ).not.toBeNull();
      }
    }
  });
});

describe("parsePayload effort", () => {
  test("plucks CC's effort.level object", () => {
    const payload = parsePayload(
      JSON.stringify({ session_id: "s", effort: { level: "xhigh" } }),
      "claude-code",
    );
    expect(payload?.effort).toBe("xhigh");
  });

  test("tolerates a flattened effort string", () => {
    const payload = parsePayload(JSON.stringify({ session_id: "s", effort: "low" }), "claude-code");
    expect(payload?.effort).toBe("low");
  });

  test("leaves effort undefined when absent or malformed", () => {
    expect(
      parsePayload(JSON.stringify({ session_id: "s" }), "claude-code")?.effort,
    ).toBeUndefined();
    expect(
      parsePayload(JSON.stringify({ session_id: "s", effort: { level: 3 } }), "claude-code")
        ?.effort,
    ).toBeUndefined();
    expect(
      parsePayload(JSON.stringify({ session_id: "s", effort: [] }), "claude-code")?.effort,
    ).toBeUndefined();
  });
});

describe("parsePayload antigravity", () => {
  test("normalizes camelCase protojson fields and expands leading tilde in transcriptPath", () => {
    const payload = parsePayload(
      JSON.stringify({
        hookEventName: "PreInvocation",
        conversationId: "conv-123",
        workspacePaths: ["/workspace/app"],
        transcriptPath: "~/.gemini/antigravity/brain/conv-123/transcript.jsonl",
        modelName: "gemini-4-neon",
        lastUserInput: "Fix the failing test",
        invocationNum: 1,
      }),
      "antigravity",
    );
    expect(payload).toMatchObject({
      hook_event_name: "PreInvocation",
      session_id: "conv-123",
      conversation_id: "conv-123",
      cwd: "/workspace/app",
      transcript_path: join(homedir(), ".gemini/antigravity/brain/conv-123/transcript.jsonl"),
      model: "gemini-4-neon",
      prompt: "Fix the failing test",
    });
    expect(payload?.raw.session_id).toBe("conv-123");
    expect(payload?.raw.invocationNum).toBe(1);
  });

  test("reports OpenCode's per-thread T3 tools under the canonical MCP name", () => {
    const name = (tool: string, adapter: "opencode" | "claude-code" = "opencode") =>
      parsePayload(JSON.stringify({ session_id: "ses_1", tool_name: tool }), adapter)?.tool_name;
    expect(name("T3-code-666ff6ccaa5b3c07_t3_thread_update")).toBe(
      "mcp__t3-code__t3_thread_update",
    );
    expect(name("t3-code-666ff6ccaa5b3c07_schedule_task")).toBe("mcp__t3-code__schedule_task");
    expect(name("T3-Code-666FF6CCAA5B3C07_t3_thread_update")).toBe(
      "mcp__t3-code__t3_thread_update",
    );
    expect(name("Execute")).toBe("Execute");
    expect(name("T3-code-notes_search")).toBe("T3-code-notes_search");
    expect(name("T3-code-666ff6ccaa5b3c07_t3_thread_update", "claude-code")).toBe(
      "T3-code-666ff6ccaa5b3c07_t3_thread_update",
    );
  });

  test("keeps which OpenCode thread server a T3 tool was called on", () => {
    const parsed = (tool: string, input?: unknown, adapter: "opencode" | "codex" = "opencode") =>
      parsePayload(
        JSON.stringify({ session_id: "ses_1", tool_name: tool, tool_input: input }),
        adapter,
      );
    expect(parsed("T3-code-666FF6CCAA5B3C07_t3_thread_update")?.tool_server).toBe(
      "t3-code-666ff6ccaa5b3c07",
    );
    const proxied = parsed("t3-code-666ff6ccaa5b3c07_tool_call", {
      name: "t3_thread_update",
      arguments: { action: "rename", title: "x" },
    });
    expect(proxied?.tool_name).toBe("mcp__t3-code__t3_thread_update");
    expect(proxied?.tool_server).toBe("t3-code-666ff6ccaa5b3c07");
    expect(parsed("Execute")).not.toHaveProperty("tool_server");
    expect(parsed("mcp__t3_code__t3_thread_update", {}, "codex")).not.toHaveProperty("tool_server");
  });

  test("normalizes Antigravity tool names and arguments to canonical Harnery shapes", () => {
    const shell = parsePayload(
      JSON.stringify({
        hookEventName: "PreToolUse",
        conversationId: "conv-1",
        cwd: "/repo",
        toolCall: { id: "tc-1", name: "run_command", args: { CommandLine: "bun test" } },
      }),
      "antigravity",
    );
    expect(shell).toMatchObject({
      tool_name: "Bash",
      tool_use_id: "tc-1",
      tool_input: { CommandLine: "bun test", command: "bun test" },
    });

    const write = parsePayload(
      JSON.stringify({
        hookEventName: "PreToolUse",
        conversationId: "conv-1",
        toolCall: { id: "tc-2", name: "write_file", args: { Path: "/repo/a.ts", Content: "hi" } },
      }),
      "antigravity",
    );
    expect(write).toMatchObject({
      tool_name: "Write",
      tool_use_id: "tc-2",
      tool_input: { Path: "/repo/a.ts", Content: "hi", file_path: "/repo/a.ts", content: "hi" },
    });

    const edit = parsePayload(
      JSON.stringify({
        hookEventName: "PreToolUse",
        conversationId: "conv-1",
        toolCall: {
          id: "tc-3",
          name: "edit_file",
          args: { Path: "/repo/a.ts", Target: "old", Replacement: "new" },
        },
      }),
      "antigravity",
    );
    expect(edit).toMatchObject({
      tool_name: "Edit",
      tool_input: { file_path: "/repo/a.ts", old_string: "old", new_string: "new" },
    });

    const read = parsePayload(
      JSON.stringify({
        hookEventName: "PostToolUse",
        conversationId: "conv-1",
        toolCall: { id: "tc-4", name: "read_file", args: { Path: "/repo/a.ts" } },
        error: "permission denied",
      }),
      "antigravity",
    );
    expect(read).toMatchObject({
      tool_name: "Read",
      tool_input: { file_path: "/repo/a.ts" },
      tool_response: "permission denied",
    });
  });

  test("maps Stop continuationActive and terminationReason", () => {
    const stop = parsePayload(
      JSON.stringify({
        hookEventName: "Stop",
        conversationId: "conv-1",
        continuationActive: true,
        terminationReason: "NO_TOOL_CALL",
      }),
      "antigravity",
    );
    expect(stop?.stop_hook_active).toBe(true);
    expect(stop?.reason).toBe("NO_TOOL_CALL");
  });

  test("derives effort from Antigravity modelName suffixes when effort is absent", () => {
    const high = parsePayload(
      JSON.stringify({
        hookEventName: "PreToolUse",
        conversationId: "conv-1",
        modelName: "gemini-4-neon-high",
      }),
      "antigravity",
    );
    expect(high?.effort).toBe("high");

    const xhigh = parsePayload(
      JSON.stringify({
        hookEventName: "PreToolUse",
        conversationId: "conv-1",
        modelName: "gemini-4-neon-xhigh",
      }),
      "antigravity",
    );
    expect(xhigh?.effort).toBe("xhigh");

    const plain = parsePayload(
      JSON.stringify({
        hookEventName: "PreToolUse",
        conversationId: "conv-1",
        modelName: "gemini-4-neon",
      }),
      "antigravity",
    );
    expect(plain?.effort).toBeUndefined();
  });
});

describe("MCP tool proxies", () => {
  const rename = { action: "rename", title: "Agent Damon - Prep" };

  test("Antigravity's T3 tool_call proxy reports the tool it runs", () => {
    const parsed = parsePayload(
      JSON.stringify({
        hookEventName: "PostToolUse",
        conversationId: "conv-1",
        toolCall: {
          id: "tc-1",
          name: "mcp_t3-code_tool_call",
          args: { name: "t3_thread_update", arguments: rename },
        },
      }),
      "antigravity",
    );
    expect(parsed).toMatchObject({ tool_name: "mcp_t3-code_t3_thread_update", tool_input: rename });
  });

  test("call_mcp_tool unwraps, including a nested T3 tool_call with string arguments", () => {
    const parsed = parsePayload(
      JSON.stringify({
        hookEventName: "PreToolUse",
        conversationId: "conv-1",
        toolCall: {
          id: "tc-2",
          name: "call_mcp_tool",
          args: {
            ServerName: "t3-code",
            ToolName: "tool_call",
            Arguments: JSON.stringify({ name: "t3_thread_update", arguments: rename }),
          },
        },
      }),
      "antigravity",
    );
    expect(parsed).toMatchObject({ tool_name: "mcp_t3-code_t3_thread_update", tool_input: rename });
    expect(
      unwrapToolProxy("call_mcp_tool", {
        ServerName: "t3-code",
        ToolName: "delegate_task",
        Arguments: { task: "x" },
      }),
    ).toEqual({ toolName: "mcp_t3-code_delegate_task", toolInput: { task: "x" } });
  });

  test("other adapters' T3 proxy prefixes and dotted inner names unwrap", () => {
    expect(
      unwrapToolProxy("mcp__t3-code__tool_call", { name: "t3-code.t3_thread_read", arguments: {} }),
    ).toEqual({ toolName: "mcp__t3-code__t3_thread_read", toolInput: {} });
    expect(unwrapToolProxy("mcp__t3_code__tool_call", { name: "t3_thread_update" })).toEqual({
      toolName: "mcp__t3_code__t3_thread_update",
      toolInput: {},
    });
  });

  test("anything that is not a parseable proxy passes through unchanged", () => {
    expect(unwrapToolProxy("Bash", { command: "ls" })).toEqual({
      toolName: "Bash",
      toolInput: { command: "ls" },
    });
    expect(unwrapToolProxy("mcp_t3-code_tool_call", { arguments: {} })).toEqual({
      toolName: "mcp_t3-code_tool_call",
      toolInput: { arguments: {} },
    });
    expect(unwrapToolProxy("call_mcp_tool", "not json")).toEqual({
      toolName: "call_mcp_tool",
      toolInput: "not json",
    });
  });
});
