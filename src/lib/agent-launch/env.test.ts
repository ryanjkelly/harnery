import { describe, expect, test } from "bun:test";
import { API_KEY_VARS, buildAgentEnv, isApiKeyVar } from "./env.ts";
import type { BuildAgentEnvOptions } from "./types.ts";

const SOURCE: Record<string, string> = {
  HOME: "/home/tester",
  PATH: "/usr/bin",
  PLAIN_VAR: "plain",
  CLAUDECODE: "1",
  CLAUDE_CODE_ENTRYPOINT: "cli",
  CLAUDE_CONFIG_DIR: "/home/tester/.claude-second",
  CODEX_HOME: "/home/tester/.codex-second",
  CODEX_THREAD_ID: "thread-1",
  CURSOR_CONFIG_DIR: "/home/tester/.cursor-second",
  CURSOR_TRACE_ID: "trace-1",
  ANTIGRAVITY_CONVERSATION_ID: "conv-1",
  OPENCODE: "1",
  ANTHROPIC_API_KEY: "a",
  OPENAI_API_KEY: "o",
  CURSOR_API_KEY: "c",
  GEMINI_API_KEY: "g",
  HARNERY_AGENT_NAME: "agent-Parent",
  HOSTX_OPERATOR: "tester",
  GITHUB_TOKEN: "t",
  SOME_SECRET: "s",
  DB_PASSWORD: "p",
  SESSION_COOKIE: "k",
  AWS_CREDENTIALS: "x",
};

const SESSION_VARS = [
  "CLAUDECODE",
  "CLAUDE_CODE_ENTRYPOINT",
  "CODEX_THREAD_ID",
  "CURSOR_TRACE_ID",
  "ANTIGRAVITY_CONVERSATION_ID",
  "OPENCODE",
];
const LOCATORS = ["CLAUDE_CONFIG_DIR", "CODEX_HOME", "CURSOR_CONFIG_DIR"];

describe("buildAgentEnv profile is required", () => {
  test("a missing profile throws", () => {
    expect(() => buildAgentEnv({ source: SOURCE } as unknown as BuildAgentEnvOptions)).toThrow(
      /profile/,
    );
  });
  test("an unknown profile throws", () => {
    expect(() =>
      buildAgentEnv({ profile: "inherit", source: SOURCE } as unknown as BuildAgentEnvOptions),
    ).toThrow(/profile/);
  });
});

describe("workflow-child", () => {
  test("keeps keys, locators and other variables; deletes session vars", () => {
    const env = buildAgentEnv({ profile: "workflow-child", source: SOURCE });
    for (const k of SESSION_VARS) expect(env[k]).toBeUndefined();
    for (const k of LOCATORS) expect(env[k]).toBe(SOURCE[k]);
    for (const k of Object.values(API_KEY_VARS)) expect(env[k]).toBe(SOURCE[k]);
    expect(env.HARNERY_AGENT_NAME).toBe("agent-Parent");
    expect(env.GITHUB_TOKEN).toBe("t");
    expect(env.ENABLE_CLAUDEAI_MCP_SERVERS).toBeUndefined();
  });

  test("subscriptionOnly deletes every API-key variable", () => {
    const env = buildAgentEnv({
      profile: "workflow-child",
      source: SOURCE,
      subscriptionOnly: true,
    });
    for (const k of Object.values(API_KEY_VARS)) expect(env[k]).toBeUndefined();
    for (const k of LOCATORS) expect(env[k]).toBe(SOURCE[k]);
  });
});

describe("isolated", () => {
  const env = buildAgentEnv({
    profile: "isolated",
    source: SOURCE,
    extraScrubPrefixes: ["hostx_"],
  });

  test("drops secrets, keys, coordination identity, host prefixes and session vars", () => {
    for (const k of [
      ...Object.values(API_KEY_VARS),
      ...SESSION_VARS,
      "GITHUB_TOKEN",
      "SOME_SECRET",
      "DB_PASSWORD",
      "SESSION_COOKIE",
      "AWS_CREDENTIALS",
      "HARNERY_AGENT_NAME",
      "HOSTX_OPERATOR",
    ]) {
      expect(env[k]).toBeUndefined();
    }
  });

  test("keeps locators and plain variables, and turns off claude.ai connectors", () => {
    for (const k of LOCATORS) expect(env[k]).toBe(SOURCE[k]);
    expect(env.PLAIN_VAR).toBe("plain");
    expect(env.HOME).toBe("/home/tester");
    expect(env.ENABLE_CLAUDEAI_MCP_SERVERS).toBe("false");
  });

  test("set markers survive the HARNERY_ scrub", () => {
    const marked = buildAgentEnv({
      profile: "isolated",
      source: SOURCE,
      set: { HARNERY_WORKFLOW_CHILD: "1" },
    });
    expect(marked.HARNERY_WORKFLOW_CHILD).toBe("1");
    expect(marked.HARNERY_AGENT_NAME).toBeUndefined();
  });
});

describe("allowlist", () => {
  test("copies only named variables plus CODEX_HOME, never a key", () => {
    const env = buildAgentEnv({
      profile: "allowlist",
      source: SOURCE,
      allowNames: ["HOME", "PATH", "MISSING", "OPENAI_API_KEY"],
    });
    expect(env).toEqual({
      HOME: "/home/tester",
      PATH: "/usr/bin",
      CODEX_HOME: "/home/tester/.codex-second",
    });
  });

  test("no names gives just the locator", () => {
    expect(buildAgentEnv({ profile: "allowlist", source: SOURCE })).toEqual({
      CODEX_HOME: "/home/tester/.codex-second",
    });
  });
});

describe("account and set", () => {
  test("account is applied after the scrub, and set after account", () => {
    const env = buildAgentEnv({
      profile: "workflow-child",
      source: SOURCE,
      account: { CLAUDE_CONFIG_DIR: "/acct/claude", CLAUDE_CODE_ENTRYPOINT: "acct" },
      set: { CLAUDE_CONFIG_DIR: "/set/claude" },
    });
    expect(env.CLAUDE_CODE_ENTRYPOINT).toBe("acct");
    expect(env.CLAUDE_CONFIG_DIR).toBe("/set/claude");
  });

  test("account survives the isolated scrub", () => {
    const env = buildAgentEnv({
      profile: "isolated",
      source: SOURCE,
      account: { CODEX_HOME: "/acct/codex" },
    });
    expect(env.CODEX_HOME).toBe("/acct/codex");
  });

  for (const profile of ["workflow-child", "isolated", "allowlist"] as const) {
    test(`${profile}: account or set naming an API key throws`, () => {
      expect(() =>
        buildAgentEnv({ profile, source: SOURCE, account: { ANTHROPIC_API_KEY: "x" } }),
      ).toThrow(/API-key/);
      expect(() =>
        buildAgentEnv({ profile, source: SOURCE, set: { GEMINI_API_KEY: "x" } }),
      ).toThrow(/API-key/);
    });
  }
});

test("isApiKeyVar matches exactly the key table", () => {
  for (const k of Object.values(API_KEY_VARS)) expect(isApiKeyVar(k)).toBe(true);
  expect(isApiKeyVar("GITHUB_TOKEN")).toBe(false);
});
