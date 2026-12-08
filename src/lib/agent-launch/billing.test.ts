import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeDir } from "../../../tests/helpers/remove-dir.ts";
import { probeBilling } from "./billing.ts";

let home: string;

beforeEach(() => {
  home = join(
    tmpdir(),
    `billing-test-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
  );
  mkdirSync(home, { recursive: true });
});

afterEach(() => {
  removeDir(home);
});

describe("probeBilling: claude-code", () => {
  const io = (env: NodeJS.ProcessEnv = {}) => ({ env, home });

  test("credentials file with token, no key → subscription", () => {
    mkdirSync(join(home, ".claude"), { recursive: true });
    writeFileSync(
      join(home, ".claude", ".credentials.json"),
      JSON.stringify({ claudeAiOauth: { accessToken: "tok" } }),
    );
    const p = probeBilling("claude-code", io());
    expect(p.login).toBe("present");
    expect(p.mode).toBe("subscription");
  });

  test("key exported AND login present → api-key-override", () => {
    mkdirSync(join(home, ".claude"), { recursive: true });
    writeFileSync(
      join(home, ".claude", ".credentials.json"),
      JSON.stringify({ claudeAiOauth: { accessToken: "tok" } }),
    );
    const p = probeBilling("claude-code", io({ ANTHROPIC_API_KEY: "sk-x" }));
    expect(p.mode).toBe("api-key-override");
    expect(p.apiKeySource).toBe("ANTHROPIC_API_KEY");
  });

  test("key exported, no ~/.claude at all → api-key (deliberate key-only host)", () => {
    const p = probeBilling("claude-code", io({ ANTHROPIC_API_KEY: "sk-x" }));
    expect(p.login).toBe("absent");
    expect(p.mode).toBe("api-key");
  });

  test("~/.claude dir without credentials file (macOS keychain) → login unknown, never override", () => {
    mkdirSync(join(home, ".claude"), { recursive: true });
    const p = probeBilling("claude-code", io({ ANTHROPIC_API_KEY: "sk-x" }));
    expect(p.login).toBe("unknown");
    expect(p.mode).toBe("api-key");
  });

  test("credentials file without a token → login absent", () => {
    mkdirSync(join(home, ".claude"), { recursive: true });
    writeFileSync(join(home, ".claude", ".credentials.json"), JSON.stringify({}));
    expect(probeBilling("claude-code", io()).login).toBe("absent");
  });
});

describe("probeBilling: codex", () => {
  const io = (env: NodeJS.ProcessEnv = {}) => ({ env, home });

  test("auth.json with tokens → subscription login", () => {
    mkdirSync(join(home, ".codex"), { recursive: true });
    writeFileSync(join(home, ".codex", "auth.json"), JSON.stringify({ tokens: { id: "x" } }));
    const p = probeBilling("codex", io());
    expect(p.login).toBe("present");
    expect(p.mode).toBe("subscription");
  });

  test("auth.json with only a stored API key → api-key mode with file source", () => {
    mkdirSync(join(home, ".codex"), { recursive: true });
    writeFileSync(join(home, ".codex", "auth.json"), JSON.stringify({ OPENAI_API_KEY: "sk-x" }));
    const p = probeBilling("codex", io());
    expect(p.login).toBe("absent");
    expect(p.apiKeyPresent).toBe(true);
    expect(p.apiKeySource).toContain("(stored key)");
    expect(p.mode).toBe("api-key");
  });

  test("env key over ChatGPT login → api-key-override; CODEX_HOME respected", () => {
    const codexHome = join(home, "custom-codex");
    mkdirSync(codexHome, { recursive: true });
    writeFileSync(join(codexHome, "auth.json"), JSON.stringify({ tokens: { id: "x" } }));
    const p = probeBilling("codex", io({ OPENAI_API_KEY: "sk-x", CODEX_HOME: codexHome }));
    expect(p.mode).toBe("api-key-override");
  });

  test("no auth.json → login absent", () => {
    expect(probeBilling("codex", io()).login).toBe("absent");
  });
});

describe("probeBilling: cursor", () => {});

describe("probeBilling: cursor", () => {
  const io = (env: NodeJS.ProcessEnv = {}) => ({
    env: { HARNERY_BILLING_PLATFORM: "linux", ...env },
    home,
  });
  const writeAuth = (dir: string, body: unknown) => {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "auth.json"), JSON.stringify(body));
  };

  test("auth.json with tokens under ~/.config/cursor → subscription login", () => {
    writeAuth(join(home, ".config", "cursor"), { accessToken: "a", refreshToken: "r" });
    const p = probeBilling("cursor", io());
    expect(p.login).toBe("present");
    expect(p.mode).toBe("subscription");
  });

  test("no auth.json → login absent", () => {
    expect(probeBilling("cursor", io()).login).toBe("absent");
  });

  test("auth.json without tokens → login absent", () => {
    writeAuth(join(home, ".config", "cursor"), {});
    expect(probeBilling("cursor", io()).login).toBe("absent");
  });

  test("XDG_CONFIG_HOME and CURSOR_CONFIG_DIR follow the CLI's precedence", () => {
    const xdg = join(home, "xdg");
    writeAuth(join(xdg, "cursor"), { accessToken: "a" });
    expect(probeBilling("cursor", io({ XDG_CONFIG_HOME: xdg })).login).toBe("present");
    const override = join(home, "override");
    writeAuth(override, { refreshToken: "r" });
    expect(
      probeBilling("cursor", io({ XDG_CONFIG_HOME: xdg, CURSOR_CONFIG_DIR: override })).login,
    ).toBe("present");
    expect(probeBilling("cursor", io({ CURSOR_CONFIG_DIR: join(home, "missing") })).login).toBe(
      "absent",
    );
  });

  test("macOS reads ~/.cursor/auth.json", () => {
    writeAuth(join(home, ".cursor"), { accessToken: "a" });
    expect(probeBilling("cursor", io({ HARNERY_BILLING_PLATFORM: "darwin" })).login).toBe(
      "present",
    );
    expect(probeBilling("cursor", io()).login).toBe("absent");
  });

  test("CURSOR_API_KEY plus a stored login → api-key-override", () => {
    writeAuth(join(home, ".config", "cursor"), { accessToken: "a" });
    expect(probeBilling("cursor", io({ CURSOR_API_KEY: "k" })).mode).toBe("api-key-override");
  });
});

describe("probeBilling: per-account locators", () => {
  test("claude-code reads CLAUDE_CONFIG_DIR before ~/.claude", () => {
    const second = join(home, ".claude-second");
    mkdirSync(second, { recursive: true });
    writeFileSync(
      join(second, ".credentials.json"),
      JSON.stringify({ claudeAiOauth: { accessToken: "tok" } }),
    );
    expect(probeBilling("claude-code", { env: {}, home }).login).toBe("absent");
    expect(probeBilling("claude-code", { env: { CLAUDE_CONFIG_DIR: second }, home }).login).toBe(
      "present",
    );
  });

  test("claude-code reports which sign-in folder it checked", () => {
    const second = join(home, ".claude-second");
    expect(probeBilling("claude-code", { env: {}, home }).loginLocation).toBe(
      join(home, ".claude"),
    );
    expect(
      probeBilling("claude-code", { env: { CLAUDE_CONFIG_DIR: second }, home }).loginLocation,
    ).toBe(second);
    expect(probeBilling("codex", { env: {}, home }).loginLocation).toBeUndefined();
  });

  test("antigravity finds the standalone CLI sign-in", () => {
    const dir = join(home, ".gemini", "antigravity-cli");
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, "antigravity-oauth-token"),
      JSON.stringify({ token: { refresh_token: "r" } }),
    );
    expect(probeBilling("antigravity", { env: {}, home }).login).toBe("present");
  });

  test("a HOME in env is the probed home when no home is given", () => {
    const dir = join(home, ".gemini", "antigravity-cli");
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, "antigravity-oauth-token"),
      JSON.stringify({ token: { access_token: "a" } }),
    );
    expect(probeBilling("antigravity", { env: { HOME: home } }).login).toBe("present");
  });
});
