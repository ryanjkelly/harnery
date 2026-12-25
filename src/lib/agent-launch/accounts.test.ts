import { afterEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { expectPathPermissions, makeFixtureParent } from "../../../tests/helpers/private-path.ts";
import { restoreProcessEnv } from "../../../tests/helpers/restore-env.ts";
import { createPrivateWindowsTree } from "../windows-private-file.ts";
import {
  accountLaunchEnv,
  agentHomeBase,
  copySignInToken,
  STALE_AGENT_HOME_MS,
  sweepStaleAgentHomes,
} from "./accounts.ts";

const made: string[] = [];
function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  made.push(dir);
  return dir;
}
afterEach(() => {
  for (const d of made.splice(0)) rmSync(d, { recursive: true, force: true });
});

const TOKEN = JSON.stringify({
  token: { access_token: "fixture-access", refresh_token: "fixture-refresh" },
});

/** A T3 Code profile (`<home>/antigravity-acp/…`) or a standalone agy home (`<home>/.gemini/antigravity-cli/…`). */
function account(layout: "t3" | "standalone"): string {
  const home = tempDir("agy-account-");
  const rel = layout === "t3" ? "antigravity-acp" : join(".gemini", "antigravity-cli");
  const p = join(home, rel, "antigravity-oauth-token");
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, TOKEN);
  return home;
}

/** An environment whose runtime folder is a fresh temporary directory. */
function runtimeEnv(): Record<string, string> {
  return { XDG_RUNTIME_DIR: tempDir("xdg-runtime-") };
}

describe("accountLaunchEnv", () => {
  test("Claude Code and Codex get their locator variable; Cursor and OpenCode get nothing", () => {
    expect(accountLaunchEnv("claude-code", { home: "/acct/claude" }).env).toEqual({
      CLAUDE_CONFIG_DIR: "/acct/claude",
    });
    expect(accountLaunchEnv("codex", { home: "/acct/codex" }).env).toEqual({
      CODEX_HOME: "/acct/codex",
    });
    expect(accountLaunchEnv("cursor", { home: "/acct/cursor" }).env).toEqual({});
    expect(accountLaunchEnv("opencode", { home: "/acct/oc" }).env).toEqual({});
  });

  for (const layout of ["t3", "standalone"] as const) {
    test(`Antigravity (${layout}) gets an isolated HOME and token copy under XDG_RUNTIME_DIR`, () => {
      const env = runtimeEnv();
      const launch = accountLaunchEnv(
        "antigravity",
        { home: account(layout) },
        { readOnly: true, env },
      );
      const home = launch.env.HOME;
      expect(home).toBeDefined();
      expect(launch.env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE).toBe("true");
      const base = join(env.XDG_RUNTIME_DIR, "harnery-agy");
      expect(dirname(home as string)).toBe(base);
      const copy = join(home as string, ".gemini", "antigravity-cli", "antigravity-oauth-token");
      expectPathPermissions(
        [base, 0o700],
        [home as string, 0o700],
        [dirname(dirname(copy)), 0o700],
        [dirname(copy), 0o700],
        [copy, 0o600],
      );
      expect(readFileSync(copy, "utf8")).toBe(TOKEN);

      launch.cleanup();
      expect(existsSync(home as string)).toBe(false);
      launch.cleanup();
    });
  }

  test("the original sign-in is only read", () => {
    const acct = account("t3");
    const src = join(acct, "antigravity-acp", "antigravity-oauth-token");
    const before = statSync(src).mtimeMs;
    const launch = accountLaunchEnv(
      "antigravity",
      { home: acct },
      { readOnly: true, env: runtimeEnv() },
    );
    launch.cleanup();
    expect(readFileSync(src, "utf8")).toBe(TOKEN);
    expect(statSync(src).mtimeMs).toBe(before);
  });

  test("Antigravity refuses a writing launch or one with a shell", () => {
    const acct = { home: account("t3") };
    const env = runtimeEnv();
    expect(() => accountLaunchEnv("antigravity", acct, { env })).toThrow(
      /read-only launch without a shell/,
    );
    expect(() => accountLaunchEnv("antigravity", acct, { readOnly: false, env })).toThrow(
      /read-only/,
    );
    expect(() =>
      accountLaunchEnv("antigravity", acct, { readOnly: true, shell: true, env }),
    ).toThrow(/without a shell/);
    expect(existsSync(join(env.XDG_RUNTIME_DIR, "harnery-agy"))).toBe(false);
  });

  test("Antigravity throws when the account has no sign-in", () => {
    const empty = tempDir("agy-empty-");
    expect(() =>
      accountLaunchEnv("antigravity", { home: empty }, { readOnly: true, env: runtimeEnv() }),
    ).toThrow(/no Antigravity sign-in/);
  });

  test("sweeps stale copies at launch and keeps fresh ones", () => {
    const env = runtimeEnv();
    const old = accountLaunchEnv("antigravity", { home: account("t3") }, { readOnly: true, env });
    const oldHome = old.env.HOME as string;
    const longAgo = new Date(Date.now() - STALE_AGENT_HOME_MS - 60_000);
    utimesSync(
      join(oldHome, ".gemini", "antigravity-cli", "antigravity-oauth-token"),
      longAgo,
      longAgo,
    );
    utimesSync(oldHome, longAgo, longAgo);

    const fresh = accountLaunchEnv(
      "antigravity",
      { home: account("standalone") },
      { readOnly: true, env },
    );
    expect(existsSync(oldHome)).toBe(false);
    expect(existsSync(fresh.env.HOME as string)).toBe(true);
    fresh.cleanup();
  });
});

describe("copySignInToken", () => {
  test.if(process.platform === "win32")(
    "the module-free Windows writer handles empty input and input larger than a pipe buffer",
    () => {
      const dir = tempDir("agy-copy-");
      const src = join(dir, "src");
      for (const size of [0, 256 * 1024]) {
        const bytes = Buffer.alloc(size, Buffer.from([0, 10, 13, 128, 255]));
        const dst = join(dir, `copy-${size}`);
        writeFileSync(src, bytes);
        copySignInToken(src, dst);
        expect(readFileSync(dst).equals(bytes)).toBe(true);
        expectPathPermissions([dst, 0o600]);
      }
    },
    20_000,
  );

  for (const shared of [false, true]) {
    const kind = shared ? "shared" : "private";
    test(`copies exclusively with owner-only access under a ${kind} parent`, () => {
      const dir = tempDir("agy-copy-");
      const src = join(dir, "src");
      const parent = join(dir, kind);
      makeFixtureParent(parent, shared);
      const dst = join(parent, "dst");
      const bytes = Buffer.from([0, 10, 13, 128, 255]);
      writeFileSync(src, bytes);
      copySignInToken(src, dst);
      expectPathPermissions([dst, 0o600]);
      writeFileSync(src, "replacement");
      expect(() => copySignInToken(src, dst)).toThrow(/EEXIST/);
      expect(readFileSync(dst)).toEqual(bytes);
    }, 20_000);
  }
});

describe("sweepStaleAgentHomes", () => {
  test("removes only folders older than maxAgeMs", () => {
    const env = runtimeEnv();
    const base = agentHomeBase(env);
    const stale = join(base, "run-stale");
    const recent = join(base, "run-recent");
    mkdirSync(stale, { recursive: true });
    mkdirSync(recent, { recursive: true });
    const now = Date.now();
    const old = new Date(now - 2 * 60 * 60 * 1000);
    utimesSync(stale, old, old);

    const removed = sweepStaleAgentHomes({ maxAgeMs: 60 * 60 * 1000, now, env });
    expect(removed).toEqual([stale]);
    expect(existsSync(recent)).toBe(true);
  });

  test("a missing base folder sweeps nothing", () => {
    expect(sweepStaleAgentHomes({ env: runtimeEnv() })).toEqual([]);
  });
});

describe("agentHomeBase", () => {
  test.if(process.platform === "win32")(
    "a run folder collision never adopts or removes an existing private tree",
    () => {
      const base = agentHomeBase(runtimeEnv());
      makeFixtureParent(base, false);
      const home = join(base, "run-existing");
      const folders = [".gemini", "antigravity-cli"];
      createPrivateWindowsTree(home, folders);
      const marker = join(home, ...folders, "marker");
      writeFileSync(marker, "original");
      expect(() => createPrivateWindowsTree(home, ["other"])).toThrow(/owner-only Windows access/);
      expect(readFileSync(marker, "utf8")).toBe("original");
      expect(readdirSync(home)).toEqual([".gemini"]);
      expect(readdirSync(base)).toEqual(["run-existing"]);
    },
  );

  test.if(process.platform === "win32")(
    "refuses an existing shared base before sweeping it",
    () => {
      const env = runtimeEnv();
      const base = agentHomeBase(env);
      makeFixtureParent(base, true);
      const other = join(base, "run-existing");
      mkdirSync(other);
      const acct = { home: account("t3") };
      expect(() =>
        accountLaunchEnv("antigravity", acct, { readOnly: true, env, maxAgeMs: -1 }),
      ).toThrow(/new private folder owned by the current user/);
      expect(existsSync(other)).toBe(true);
    },
  );

  test("falls back to the temporary folder when XDG_RUNTIME_DIR is unset or unusable", () => {
    const fallback = join(tmpdir(), `harnery-agy-${process.getuid?.() ?? "user"}`);
    expect(agentHomeBase({})).toBe(fallback);
    expect(agentHomeBase({ XDG_RUNTIME_DIR: join(tmpdir(), "does-not-exist") })).toBe(fallback);
  });

  test("an Antigravity launch without XDG_RUNTIME_DIR uses an isolated fallback folder", () => {
    // Never sweep or delete the real user's shared fallback directory.
    const root = tempDir("agy-fallback-");
    const saved = { ...process.env };
    try {
      Object.assign(process.env, { TEMP: root, TMP: root, TMPDIR: root });
      const base = join(root, `harnery-agy-${process.getuid?.() ?? "user"}`);
      expect(agentHomeBase({})).toBe(base);
      const launch = accountLaunchEnv(
        "antigravity",
        { home: account("t3") },
        { readOnly: true, env: {} },
      );
      expect(dirname(launch.env.HOME as string)).toBe(base);
      expectPathPermissions([base, 0o700]);
      launch.cleanup();
    } finally {
      restoreProcessEnv(saved);
    }
  });
});
