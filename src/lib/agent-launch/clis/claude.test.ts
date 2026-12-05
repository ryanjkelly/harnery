import { describe, expect, test } from "bun:test";
import type { LaunchRequest, RawRun } from "../types.ts";
import { claudeMcpLaunch, claudeProfile } from "./claude.ts";

const base: LaunchRequest = { cli: "claude-code", prompt: "P", cwd: "/w", timeoutMs: 1000 };
const raw = (over: Partial<RawRun>): RawRun => ({
  stdout: "",
  stderr: "",
  exitCode: 0,
  timedOut: false,
  durationMs: 5,
  ...over,
});

describe("claude profile argv", () => {
  test("workflow launch matches the harn run spawner", () => {
    expect(
      claudeProfile.buildArgv({
        ...base,
        maxTurns: 7,
        model: "m",
        effort: "high",
        fullAccess: true,
      }),
    ).toEqual([
      "claude",
      "-p",
      "P",
      "--output-format",
      "json",
      "--max-turns",
      "7",
      "--permission-mode",
      "bypassPermissions",
      "--settings",
      '{"sandbox":{"enabled":false}}',
      "--model",
      "m",
      "--effort",
      "high",
      "--strict-mcp-config",
      "--mcp-config",
      '{"mcpServers":{}}',
    ]);
  });

  test("read-only offers only reading tools and keeps no session", () => {
    const argv = claudeProfile.buildArgv({ ...base, readOnly: true });
    expect(argv.slice(5)).toEqual([
      "--tools",
      "Read,Grep,Glob",
      "--allowedTools",
      "Read,Grep,Glob",
      "--no-session-persistence",
      "--strict-mcp-config",
      "--mcp-config",
      '{"mcpServers":{}}',
    ]);
  });

  test("lean offers no tools, or only Read with images, and drops settings", () => {
    const schema = { type: "object" };
    const lean = claudeProfile.buildArgv({
      ...base,
      lean: true,
      jsonSchema: schema,
      mcp: "inherit",
    });
    expect(lean).toEqual([
      "claude",
      "-p",
      "P",
      "--output-format",
      "json",
      "--json-schema",
      '{"type":"object"}',
      "--tools",
      "",
      "--setting-sources",
      "",
      "--disable-slash-commands",
      "--no-session-persistence",
    ]);
    const withImage = claudeProfile.buildArgv({ ...base, lean: true, images: ["/i.png"] });
    expect(withImage[withImage.indexOf("--tools") + 1]).toBe("Read");
  });

  test("refuses an unknown effort and full access with read-only", () => {
    expect(() => claudeProfile.buildArgv({ ...base, effort: "minimal" })).toThrow(/not supported/);
    expect(() => claudeProfile.buildArgv({ ...base, fullAccess: true, readOnly: true })).toThrow(
      /read-only/,
    );
  });

  test("claudeMcpLaunch rejects a malformed server map", () => {
    expect(() => claudeMcpLaunch({ mcpServers: [] } as never)).toThrow(/mcp must be/);
    expect(claudeMcpLaunch("none").env).toEqual({ ENABLE_CLAUDEAI_MCP_SERVERS: "false" });
  });
});

describe("claude profile reply", () => {
  test("reads text, session and cost", () => {
    const reply = claudeProfile.parseReply(
      raw({ stdout: JSON.stringify({ result: "hi", session_id: "s", total_cost_usd: 0.1 }) }),
    );
    expect(reply).toEqual({ ok: true, text: "hi", sessionId: "s", costUsd: 0.1 });
  });

  test("an overloaded error envelope is upstream", () => {
    const reply = claudeProfile.parseReply(
      raw({
        stdout: JSON.stringify({ is_error: true, subtype: "api_error", errors: ["overloaded"] }),
      }),
    );
    expect(reply).toMatchObject({ ok: false, upstream: true });
    expect(reply.error).toBe("adapter error (api_error): overloaded");
  });

  test("process failures keep the spawner wording", () => {
    expect(claudeProfile.parseReply(raw({ timedOut: true, durationMs: 9 })).error).toBe(
      "claude timed out after 9ms and was killed",
    );
    expect(claudeProfile.parseReply(raw({ spawnErrno: "ENOENT", exitCode: 127 })).error).toMatch(
      /^claude CLI not found on PATH; install: /,
    );
    const exit = claudeProfile.parseReply(raw({ exitCode: 1, stderr: "HTTP 503" }));
    expect(exit).toMatchObject({ ok: false, error: "claude exited 1: HTTP 503", upstream: true });
    expect(claudeProfile.parseReply(raw({ stdout: "nope" })).error).toMatch(
      /^result envelope was not JSON/,
    );
  });
});
