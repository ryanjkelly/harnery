import { describe, expect, test } from "bun:test";
import { sessionNameDisplayBlock } from "../../session-name-display.ts";
import { titleNoteFor } from "../registry.ts";
import type { CompletedToolCall, TitleSurfaceContext } from "../types.ts";
import {
  isT3ThreadUpdateTool,
  T3_DELEGATED_THREAD_PREFIX,
  T3_SUBAGENT_THREAD_PREFIX,
  t3CodeSurface,
  t3OpenCodeServerName,
} from "./t3-code.ts";

const THREAD = "946f87f7-79bf-437b-8651-cc7fb936ab41";
const TITLE = "Agent Orion - T3 thread title API";
const CC_TOOL = "mcp__t3-code__t3_thread_update";
const CODEX_TOOL = "mcp__t3_code__t3_thread_update";
const ANTIGRAVITY_TOOL = "mcp_t3-code_t3_thread_update";

const claude: TitleSurfaceContext = { adapter: "claude-code", env: { T3CODE_THREAD_ID: THREAD } };
const codex: TitleSurfaceContext = { adapter: "codex", env: { T3CODE_THREAD_ID: THREAD } };
const antigravity: TitleSurfaceContext = {
  adapter: "antigravity",
  env: { T3CODE_THREAD_ID: THREAD },
};

const ccResultText = JSON.stringify({
  threadId: THREAD,
  action: "rename",
  commandId: "cmd-1",
  sequence: 1173215,
  title: TITLE,
  titleRegeneration: null,
  linkedPullRequest: null,
  updatedAt: "2026-11-13T23:44:29.897Z",
});

function codexEnvelope(title: string, isError = false) {
  const body = { threadId: THREAD, action: "rename", title };
  return {
    content: [{ type: "text", text: JSON.stringify(body) }],
    structuredContent: body,
    isError,
  };
}

function done(toolName: string, input: unknown, response: unknown): CompletedToolCall {
  return { toolName, toolInput: input, toolResponse: response };
}

describe("detect", () => {
  test("matches Claude Code, Codex, and Antigravity with a T3 thread id", () => {
    expect(t3CodeSurface.detect(claude)).toBe(true);
    expect(t3CodeSurface.detect(codex)).toBe(true);
    expect(t3CodeSurface.detect(antigravity)).toBe(true);
  });
  test("prefers the stored client thread id", () => {
    expect(t3CodeSurface.detect({ adapter: "codex", env: {}, clientThreadId: THREAD })).toBe(true);
    expect(
      t3CodeSurface.clientThreadId?.({
        adapter: "codex",
        env: { T3CODE_THREAD_ID: "other" },
        clientThreadId: THREAD,
      }),
    ).toBe(THREAD);
  });
  test("excludes delegated child threads", () => {
    const child = {
      adapter: "codex" as const,
      env: { T3CODE_THREAD_ID: `${T3_DELEGATED_THREAD_PREFIX}abc` },
    };
    expect(t3CodeSurface.detect(child)).toBe(false);
    expect(t3CodeSurface.clientThreadId?.(child)).toBeUndefined();
  });
  test("excludes other adapters and missing ids", () => {
    expect(t3CodeSurface.detect({ adapter: "cursor", env: { T3CODE_THREAD_ID: THREAD } })).toBe(
      false,
    );
    expect(t3CodeSurface.detect({ adapter: "opencode", env: { T3CODE_THREAD_ID: THREAD } })).toBe(
      false,
    );
    expect(t3CodeSurface.detect({ adapter: null, env: { T3CODE_THREAD_ID: THREAD } })).toBe(false);
    expect(t3CodeSurface.detect({ adapter: "claude-code", env: {} })).toBe(false);
    expect(t3CodeSurface.detect({ adapter: "claude-code", env: { T3CODE_THREAD_ID: "" } })).toBe(
      false,
    );
  });
});

describe("tool name", () => {
  test("matches Claude Code, Codex, and Antigravity spellings only", () => {
    expect(isT3ThreadUpdateTool(CC_TOOL)).toBe(true);
    expect(isT3ThreadUpdateTool(CODEX_TOOL)).toBe(true);
    expect(isT3ThreadUpdateTool(ANTIGRAVITY_TOOL)).toBe(true);
    expect(isT3ThreadUpdateTool("mcp__t3-code__t3_thread_read")).toBe(false);
    expect(isT3ThreadUpdateTool("mcp_t3-code_t3_thread_read")).toBe(false);
    expect(isT3ThreadUpdateTool("t3_thread_update")).toBe(false);
    expect(isT3ThreadUpdateTool(undefined)).toBe(false);
  });
});

describe("wording", () => {
  test("Claude Code instruction names the tool, ToolSearch, and the fallback block", () => {
    const text = t3CodeSurface.instruction(TITLE, claude);
    expect(text).toContain(`\n${TITLE}\n`);
    expect(text).toContain("t3_thread_update");
    expect(text).toContain('action: "rename"');
    expect(text).toContain(CC_TOOL);
    expect(text).toContain("select:mcp__t3-code__t3_thread_update");
    expect(text).toContain(sessionNameDisplayBlock(TITLE));
    expect(text).toContain("regenerate_title");
    expect(text).toContain("threadId");
  });
  test("Codex instruction uses its tool name and omits ToolSearch", () => {
    const text = t3CodeSurface.instruction(TITLE, codex);
    expect(text).toContain(CODEX_TOOL);
    expect(text).not.toContain("ToolSearch");
    expect(text).toContain(sessionNameDisplayBlock(TITLE));
  });
  test("Antigravity instruction uses its tool name and confirms response-less PostToolUse", () => {
    const text = t3CodeSurface.instruction(TITLE, antigravity);
    expect(text).toContain(ANTIGRAVITY_TOOL);
    expect(text).not.toContain("ToolSearch");
    expect(
      t3CodeSurface.confirmFromTool?.(
        done(ANTIGRAVITY_TOOL, { action: "rename", title: TITLE }, undefined),
        [TITLE],
        antigravity,
      ),
    ).toBe(TITLE);
    expect(
      t3CodeSurface.failedAttempt?.(
        done(ANTIGRAVITY_TOOL, { action: "rename", title: TITLE }, undefined),
        antigravity,
      ),
    ).toBe(false);
    expect(
      t3CodeSurface.failedAttempt?.(
        done(ANTIGRAVITY_TOOL, { action: "rename", title: TITLE }, "rpc failed"),
        antigravity,
      ),
    ).toBe(true);
  });
  test("reminder is idempotent and carries the title", () => {
    const text = t3CodeSurface.reminder(TITLE, claude);
    expect(text).toContain(`\n${TITLE}\n`);
    expect(text).toContain("do nothing");
  });
});

describe("allowsWhilePending", () => {
  const allows = (toolName: string, input: unknown, ctx = claude) =>
    t3CodeSurface.allowsWhilePending?.({ toolName, toolInput: input }, [TITLE], ctx);

  test("allows the ToolSearch that loads the tool", () => {
    expect(allows("ToolSearch", { query: "select:mcp__t3-code__t3_thread_update" })).toBe(true);
    expect(allows("ToolSearch", { query: "select:Bash" })).toBe(false);
  });
  test("allows T3's own tool_search when it looks up the rename tool", () => {
    expect(allows("mcp_t3-code_tool_search", { query: "t3_thread_update" })).toBe(true);
    expect(allows("mcp__t3-code__tool_search", { query: "t3_thread_update" })).toBe(true);
    expect(allows("mcp_t3-code_tool_search", { query: "delegate_task" })).toBe(false);
  });
  test("allows the exact rename on this thread", () => {
    expect(allows(CC_TOOL, { action: "rename", title: TITLE })).toBe(true);
    expect(allows(CODEX_TOOL, { action: "rename", title: TITLE, threadId: "" }, codex)).toBe(true);
    expect(allows(CC_TOOL, { action: "rename", title: TITLE, threadId: THREAD })).toBe(true);
  });
  test("refuses a wrong title, regenerate_title, another thread, or another tool", () => {
    expect(allows(CC_TOOL, { action: "rename", title: "Something else" })).toBe(false);
    expect(allows(CC_TOOL, { action: "regenerate_title" })).toBe(false);
    expect(allows(CC_TOOL, { action: "rename", title: TITLE, threadId: "other" })).toBe(false);
    expect(allows("Bash", { command: "ls" })).toBe(false);
  });
});

describe("confirmFromTool", () => {
  const confirm = (call: CompletedToolCall, ctx = claude) =>
    t3CodeSurface.confirmFromTool?.(call, [TITLE], ctx) ?? null;
  const input = { action: "rename", title: TITLE };

  test("confirms the Claude Code string and object result shapes", () => {
    expect(confirm(done(CC_TOOL, input, ccResultText))).toBe(TITLE);
    expect(confirm(done(CC_TOOL, input, JSON.parse(ccResultText)))).toBe(TITLE);
    expect(confirm(done(CC_TOOL, input, [{ type: "text", text: ccResultText }]))).toBe(TITLE);
  });
  test("confirms the Codex MCP envelope", () => {
    expect(confirm(done(CODEX_TOOL, input, codexEnvelope(TITLE)), codex)).toBe(TITLE);
    expect(confirm(done(CODEX_TOOL, input, JSON.stringify(codexEnvelope(TITLE))), codex)).toBe(
      TITLE,
    );
  });
  test("confirms against a stored thread id with no env", () => {
    const stored = { adapter: "codex" as const, env: {}, clientThreadId: THREAD };
    expect(
      confirm(done(CODEX_TOOL, { ...input, threadId: THREAD }, codexEnvelope(TITLE)), stored),
    ).toBe(TITLE);
  });
  test("rejects a wrong title, regenerate_title, another thread, and an error", () => {
    const wrong = { action: "rename", title: "Other" };
    expect(
      confirm(done(CC_TOOL, wrong, JSON.stringify({ action: "rename", title: "Other" }))),
    ).toBeNull();
    expect(
      confirm(done(CC_TOOL, input, JSON.stringify({ action: "rename", title: "Other" }))),
    ).toBeNull();
    expect(
      confirm(
        done(
          CC_TOOL,
          { action: "regenerate_title" },
          JSON.stringify({ action: "regenerate_title", title: TITLE }),
        ),
      ),
    ).toBeNull();
    expect(confirm(done(CC_TOOL, { ...input, threadId: "other" }, ccResultText))).toBeNull();
    expect(confirm(done(CODEX_TOOL, input, codexEnvelope(TITLE, true)), codex)).toBeNull();
    expect(confirm(done("Bash", input, ccResultText))).toBeNull();
  });
  test("survives cyclic responses", () => {
    const cyclic: Record<string, unknown> = { a: 1 };
    cyclic.self = cyclic;
    expect(confirm(done(CC_TOOL, input, cyclic))).toBeNull();
  });
});

describe("failedAttempt", () => {
  const input = { action: "rename", title: TITLE };
  test("true for an errored or titleless rename", () => {
    expect(
      t3CodeSurface.failedAttempt?.(done(CODEX_TOOL, input, codexEnvelope(TITLE, true)), codex),
    ).toBe(true);
    expect(
      t3CodeSurface.failedAttempt?.(done(CC_TOOL, input, "Error: tool unavailable"), claude),
    ).toBe(true);
    expect(
      t3CodeSurface.failedAttempt?.(
        done(CC_TOOL, input, { action: "rename", title: "Other" }),
        claude,
      ),
    ).toBe(true);
  });
  test("false for a successful rename and for unrelated calls", () => {
    expect(t3CodeSurface.failedAttempt?.(done(CC_TOOL, input, ccResultText), claude)).toBe(false);
    expect(
      t3CodeSurface.failedAttempt?.(done(CODEX_TOOL, input, codexEnvelope(TITLE)), codex),
    ).toBe(false);
    expect(t3CodeSurface.failedAttempt?.(done("Bash", input, "boom"), claude)).toBe(false);
    expect(
      t3CodeSurface.failedAttempt?.(done(CC_TOOL, { action: "regenerate_title" }, "boom"), claude),
    ).toBe(false);
  });
});

describe("done request", () => {
  const DONE = `[DONE] ${TITLE}`;
  const CC_READ = "mcp__t3-code__t3_thread_read";
  const CODEX_READ = "mcp__t3_code__t3_thread_read";
  const OWN = "[DONE] My own title";
  const stored: TitleSurfaceContext = { adapter: "claude-code", env: {}, clientThreadId: "T" };
  const allows = (toolName: string, input: unknown, accepted = [DONE], ctx = claude) =>
    t3CodeSurface.allowsWhilePending?.({ toolName, toolInput: input }, accepted, ctx);
  const confirm = (call: CompletedToolCall, accepted = [DONE], ctx = claude) =>
    t3CodeSurface.confirmFromTool?.(call, accepted, ctx) ?? null;

  test("the start instruction is unchanged by the done variant", () => {
    const text = t3CodeSurface.instruction(TITLE, claude);
    expect(text).not.toContain("t3_thread_read");
    expect(text).toContain("leave the thread title alone");
  });
  test("the done instruction reads the current title, then prefixes it", () => {
    const text = t3CodeSurface.instruction("[DONE] Agent A - x", stored);
    const read = text.indexOf(
      '`t3_thread_read` with `threadId: "T"`, `limit: 1` and `maxCharsPerItem: 1`',
    );
    const update = text.indexOf('`t3_thread_update` with `action: "rename"`');
    expect(read).toBeGreaterThan(0);
    expect(update).toBeGreaterThan(read);
    expect(text).toContain("`thread.title`");
    expect(text).toContain("already starts with `[DONE] `, pass it unchanged");
    expect(text).toContain("the current title is `Agent A - x`, so the new title is exactly:");
    expect(text).toContain("\n[DONE] Agent A - x\n");
    expect(text).toContain("`select:mcp__t3-code__t3_thread_read,mcp__t3-code__t3_thread_update`");
    expect(text).toContain(sessionNameDisplayBlock("[DONE] Agent A - x"));
    expect(text).toContain("regenerate_title");
    expect(text).not.toContain("leave the thread title alone");
  });
  test("the done wording names the title the thread carries, not the session's own name", () => {
    const kept: TitleSurfaceContext = { ...stored, appliedTitle: "Agent B - earlier work" };
    const text = t3CodeSurface.instruction("[DONE] Agent A - x", kept);
    expect(text).toContain(
      "the current title is `Agent B - earlier work`, so the new title is exactly:",
    );
    expect(text).toContain("\n[DONE] Agent B - earlier work\n");
    // The fallback block still carries the owed name, which closes the latch.
    expect(text).toContain(sessionNameDisplayBlock("[DONE] Agent A - x"));
    expect(t3CodeSurface.reminder("[DONE] Agent A - x", kept)).toContain(
      "\n[DONE] Agent B - earlier work\n",
    );
    // An applied title that is already terminal changes nothing.
    const terminal: TitleSurfaceContext = { ...stored, appliedTitle: "[DONE] Agent B - old" };
    expect(t3CodeSurface.instruction("[DONE] Agent A - x", terminal)).toContain(
      "\n[DONE] Agent A - x\n",
    );
  });
  test("the done instruction takes the env thread id and Codex tool names", () => {
    const text = t3CodeSurface.instruction(DONE, codex);
    expect(text).toContain(`\`threadId: "${THREAD}"\``);
    expect(text).toContain(CODEX_READ);
    expect(text).toContain(CODEX_TOOL);
    expect(text).not.toContain("ToolSearch");
  });
  test("the done reminder names both calls and the expected title", () => {
    const text = t3CodeSurface.reminder(DONE, claude);
    expect(text).toContain(CC_READ);
    expect(text).toContain(CC_TOOL);
    expect(text).toContain(`\n${DONE}\n`);
    expect(t3CodeSurface.reminder(TITLE, claude)).not.toContain("t3_thread_read");
  });
  test("allows loading both tools, reading this thread, and any done rename here", () => {
    expect(allows("ToolSearch", { query: `select:${CC_READ},${CC_TOOL}` })).toBe(true);
    expect(allows("ToolSearch", { query: `select:${CC_READ}` })).toBe(true);
    expect(allows(CC_READ, { threadId: THREAD, limit: 1, maxCharsPerItem: 1 })).toBe(true);
    expect(allows(CODEX_READ, { threadId: THREAD }, [DONE], codex)).toBe(true);
    expect(allows(CC_READ, { threadId: "T" }, [DONE], stored)).toBe(true);
    expect(allows(CC_TOOL, { action: "rename", title: OWN })).toBe(true);
    expect(allows(CC_TOOL, { action: "rename", title: OWN, threadId: THREAD })).toBe(true);
    expect(allows(CC_TOOL, { action: "rename", title: DONE })).toBe(true);
  });
  test("refuses another thread, an empty done title, and unrelated calls", () => {
    expect(allows(CC_READ, { threadId: "other" })).toBe(false);
    expect(allows(CC_READ, {})).toBe(false);
    expect(allows(CC_TOOL, { action: "rename", title: OWN, threadId: "other" })).toBe(false);
    expect(allows(CC_TOOL, { action: "rename", title: "[DONE] " })).toBe(false);
    expect(allows(CC_TOOL, { action: "rename", title: "[DONE]   " })).toBe(false);
    expect(allows(CC_TOOL, { action: "rename", title: "My own title" })).toBe(false);
    expect(allows(CC_TOOL, { action: "regenerate_title" })).toBe(false);
    expect(allows("Bash", { command: "ls" })).toBe(false);
  });
  test("outside a done request the read tool and a done rename stay gated", () => {
    expect(allows("ToolSearch", { query: `select:${CC_READ}` }, [TITLE])).toBe(false);
    expect(allows(CC_READ, { threadId: THREAD }, [TITLE])).toBe(false);
    expect(allows(CC_TOOL, { action: "rename", title: OWN }, [TITLE])).toBe(false);
  });
  test("confirms the title actually written at done", () => {
    const input = { action: "rename", title: OWN };
    const result = JSON.stringify({ threadId: THREAD, action: "rename", title: OWN });
    expect(confirm(done(CC_TOOL, input, result))).toBe(OWN);
    expect(confirm(done(CODEX_TOOL, input, codexEnvelope(OWN)), [DONE], codex)).toBe(OWN);
    expect(confirm(done(CC_TOOL, { action: "rename", title: DONE }, renamedTo(DONE)))).toBe(DONE);
  });
  test("does not confirm a failed, foreign, or empty done rename, or a read", () => {
    const input = { action: "rename", title: OWN };
    expect(confirm(done(CODEX_TOOL, input, codexEnvelope(OWN, true)), [DONE], codex)).toBeNull();
    expect(confirm(done(CC_TOOL, { ...input, threadId: "other" }, renamedTo(OWN)))).toBeNull();
    expect(
      confirm(done(CC_TOOL, { action: "rename", title: "[DONE] " }, renamedTo("[DONE] "))),
    ).toBeNull();
    expect(confirm(done(CC_READ, { threadId: THREAD }, renamedTo(OWN)))).toBeNull();
    // Outside a done request a done-looking rename confirms nothing.
    expect(confirm(done(CC_TOOL, input, renamedTo(OWN)), [TITLE])).toBeNull();
  });
  test("a failed done rename is a failed attempt; a read never is", () => {
    const input = { action: "rename", title: OWN };
    expect(
      t3CodeSurface.failedAttempt?.(done(CODEX_TOOL, input, codexEnvelope(OWN, true)), codex),
    ).toBe(true);
    expect(t3CodeSurface.failedAttempt?.(done(CC_TOOL, input, renamedTo(OWN)), claude)).toBe(false);
    expect(
      t3CodeSurface.failedAttempt?.(
        done(CC_READ, { threadId: THREAD }, { isError: true, content: [] }),
        claude,
      ),
    ).toBe(false);
  });
});

function renamedTo(title: string): string {
  return JSON.stringify({ threadId: THREAD, action: "rename", title });
}

describe("agent name change request", () => {
  const CC_READ = "mcp__t3-code__t3_thread_read";
  const KEPT = "Agent Mavis - Portal build";
  const OWED = "Agent Orion - Portal build";
  const kept: TitleSurfaceContext = { ...claude, appliedTitle: KEPT };
  const renamed = (title: string) => JSON.stringify({ threadId: THREAD, action: "rename", title });
  const allows = (toolName: string, input: unknown, ctx = kept) =>
    t3CodeSurface.allowsWhilePending?.({ toolName, toolInput: input }, [OWED], ctx);
  const confirm = (title: string, ctx = kept) =>
    t3CodeSurface.confirmFromTool?.(
      done(CC_TOOL, { action: "rename", title }, renamed(title)),
      [OWED],
      ctx,
    ) ?? null;

  test("the instruction reads the current title and changes only the name", () => {
    const text = t3CodeSurface.instruction(OWED, kept);
    const read = text.indexOf(`\`t3_thread_read\` with \`threadId: "${THREAD}"\``);
    const update = text.indexOf('`t3_thread_update` with `action: "rename"`');
    expect(read).toBeGreaterThan(0);
    expect(update).toBeGreaterThan(read);
    expect(text).toContain("the name after `Agent ` replaced by `Orion`");
    expect(text).toContain(`the current title is \`${KEPT}\`, so the new title is exactly:`);
    expect(text).toContain(`\n${OWED}\n`);
    expect(text).toContain("do not rename the thread; send the fenced block below instead");
    expect(text).toContain(sessionNameDisplayBlock(OWED));
    expect(text).toContain("leave the thread title alone");
  });
  test("the reminder names the read, the rename and the expected title", () => {
    const text = t3CodeSurface.reminder(OWED, kept);
    expect(text).toContain(CC_READ);
    expect(text).toContain(CC_TOOL);
    expect(text).toContain("replaced by `Orion`");
    expect(text).toContain(`\n${OWED}\n`);
  });
  test("a start or done title with no kept title keeps its own wording", () => {
    expect(t3CodeSurface.instruction(OWED, claude)).not.toContain("t3_thread_read");
    // A done title is never a name change: the done marker differs.
    const doneText = t3CodeSurface.instruction(`[DONE] ${OWED}`, kept);
    expect(doneText).toContain("This session is marked done");
    expect(doneText).toContain(`\n[DONE] ${KEPT}\n`);
  });
  test("allows loading both tools, reading this thread, and a rename that carries the name", () => {
    expect(allows("ToolSearch", { query: `select:${CC_READ},${CC_TOOL}` })).toBe(true);
    expect(allows(CC_READ, { threadId: THREAD, limit: 1 })).toBe(true);
    expect(allows(CC_TOOL, { action: "rename", title: OWED })).toBe(true);
    expect(allows(CC_TOOL, { action: "rename", title: "Agent Orion - Hand edited" })).toBe(true);
    expect(allows(CC_TOOL, { action: "rename", title: "[DONE] Agent Orion - Portal build" })).toBe(
      true,
    );
  });
  test("refuses another agent name, another form, another thread, and a read elsewhere", () => {
    expect(allows(CC_TOOL, { action: "rename", title: "Agent Vela - Portal build" })).toBe(false);
    expect(allows(CC_TOOL, { action: "rename", title: "Portal build" })).toBe(false);
    expect(allows(CC_TOOL, { action: "rename", title: OWED, threadId: "other" })).toBe(false);
    expect(allows(CC_TOOL, { action: "regenerate_title" })).toBe(false);
    expect(allows(CC_READ, { threadId: "other" })).toBe(false);
    // Without a kept title the read stays gated.
    expect(allows(CC_READ, { threadId: THREAD }, claude)).toBe(false);
  });
  test("confirms the title actually written when it carries the name", () => {
    expect(confirm(OWED)).toBe(OWED);
    expect(confirm("Agent Orion - Hand edited")).toBe("Agent Orion - Hand edited");
    expect(confirm("Agent Vela - Portal build")).toBeNull();
    expect(confirm("Portal build")).toBeNull();
    expect(confirm("Agent Orion - Hand edited", claude)).toBeNull();
  });
});

describe("OpenCode", () => {
  const SERVER = "t3-code-666ff6ccaa5b3c07";
  const OC_THREAD = "11111111-2222-3333-4444-555555555555";
  const opencode: TitleSurfaceContext = { adapter: "opencode", env: {}, clientThreadId: OC_THREAD };

  /** Run the script from an instruction the way OpenCode's `execute` tool does. */
  async function runScript(text: string, currentTitle: string) {
    const code = /```js\n([\s\S]*?)\n```/.exec(text)?.[1] ?? "";
    const calls: Array<{ tool: string; input: Record<string, unknown> }> = [];
    const tools = {
      [SERVER]: {
        t3_thread_read: async (input: Record<string, unknown>) => {
          calls.push({ tool: "read", input });
          return { thread: { title: currentTitle } };
        },
        t3_thread_update: async (input: Record<string, unknown>) => {
          calls.push({ tool: "update", input });
          return { threadId: OC_THREAD, ...input };
        },
      },
    };
    const run = new Function("tools", `return (async () => {${code}})();`) as (
      t: typeof tools,
    ) => Promise<unknown>;
    return { result: await run(tools), calls };
  }

  test("uses only the resolved thread id, never the server's environment", () => {
    expect(t3CodeSurface.detect(opencode)).toBe(true);
    expect(t3CodeSurface.detect({ adapter: "opencode", env: { T3CODE_THREAD_ID: THREAD } })).toBe(
      false,
    );
    for (const prefix of [T3_DELEGATED_THREAD_PREFIX, T3_SUBAGENT_THREAD_PREFIX]) {
      expect(t3CodeSurface.detect({ ...opencode, clientThreadId: `${prefix}abc` })).toBe(false);
    }
  });

  test("derives T3's per-thread server name", () => {
    expect(t3OpenCodeServerName(OC_THREAD)).toBe(SERVER);
  });

  test("the start script renames the thread to the exact title", async () => {
    const title = 'Agent Orion - Quote "this" and `that`';
    const text = t3CodeSurface.instruction(title, opencode);
    const { calls } = await runScript(text, "New thread");
    expect(calls).toEqual([{ tool: "update", input: { action: "rename", title } }]);
    expect(text).toContain(sessionNameDisplayBlock(title));
    // OpenCode's hook lets calls through, so the text must not claim otherwise.
    expect(text).not.toContain("reject");
  });

  test("the done script prefixes the thread's current title once", async () => {
    const text = t3CodeSurface.instruction(`[DONE] ${TITLE}`, { ...opencode, appliedTitle: TITLE });
    const edited = await runScript(text, "My own title");
    expect(edited.calls).toEqual([
      { tool: "read", input: { threadId: OC_THREAD, limit: 1, maxCharsPerItem: 1 } },
      { tool: "update", input: { action: "rename", title: "[DONE] My own title" } },
    ]);
    const already = await runScript(text, "[DONE] My own title");
    expect(already.calls.at(-1)?.input.title).toBe("[DONE] My own title");
  });

  test("the name-change script replaces only the agent name", async () => {
    const text = t3CodeSurface.instruction("Agent Vega - T3 thread title API", {
      ...opencode,
      appliedTitle: TITLE,
    });
    const renamed = await runScript(text, "[DONE] Agent Orion - Edited - by hand");
    expect(renamed.calls.at(-1)?.input.title).toBe("[DONE] Agent Vega - Edited - by hand");
    const foreign = await runScript(text, "A title without a name");
    expect(foreign.calls.map((call) => call.tool)).toEqual(["read"]);
  });

  test("allows the rename script while the title is pending, and nothing else", () => {
    const allows = (code: string, accepted = [TITLE]) =>
      t3CodeSurface.allowsWhilePending?.(
        { toolName: "Execute", toolInput: { code } },
        accepted,
        opencode,
      );
    expect(allows(`return tools["${SERVER}"].t3_thread_update({})`)).toBe(true);
    expect(allows("return 1")).toBe(false);
  });

  const onServer = (toolServer: string | undefined, input: object, response: unknown) => ({
    ...done(CC_TOOL, input, response),
    ...(toolServer ? { toolServer } : {}),
  });
  const confirm = (call: ReturnType<typeof onServer>) =>
    t3CodeSurface.confirmFromTool?.(call, [TITLE], opencode) ?? null;

  test("confirms the inner rename call from its result", () => {
    const input = { action: "rename", title: TITLE };
    const response = JSON.stringify({ threadId: OC_THREAD, ...input });
    expect(confirm(onServer(SERVER, input, response))).toBe(TITLE);
    expect(confirm(onServer(SERVER.toUpperCase(), input, response))).toBe(TITLE);
    expect(confirm(onServer(SERVER, input, "rename refused"))).toBeNull();
  });

  test("does not take a rename on another thread's server for its own", () => {
    const other = t3OpenCodeServerName("99999999-2222-3333-4444-555555555555");
    const input = { action: "rename", title: TITLE };
    const response = JSON.stringify({ threadId: "99999999", ...input });
    for (const server of [other, undefined]) {
      const call = onServer(server, input, response);
      expect(confirm(call)).toBeNull();
      expect(t3CodeSurface.allowsWhilePending?.(call, [TITLE], opencode)).toBe(false);
      // Nor does its failure count as this session's failed attempt.
      const failed = onServer(server, input, "rename refused");
      expect(t3CodeSurface.failedAttempt?.(failed, opencode)).toBe(false);
    }
    expect(t3CodeSurface.failedAttempt?.(onServer(SERVER, input, "rename refused"), opencode)).toBe(
      true,
    );
    // A call that names this thread is its own, whichever server carried it.
    const named = { ...input, threadId: OC_THREAD };
    expect(confirm(onServer(other, named, response))).toBe(TITLE);
  });

  test("the command note carries the script, not a tool OpenCode does not list", async () => {
    const note = (title: string, ctx = opencode) => titleNoteFor(t3CodeSurface, title, ctx);
    const start = note(TITLE);
    expect(start).toContain("`execute`");
    expect(start).toContain(`tools["${SERVER}"]`);
    expect(start).toContain(JSON.stringify(TITLE));
    const finish = note(`[DONE] ${TITLE}`, { ...opencode, appliedTitle: TITLE });
    expect(finish).toContain("t3.t3_thread_read(");
    expect(finish).toContain("[DONE] ");
    const renamed = note("Agent Vega - T3 thread title API", { ...opencode, appliedTitle: TITLE });
    expect(renamed).toContain("agent name");
    expect(renamed).toContain('"Vega"');
    for (const text of [start, finish, renamed]) {
      expect(text).not.toContain("T3 Code tool t3_thread_update");
      expect(text).toContain("fenced code block");
    }
    expect(note(TITLE, { ...opencode, adapter: "codex" })).toBe(t3CodeSurface.note);
  });
});
