import { describe, expect, test } from "bun:test";
import { resolve } from "node:path";
import {
  accountIdForStore,
  CURSOR_API_WINDOW,
  CURSOR_AUTO_WINDOW,
  limitPoolFor,
  poolBlockedBy,
  poolWindowMatches,
  windowDurationMs,
} from "./pools.ts";

describe("limitPoolFor", () => {
  test("maps each tool and model to its pool", () => {
    expect(limitPoolFor("claude-code", "claude-fable-5-2")).toBe("fable");
    expect(limitPoolFor("claude-code", "opus")).toBe("account");
    expect(limitPoolFor("claude-code")).toBe("account");
    expect(limitPoolFor("cursor", "auto")).toBe("auto");
    expect(limitPoolFor("cursor", "composer-2")).toBe("auto");
    expect(limitPoolFor("cursor", "gemini-4-neon")).toBe("api");
    expect(limitPoolFor("antigravity", "gemini-4-neon-xhigh")).toBe("gemini");
    expect(limitPoolFor("antigravity", "claude-opus")).toBe("claude-gpt");
    expect(limitPoolFor("codex", "gpt-6")).toBe("account");
  });
});

describe("poolBlockedBy", () => {
  test("same pool, account-wide and monthly hits block", () => {
    expect(poolBlockedBy("fable", "fable")).toBe(true);
    expect(poolBlockedBy("account", "fable")).toBe(true);
    expect(poolBlockedBy("account", "gemini")).toBe(true);
    expect(poolBlockedBy("monthly", "api")).toBe(true);
    expect(poolBlockedBy("monthly", "auto")).toBe(true);
  });

  test("a narrower hit leaves other pools free", () => {
    expect(poolBlockedBy("fable", "account")).toBe(false);
    expect(poolBlockedBy("api", "auto")).toBe(false);
    expect(poolBlockedBy("auto", "api")).toBe(false);
    expect(poolBlockedBy("gemini", "claude-gpt")).toBe(false);
    expect(poolBlockedBy("api", "monthly")).toBe(false);
  });
});

describe("poolWindowMatches", () => {
  test("Cursor keeps its API and Auto windows apart", () => {
    expect(poolWindowMatches("cursor", "monthly", "gemini-4")).toBe(true);
    expect(poolWindowMatches("cursor", CURSOR_API_WINDOW, "gemini-4")).toBe(true);
    expect(poolWindowMatches("cursor", CURSOR_AUTO_WINDOW, "gemini-4")).toBe(false);
    expect(poolWindowMatches("cursor", CURSOR_AUTO_WINDOW, "auto")).toBe(true);
    expect(poolWindowMatches("cursor", CURSOR_API_WINDOW, "auto")).toBe(false);
    expect(poolWindowMatches("cursor", CURSOR_API_WINDOW, undefined)).toBe(false);
    expect(poolWindowMatches("cursor", "monthly", undefined)).toBe(true);
  });

  test("Antigravity keeps its Gemini and Claude/GPT windows apart", () => {
    // Labels as lib/devtools.ts writes them: Gemini unscoped, the rest `· Claude/GPT`.
    for (const window of ["5h", "weekly"]) {
      expect(poolWindowMatches("antigravity", window, "gemini-4-neon-xhigh")).toBe(true);
      expect(poolWindowMatches("antigravity", window, "claude-opus-4-6")).toBe(false);
      expect(poolWindowMatches("antigravity", window, "gpt-oss-120b")).toBe(false);
      expect(poolWindowMatches("antigravity", window, undefined)).toBe(true);
    }
    for (const window of ["5h · Claude/GPT", "weekly · Claude/GPT"]) {
      expect(poolWindowMatches("antigravity", window, "claude-opus-4-6")).toBe(true);
      expect(poolWindowMatches("antigravity", window, "gpt-oss-120b")).toBe(true);
      expect(poolWindowMatches("antigravity", window, "gemini-4-neon-xhigh")).toBe(false);
      expect(poolWindowMatches("antigravity", window, undefined)).toBe(false);
    }
    expect(poolWindowMatches("antigravity", "5h · Imagen", "imagen-4")).toBe(true);
    expect(poolWindowMatches("antigravity", "5h · Imagen", "gemini-4-hydrogen")).toBe(false);
  });

  test("other tools match unscoped windows and scopes that name the model", () => {
    expect(poolWindowMatches("claude-code", "weekly", undefined)).toBe(true);
    expect(poolWindowMatches("claude-code", "weekly · Fable", "fable")).toBe(true);
    expect(poolWindowMatches("claude-code", "weekly · Fable", "opus")).toBe(false);
    expect(poolWindowMatches(undefined, "5h · Claude/GPT", "claude-opus")).toBe(true);
  });
});

describe("windowDurationMs", () => {
  test("reads labels in any case", () => {
    expect(windowDurationMs("5h")).toBe(5 * 3_600_000);
    expect(windowDurationMs("5H · Gemini")).toBe(5 * 3_600_000);
    expect(windowDurationMs("45m")).toBe(45 * 60_000);
    expect(windowDurationMs("3d")).toBe(3 * 86_400_000);
    expect(windowDurationMs("weekly · Fable")).toBe(7 * 86_400_000);
    expect(windowDurationMs("monthly · API")).toBe(30 * 86_400_000);
    expect(windowDurationMs("odd")).toBeNull();
  });
});

describe("accountIdForStore", () => {
  const home = "/home/tester";
  const accounts = [
    {
      tool: "claude-code" as const,
      id: "claude-code:aaa",
      stores: ["/home/tester/.claude/.credentials.json"],
    },
    {
      tool: "claude-code" as const,
      id: "claude-code:bbb",
      stores: ["/home/tester/.claude-b/.credentials.json"],
    },
    { tool: "codex" as const, id: "codex:ccc", stores: ["/home/tester/.claude/auth.json"] },
  ];

  test("matches the account whose store sits in the folder, with ~ expanded", () => {
    expect(accountIdForStore("claude-code", "~/.claude", accounts, home)).toBe("claude-code:aaa");
    expect(accountIdForStore("claude-code", "/home/tester/.claude-b/", accounts, home)).toBe(
      "claude-code:bbb",
    );
  });

  test("falls back to the absolute folder, never a ~ form", () => {
    expect(accountIdForStore("claude-code", "~/.claude-c", accounts, home)).toBe(
      `claude-code:dir:${resolve(home, ".claude-c")}`,
    );
    expect(accountIdForStore("codex", "~/.codex", accounts, home)).toBe(
      `codex:dir:${resolve(home, ".codex")}`,
    );
  });
});
