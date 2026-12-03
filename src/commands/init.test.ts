import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { removeDir } from "../../tests/helpers/remove-dir.ts";
import { createHarneryProgram, type EmitContext } from "../commander.ts";
import { stripJsonComments } from "../core/config.ts";
import {
  ReplayEventsV3,
  unknownDigestQueuedRowV3,
} from "../core/events/v3/__fixtures__/ledger-replay.ts";
import { canonicalJsonV3 } from "../core/events/v3/canonical.ts";
import {
  initializeEventLedgerV3,
  readEventV3ControlState,
  sha256V3,
} from "../core/events/v3/index.ts";
import { ADAPTER_SPECS } from "../core/hooks/adapter/events.ts";
import {
  type ClaudeHookGroup,
  diffWiring,
  hookCommandWindows,
} from "../core/hooks/adapter/wiring.ts";
import {
  codexHookReviewAction,
  eventLedgerV3RuntimeIssues,
  eventLedgerV3UnservableReason,
  initEventLedgerV3Replacement,
  resolveInitAdapters,
  stampBinName,
  stampWorkflowDefaults,
  wireHooks,
} from "./init.ts";

const HOOK = "harnery/bin/agent-hook";
// Claude Code exports CLAUDE_PROJECT_DIR to hook processes; init anchors the
// path on it so hooks survive the session shell `cd`ing away from the root.
const CLAUDE_HOOK = `"\${CLAUDE_PROJECT_DIR:-.}"/${HOOK}`;
// The wiring tests below assert the POSIX command form; on Windows init writes
// a native `node ".../run.mjs"` form instead, so they pin the platform.
const POSIX = { platform: "linux" } as const;
const CLAUDE = ADAPTER_SPECS["claude-code"];
const CURSOR = ADAPTER_SPECS.cursor;
const CODEX = ADAPTER_SPECS.codex;
const ANTIGRAVITY = ADAPTER_SPECS.antigravity;

test.skipIf(process.platform !== "win32")(
  "native source launcher initializes and checks a Windows project with spaces",
  () => {
    const root = mkdtempSync(join(tmpdir(), "harnery native consumer "));
    const launcher = join(import.meta.dir, "..", "..", "bin", "harn.mjs");
    try {
      const run = (...args: string[]) =>
        spawnSync(
          "node",
          [launcher, "init", "--project-root", root, "--adapter", "claude-code,codex", ...args],
          {
            encoding: "utf8",
            timeout: 30_000,
          },
        );
      const initialized = run();
      expect(`${initialized.stdout}${initialized.stderr}`).toContain("initialized event ledger V3");
      expect(initialized.status).toBe(0);
      const checked = run("--check");
      expect(`${checked.stdout}${checked.stderr}`).toContain("are current");
      expect(checked.status).toBe(0);
      const hooks = JSON.parse(readFileSync(join(root, ".codex", "hooks.json"), "utf8"));
      expect(hooks.hooks.SessionStart[0].hooks[0].commandWindows).toBe(
        "agent-hook session-start --adapter codex",
      );
    } finally {
      removeDir(root);
    }
  },
);

test("hooks.portableCommands makes init and --check agree on the shared form", () => {
  const root = mkdtempSync(join(tmpdir(), "harnery-portable-consumer-"));
  const launcher = join(import.meta.dir, "..", "..", "bin", "harn.mjs");
  try {
    mkdirSync(join(root, ".harnery"), { recursive: true });
    writeFileSync(
      join(root, ".harnery", "config.jsonc"),
      '{ "hooks": { "portableCommands": true } }\n',
    );
    const run = (...args: string[]) =>
      spawnSync(
        "node",
        [launcher, "init", "--project-root", root, "--adapter", "claude-code,codex", ...args],
        { encoding: "utf8", timeout: 30_000 },
      );
    const initialized = run();
    expect(initialized.status).toBe(0);
    const checked = run("--check");
    expect(`${checked.stdout}${checked.stderr}`).toContain("are current");
    expect(checked.status).toBe(0);
    const codex = JSON.parse(readFileSync(join(root, ".codex", "hooks.json"), "utf8"));
    expect(codex.hooks.SessionStart[0].hooks[0]).toMatchObject({
      command: "agent-hook session-start --adapter codex",
      commandWindows: "agent-hook session-start --adapter codex",
    });
    const claude = JSON.parse(readFileSync(join(root, ".claude", "settings.json"), "utf8"));
    expect(claude.hooks.SessionStart[0].hooks[0].command).toBe(
      "agent-hook session-start --adapter claude-code",
    );
  } finally {
    removeDir(root);
  }
}, 60_000);

/** Run with a PATH that carries no harness CLI, so installed-adapter detection is empty. */
async function withoutInstalledHarnesses<T>(fn: () => Promise<T>): Promise<T> {
  const previous = process.env.PATH;
  process.env.PATH = "/usr/bin:/bin";
  try {
    return await fn();
  } finally {
    process.env.PATH = previous;
  }
}

async function runInit(root: string, args: string[]): Promise<{ text: string; exitCode: number }> {
  const lines: string[] = [];
  let exitCode = 0;
  const emit = {
    text: (value: string) => lines.push(value),
    setExitCode: (value: number) => {
      exitCode = value;
    },
  } as unknown as EmitContext;
  await createHarneryProgram({ emit }).parseAsync(["init", "--project-root", root, ...args], {
    from: "user",
  });
  return { text: lines.join("\n"), exitCode };
}

describe("init --instructions-only", () => {
  const roots: string[] = [];

  afterEach(() => {
    for (const root of roots.splice(0)) removeDir(root);
  });

  const fixture = () => {
    const root = mkdtempSync(join(tmpdir(), "harnery-init-instructions-"));
    roots.push(root);
    return root;
  };

  test("writes the instruction bundle without creating or changing runtime wiring", async () => {
    const root = fixture();
    const settingsPath = join(root, ".codex", "hooks.json");
    const ledgerPath = join(root, ".harnery", "ledgers", "v3", "active.ndjson");
    mkdirSync(join(root, ".codex"), { recursive: true });
    mkdirSync(join(root, ".harnery", "ledgers", "v3"), { recursive: true });
    writeFileSync(settingsPath, "host-owned, intentionally not JSON\n");
    writeFileSync(ledgerPath, "existing-ledger\n");

    const result = await runInit(root, ["--adapter", "codex", "--instructions-only"]);

    expect(result.exitCode).toBe(0);
    expect(result.text).toContain("event ledger state were left unchanged");
    expect(readFileSync(settingsPath, "utf8")).toBe("host-owned, intentionally not JSON\n");
    expect(readFileSync(ledgerPath, "utf8")).toBe("existing-ledger\n");
    expect(existsSync(join(root, ".harnery", "config.jsonc"))).toBe(false);
    expect(existsSync(join(root, ".git", "hooks", "pre-commit"))).toBe(false);
    expect(readFileSync(join(root, "AGENTS.md"), "utf8")).toContain("harnery:begin instructions");
    expect(existsSync(join(root, ".agents", "skills", "harn-end", "SKILL.md"))).toBe(true);
  });

  test("check ignores absent runtime wiring and reports only instruction drift", async () => {
    const root = fixture();
    await runInit(root, ["--adapter", "codex", "--instructions-only"]);

    const fresh = await runInit(root, ["--adapter", "codex", "--instructions-only", "--check"]);
    expect(fresh.exitCode).toBe(0);
    expect(fresh.text).toContain("instructions + skills are current");
    expect(fresh.text).not.toContain("event ledger V3");
    expect(fresh.text).not.toContain("hooks.json");

    const agentsPath = join(root, "AGENTS.md");
    writeFileSync(
      agentsPath,
      readFileSync(agentsPath, "utf8").replace(
        /instructions v=[0-9a-f]+/,
        "instructions v=00000000",
      ),
    );
    const stale = await runInit(root, ["--adapter", "codex", "--instructions-only", "--check"]);
    expect(stale.exitCode).toBe(2);
    expect(stale.text).toContain("AGENTS.md block: stale");
    expect(stale.text).not.toContain("event ledger V3");
    expect(stale.text).not.toContain("hooks.json");
  });

  test("dry-run previews the bundle without writing any file", async () => {
    const root = fixture();
    const result = await runInit(root, [
      "--adapter",
      "claude-code",
      "--instructions-only",
      "--dry-run",
    ]);

    expect(result.exitCode).toBe(0);
    expect(result.text).toContain("no changes written");
    expect(existsSync(join(root, "AGENTS.md"))).toBe(false);
    expect(existsSync(join(root, "CLAUDE.md"))).toBe(false);
    expect(existsSync(join(root, ".claude"))).toBe(false);
    expect(existsSync(join(root, ".harnery"))).toBe(false);
  });
});

describe("init --adapter opencode", () => {
  const roots: string[] = [];

  afterEach(() => {
    for (const root of roots.splice(0)) removeDir(root);
  });

  const fixture = () => {
    const root = mkdtempSync(join(tmpdir(), "harnery-init-opencode-"));
    roots.push(root);
    return root;
  };

  async function runDeinit(
    root: string,
    args: string[],
  ): Promise<{ text: string; exitCode: number }> {
    const lines: string[] = [];
    let exitCode = 0;
    const emit = {
      text: (value: string) => lines.push(value),
      setExitCode: (value: number) => {
        exitCode = value;
      },
    } as unknown as EmitContext;
    const stdinIsTty = Object.getOwnPropertyDescriptor(process.stdin, "isTTY");
    Object.defineProperty(process.stdin, "isTTY", { value: false, configurable: true });
    try {
      await createHarneryProgram({ emit }).parseAsync(["deinit", "--project-root", root, ...args], {
        from: "user",
      });
    } finally {
      if (stdinIsTty) Object.defineProperty(process.stdin, "isTTY", stdinIsTty);
      else Reflect.deleteProperty(process.stdin, "isTTY");
    }
    return { text: lines.join("\n"), exitCode };
  }

  test("installs the plugin directory instead of a hooks map, with native AGENTS.md + skills", async () => {
    const root = fixture();
    const result = await runInit(root, ["--adapter", "opencode"]);
    expect(result.exitCode).toBe(0);
    expect(result.text).toContain("installed the opencode plugin at .opencode/plugins/harnery/");

    const entry = join(root, ".opencode", "plugins", "harnery", "index.ts");
    const config = join(root, ".opencode", "plugins", "harnery", "harnery.json");
    expect(readFileSync(entry, "utf8")).toMatch(
      /^\/\/ harnery:generated opencode-plugin v=[0-9a-f]{8};/,
    );
    expect(JSON.parse(readFileSync(config, "utf8"))).toEqual({
      schema: "harnery-opencode-plugin/v1",
      agentHook: "agent-hook",
    });
    // No settings-file hook map, no CLAUDE.md shim, skills in the vendor-neutral root.
    expect(existsSync(join(root, "opencode.json"))).toBe(false);
    expect(existsSync(join(root, "CLAUDE.md"))).toBe(false);
    expect(readFileSync(join(root, "AGENTS.md"), "utf8")).toContain("harnery:begin instructions");
    expect(existsSync(join(root, ".agents", "skills", "harn-end", "SKILL.md"))).toBe(true);
    expect(existsSync(join(root, ".claude", "skills"))).toBe(false);

    const check = await runInit(root, ["--adapter", "opencode", "--check"]);
    expect(check.exitCode).toBe(0);
    expect(check.text).toContain("are current");

    const again = await runInit(root, ["--adapter", "opencode"]);
    expect(again.exitCode).toBe(0);
    expect(again.text).toContain("opencode plugin already installed");
  });

  test("--check reports a hand-edited plugin as drift and a foreign file as an error", async () => {
    const root = fixture();
    await runInit(root, ["--adapter", "opencode"]);
    const entry = join(root, ".opencode", "plugins", "harnery", "index.ts");
    writeFileSync(entry, `${readFileSync(entry, "utf8")}\n// edited\n`);
    const stale = await runInit(root, ["--adapter", "opencode", "--check"]);
    expect(stale.exitCode).toBe(2);
    expect(stale.text).toContain("plugin source is stale");

    writeFileSync(entry, "export default { id: 'mine', setup() {} }\n");
    const foreign = await runInit(root, ["--adapter", "opencode", "--check"]);
    expect(foreign.exitCode).toBe(1);
    expect(foreign.text).toContain("without harnery's ownership header");
    const refused = await runInit(root, ["--adapter", "opencode"]);
    expect(refused.exitCode).toBe(1);
    expect(refused.text).toContain("refusing to overwrite");
    expect(readFileSync(entry, "utf8")).toContain("id: 'mine'");
  });

  test("deinit removes the owned plugin directory", async () => {
    const root = fixture();
    await runInit(root, ["--adapter", "opencode"]);
    const dry = await runDeinit(root, ["--adapter", "opencode", "--dry-run"]);
    expect(dry.text).toContain("would remove .opencode/plugins/harnery/");
    expect(existsSync(join(root, ".opencode", "plugins", "harnery", "index.ts"))).toBe(true);
    const result = await runDeinit(root, ["--adapter", "opencode"]);
    expect(result.exitCode).toBe(0);
    expect(result.text).toContain("removed .opencode/plugins/harnery/");
    expect(existsSync(join(root, ".opencode", "plugins", "harnery"))).toBe(false);
  });

  test("rejects an unknown adapter and names every accepted one", async () => {
    const root = fixture();
    const result = await runInit(root, ["--adapter", "unknown-harness"]);
    expect(result.exitCode).toBe(1);
    expect(result.text).toContain("claude-code | cursor | codex | opencode | antigravity");
  });
});

describe("init --adapter antigravity", () => {
  const roots: string[] = [];

  afterEach(() => {
    for (const root of roots.splice(0)) removeDir(root);
  });

  const fixture = () => {
    const root = mkdtempSync(join(tmpdir(), "harnery-init-antigravity-"));
    roots.push(root);
    return root;
  };

  async function runDeinit(
    root: string,
    args: string[],
  ): Promise<{ text: string; exitCode: number }> {
    const lines: string[] = [];
    let exitCode = 0;
    const emit = {
      text: (value: string) => lines.push(value),
      setExitCode: (value: number) => {
        exitCode = value;
      },
    } as unknown as EmitContext;
    const stdinIsTty = Object.getOwnPropertyDescriptor(process.stdin, "isTTY");
    Object.defineProperty(process.stdin, "isTTY", { value: false, configurable: true });
    try {
      await createHarneryProgram({ emit }).parseAsync(["deinit", "--project-root", root, ...args], {
        from: "user",
      });
    } finally {
      if (stdinIsTty) Object.defineProperty(process.stdin, "isTTY", stdinIsTty);
      else Reflect.deleteProperty(process.stdin, "isTTY");
    }
    return { text: lines.join("\n"), exitCode };
  }

  test("wires .agents/hooks.json under the harnery bucket and preserves sibling buckets on init/deinit", async () => {
    const root = fixture();
    const hooksPath = join(root, ".agents", "hooks.json");
    mkdirSync(join(root, ".agents"), { recursive: true });
    writeFileSync(
      hooksPath,
      `${JSON.stringify(
        {
          "lint-checker": {
            PostToolUse: [
              {
                matcher: "run_command",
                hooks: [{ type: "command", command: "./scripts/lint.sh", timeout: 10 }],
              },
            ],
          },
        },
        null,
        2,
      )}\n`,
    );

    const result = await runInit(root, ["--adapter", "antigravity"]);
    expect(result.exitCode).toBe(0);
    const settings = JSON.parse(readFileSync(hooksPath, "utf8")) as Record<string, unknown>;
    expect(settings["lint-checker"]).toBeDefined();
    const bucket = settings.harnery as Record<string, unknown[]>;
    expect(Object.keys(bucket).sort()).toEqual([
      "PostToolUse",
      "PreInvocation",
      "PreToolUse",
      "SessionStart",
      "Stop",
    ]);
    expect(bucket.SessionStart[0]).toEqual({
      type: "command",
      command: "agent-hook session-start --adapter antigravity",
      timeout: 20,
    });
    expect(bucket.PreToolUse[0]).toEqual({
      matcher: "*",
      hooks: [
        {
          type: "command",
          command: "agent-hook pre-tool-use --adapter antigravity",
          timeout: 20,
        },
      ],
    });
    expect(existsSync(join(root, "CLAUDE.md"))).toBe(false);
    expect(readFileSync(join(root, "AGENTS.md"), "utf8")).toContain("harnery:begin instructions");
    expect(existsSync(join(root, ".agents", "skills", "harn-end", "SKILL.md"))).toBe(true);

    const check = await runInit(root, ["--adapter", "antigravity", "--check"]);
    expect(check.exitCode).toBe(0);
    expect(check.text).toContain("are current");

    const deinit = await runDeinit(root, ["--adapter", "antigravity"]);
    expect(deinit.exitCode).toBe(0);
    const after = JSON.parse(readFileSync(hooksPath, "utf8")) as Record<string, unknown>;
    expect(after["lint-checker"]).toBeDefined();
    expect(after.harnery).toBeUndefined();
  });

  test("wireHooks resolves repo-relative hook paths from .agents/ for Antigravity", () => {
    const settings: Record<string, unknown> = {};
    const { wired, already } = wireHooks(
      settings as never,
      ANTIGRAVITY,
      HOOK,
      "antigravity",
      POSIX,
    );
    expect(wired).toBe(ANTIGRAVITY.events.length);
    expect(already).toBe(0);
    const bucket = (settings as { harnery: Record<string, unknown[]> }).harnery;
    expect(bucket.SessionStart[0]).toEqual({
      type: "command",
      command: "bash ../harnery/bin/agent-hook session-start --adapter antigravity",
      timeout: 20,
    });
    expect(bucket.PreToolUse[0]).toEqual({
      matcher: "*",
      hooks: [
        {
          type: "command",
          command: "bash ../harnery/bin/agent-hook pre-tool-use --adapter antigravity",
          timeout: 20,
        },
      ],
    });
    const second = wireHooks(settings as never, ANTIGRAVITY, HOOK, "antigravity", POSIX);
    expect(second.wired).toBe(0);
    expect(second.upgraded).toBe(0);
    expect(second.already).toBe(ANTIGRAVITY.events.length);
  });
});

describe("wireHooks: Claude Code", () => {
  test("wires every event into an empty settings object", () => {
    const settings: Record<string, unknown> = {};
    const { wired, already } = wireHooks(settings as never, CLAUDE, HOOK, "claude-code", POSIX);
    expect(wired).toBe(CLAUDE.events.length);
    expect(already).toBe(0);
    const hooks = (settings as { hooks: Record<string, unknown[]> }).hooks;
    expect(Object.keys(hooks).length).toBe(CLAUDE.events.length);
    expect(hooks.Stop[0]).toEqual({
      hooks: [{ type: "command", command: `bash ${CLAUDE_HOOK} stop --adapter claude-code` }],
    });
  });

  test("is idempotent: second pass wires nothing", () => {
    const settings: Record<string, unknown> = {};
    wireHooks(settings as never, CLAUDE, HOOK, "claude-code", POSIX);
    const second = wireHooks(settings as never, CLAUDE, HOOK, "claude-code", POSIX);
    expect(second.wired).toBe(0);
    expect(second.upgraded).toBe(0);
    expect(second.already).toBe(CLAUDE.events.length);
    const hooks = (settings as { hooks: Record<string, unknown[]> }).hooks;
    expect(hooks.Stop.length).toBe(1); // no duplicate groups appended
  });

  test("preserves unrelated hooks + an already-present harnery hook", () => {
    const settings = {
      hooks: {
        Stop: [
          {
            hooks: [{ type: "command", command: `bash ${CLAUDE_HOOK} stop --adapter claude-code` }],
          },
        ],
        Notification: [{ hooks: [{ type: "command", command: "echo keep-me" }] }],
      },
    };
    const { wired, already, upgraded } = wireHooks(
      settings as never,
      CLAUDE,
      HOOK,
      "claude-code",
      POSIX,
    );
    expect(already).toBe(1); // Stop
    expect(upgraded).toBe(0); // already canonical
    expect(wired).toBe(CLAUDE.events.length - 1);
    expect(settings.hooks.Stop.length).toBe(1); // not duplicated
    expect(settings.hooks.Notification[0].hooks[0].command).toBe("echo keep-me");
  });

  test("upgrades a stale bare-relative command in place (no duplicate entry)", () => {
    const settings = {
      hooks: {
        Stop: [
          { hooks: [{ type: "command", command: `bash ${HOOK} stop --adapter claude-code` }] },
        ],
      },
    };
    const { already, upgraded } = wireHooks(settings as never, CLAUDE, HOOK, "claude-code", POSIX);
    expect(already).toBe(1);
    expect(upgraded).toBe(1);
    expect(settings.hooks.Stop.length).toBe(1);
    expect(settings.hooks.Stop[0].hooks[0].command).toBe(
      `bash ${CLAUDE_HOOK} stop --adapter claude-code`,
    );
  });

  test("`stop` does not match `stop-failure` (trailing-space disambiguation)", () => {
    const settings = {
      hooks: {
        Stop: [
          {
            hooks: [{ type: "command", command: `bash ${CLAUDE_HOOK} stop --adapter claude-code` }],
          },
        ],
      },
    };
    wireHooks(settings as never, CLAUDE, HOOK, "claude-code", POSIX);
    const sf = (settings as never as { hooks: Record<string, unknown[]> }).hooks.StopFailure;
    expect(sf.length).toBe(1); // stop-failure was still wired
  });
});

describe("wireHooks: adapters without declared timeouts", () => {
  test("Claude Code keeps a hand-set timeout and adds none", () => {
    const settings = {
      hooks: {
        Stop: [
          {
            hooks: [
              { type: "command", command: `bash ${HOOK} stop --adapter claude-code`, timeout: 45 },
            ],
          },
        ],
      },
    };
    wireHooks(settings as never, CLAUDE, HOOK, "claude-code", POSIX);
    expect(settings.hooks.Stop[0]!.hooks[0]!.timeout).toBe(45);
    const fresh = (settings.hooks as Record<string, { hooks: { timeout?: number }[] }[]>)
      .SessionStart;
    expect(fresh![0]!.hooks[0]!.timeout).toBeUndefined();
  });
});

describe("wireHooks: Cursor", () => {
  test("uses the flat entry shape, sets version, and installs shell fallbacks without StopFailure", () => {
    const settings: Record<string, unknown> = {};
    const { wired, already } = wireHooks(settings as never, CURSOR, HOOK, "cursor", POSIX);
    expect(wired).toBe(CURSOR.events.length);
    expect(already).toBe(0);
    expect((settings as { version: number }).version).toBe(1);
    const hooks = (settings as { hooks: Record<string, unknown[]> }).hooks;
    // Flat `{ command }`, no inner `hooks` array.
    expect(hooks.stop[0]).toEqual({
      command: `bash ${HOOK} stop --adapter cursor`,
      loop_limit: 2,
    });
    expect(hooks.preCompact[0]).toEqual({ command: `bash ${HOOK} pre-compact --adapter cursor` });
    expect(hooks.beforeShellExecution[0]).toEqual({
      command: `bash ${HOOK} before-shell-execution --adapter cursor`,
    });
    expect(hooks.afterShellExecution[0]).toEqual({
      command: `bash ${HOOK} after-shell-execution --adapter cursor`,
    });
    expect(hooks.afterAgentResponse[0]).toEqual({
      command: `bash ${HOOK} after-agent-response --adapter cursor`,
    });
    expect(hooks.StopFailure).toBeUndefined(); // Cursor has no StopFailure event
  });

  test("is idempotent with the flat shape", () => {
    const settings: Record<string, unknown> = {};
    wireHooks(settings as never, CURSOR, HOOK, "cursor", POSIX);
    const second = wireHooks(settings as never, CURSOR, HOOK, "cursor", POSIX);
    expect(second.wired).toBe(0);
    expect(second.already).toBe(CURSOR.events.length);
    const hooks = (settings as { hooks: Record<string, unknown[]> }).hooks;
    expect(hooks.stop.length).toBe(1); // not duplicated
  });

  test("keeps the canonical shell fallback and preserves unrelated commands", () => {
    const settings = {
      version: 1,
      hooks: {
        beforeShellExecution: [
          { command: `bash ${HOOK} before-shell-execution --adapter cursor` },
          { command: "bash scripts/hooks/host-shell-check" },
        ],
      },
    };
    const result = wireHooks(settings as never, CURSOR, HOOK, "cursor", POSIX);
    expect(result.removed).toBe(0);
    expect(settings.hooks.beforeShellExecution).toEqual([
      { command: `bash ${HOOK} before-shell-execution --adapter cursor` },
      { command: "bash scripts/hooks/host-shell-check" },
    ]);
  });
});

describe("wireHooks: Codex", () => {
  test("requires explicit hook review before a fresh task", () => {
    const action = codexHookReviewAction("codex");
    expect(action).toContain("/hooks");
    expect(action).toContain("Settings > Hooks");
    expect(action).toContain("fresh task");
    expect(codexHookReviewAction("cursor")).toBeNull();
  });

  test("uses the Claude entry shape with PascalCase keys and no version", () => {
    const settings: Record<string, unknown> = {};
    const { wired } = wireHooks(settings as never, CODEX, HOOK, "codex", POSIX);
    expect(wired).toBe(CODEX.events.length);
    expect((settings as { version?: number }).version).toBeUndefined();
    const hooks = (settings as { hooks: Record<string, unknown[]> }).hooks;
    expect(hooks.SessionStart[0]).toEqual({
      hooks: [
        { type: "command", command: `bash ${HOOK} session-start --adapter codex`, timeout: 20 },
      ],
    });
    expect(hooks.PermissionRequest[0]).toEqual({
      hooks: [
        {
          type: "command",
          command: `bash ${HOOK} permission-request --adapter codex`,
          timeout: 20,
        },
      ],
    });
  });

  test("bounds every hook with a timeout, shorter for SessionEnd", () => {
    const settings: Record<string, unknown> = {};
    wireHooks(settings as never, CODEX, HOOK, "codex", POSIX);
    const hooks = (settings as { hooks: Record<string, { hooks: { timeout?: number }[] }[]> })
      .hooks;
    for (const { settingsKey, subcommand } of CODEX.events) {
      expect(hooks[settingsKey]![0]!.hooks[0]!.timeout).toBe(subcommand === "session-end" ? 3 : 20);
    }
  });

  test("adds a missing timeout to an existing entry, then is idempotent", () => {
    const settings: { hooks: { PreToolUse: ClaudeHookGroup[] } } = {
      hooks: {
        PreToolUse: [
          {
            hooks: [
              { type: "command", command: `bash ${HOOK} pre-tool-use --adapter codex` },
              { type: "command", command: "echo keep-me" },
            ],
          },
        ],
      },
    };
    const first = wireHooks(settings as never, CODEX, HOOK, "codex", POSIX);
    expect(first.upgraded).toBe(1);
    expect(settings.hooks.PreToolUse[0]!.hooks[0]).toEqual({
      type: "command",
      command: `bash ${HOOK} pre-tool-use --adapter codex`,
      timeout: 20,
    });
    expect(settings.hooks.PreToolUse[0]!.hooks[1]).toEqual({
      type: "command",
      command: "echo keep-me",
    });
    const second = wireHooks(settings as never, CODEX, HOOK, "codex", POSIX);
    expect(second).toMatchObject({ wired: 0, upgraded: 0, removed: 0 });
    expect(
      diffWiring(settings as never, CODEX, { agentHookPath: HOOK, adapter: "codex", ...POSIX })
        .stale,
    ).toEqual([]);
  });

  test("keeps current SessionEnd and removes legacy Codex events", () => {
    const settings = {
      description: "coord hooks",
      hooks: {
        SessionEnd: [
          { hooks: [{ type: "command", command: `bash ${HOOK} session-end --adapter codex` }] },
          { hooks: [{ type: "command", command: "echo keep-me" }] },
        ],
        StopFailure: [
          { hooks: [{ type: "command", command: `bash ${HOOK} stop-failure --adapter codex` }] },
        ],
      },
    };
    const { removed } = wireHooks(settings as never, CODEX, HOOK, "codex", POSIX);
    expect(removed).toBe(1);
    expect(settings.hooks.SessionEnd).toHaveLength(2);
    expect(settings.hooks.SessionEnd[0]!.hooks[0]!.command).toContain(
      "session-end --adapter codex",
    );
    expect(settings.hooks.SessionEnd[1]!.hooks[0]!.command).toBe("echo keep-me");
    expect((settings.hooks as Record<string, unknown>).StopFailure).toBeUndefined();
  });

  test("an opted-in project gets commandWindows on every Codex hook, in a fixed key order", () => {
    const settings: Record<string, unknown> = {};
    const options = { windowsBridgeEntryPoint: "codex-wsl-hook" };
    wireHooks(settings as never, CODEX, HOOK, "codex", options);
    const hooks = (settings as { hooks: Record<string, ClaudeHookGroup[]> }).hooks;
    for (const { settingsKey, subcommand } of CODEX.events) {
      const handler = hooks[settingsKey]![0]!.hooks[0]!;
      expect(handler.commandWindows).toBe(
        hookCommandWindows(CODEX, HOOK, subcommand, "codex", "codex-wsl-hook"),
      );
      expect(Object.keys(handler)).toEqual(["type", "command", "commandWindows", "timeout"]);
    }
    const again = wireHooks(settings as never, CODEX, HOOK, "codex", options);
    expect(again).toMatchObject({ wired: 0, upgraded: 0, removed: 0 });
    expect(
      diffWiring(settings as never, CODEX, { agentHookPath: HOOK, adapter: "codex", ...options })
        .stale,
    ).toEqual([]);
  });

  test("opting out removes commandWindows and keeps other handlers untouched", () => {
    const settings = {
      hooks: {
        Stop: [
          {
            hooks: [
              {
                type: "command",
                command: `bash ${HOOK} stop --adapter codex`,
                commandWindows: "old",
                timeout: 20,
              },
              { type: "command", command: "echo keep-me", commandWindows: "echo keep-me-too" },
            ],
          },
        ],
      },
    } as { hooks: { Stop: ClaudeHookGroup[] } };
    const result = wireHooks(settings as never, CODEX, HOOK, "codex", POSIX);
    expect(result.upgraded).toBe(1);
    expect(settings.hooks.Stop[0]!.hooks[0]).toEqual({
      type: "command",
      command: `bash ${HOOK} stop --adapter codex`,
      timeout: 20,
    });
    expect(settings.hooks.Stop[0]!.hooks[1]!.commandWindows).toBe("echo keep-me-too");
  });

  test("portableCommands writes identical files on Windows and POSIX", () => {
    const written = (
      platform: NodeJS.Platform,
      spec: typeof CODEX,
      adapter: "codex" | "claude-code",
    ) => {
      const settings: Record<string, unknown> = {};
      wireHooks(settings as never, spec, "agent-hook", adapter, {
        platform,
        portableCommands: true,
      });
      return settings as { hooks: Record<string, ClaudeHookGroup[]> };
    };
    for (const [spec, adapter] of [
      [CODEX, "codex"],
      [CLAUDE, "claude-code"],
    ] as const) {
      const windows = written("win32", spec, adapter);
      expect(written("linux", spec, adapter)).toEqual(windows);
      expect(written("darwin", spec, adapter)).toEqual(windows);
      const handler = windows.hooks.Stop![0]!.hooks[0]!;
      expect(handler.command).toBe(`agent-hook stop --adapter ${adapter}`);
      expect(handler.commandWindows).toBe(
        adapter === "codex" ? "agent-hook stop --adapter codex" : undefined,
      );
      for (const platform of ["win32", "linux"] as const) {
        const again = wireHooks(windows as never, spec, "agent-hook", adapter, {
          platform,
          portableCommands: true,
        });
        expect(again).toMatchObject({ wired: 0, upgraded: 0, removed: 0 });
      }
    }
  });

  test("portableCommands upgrades a POSIX-form file to the shared form", () => {
    const settings: Record<string, unknown> = {};
    wireHooks(settings as never, CODEX, HOOK, "codex", { platform: "linux" });
    const stop = () =>
      (settings as { hooks: Record<string, ClaudeHookGroup[]> }).hooks.Stop![0]!.hooks[0]!;
    expect(stop().command).toBe(`bash ${HOOK} stop --adapter codex`);
    expect(stop().commandWindows).toBeUndefined();
    const result = wireHooks(settings as never, CODEX, "agent-hook", "codex", {
      platform: "linux",
      portableCommands: true,
    });
    expect(result.upgraded).toBe(CODEX.events.length);
    expect(stop()).toEqual({
      type: "command",
      command: "agent-hook stop --adapter codex",
      commandWindows: "agent-hook stop --adapter codex",
      timeout: 20,
    });
  });

  test("Claude Code never gets commandWindows, even with the option set", () => {
    const settings: Record<string, unknown> = {};
    wireHooks(settings as never, CLAUDE, HOOK, "claude-code", {
      windowsBridgeEntryPoint: "codex-wsl-hook",
    });
    const hooks = (settings as { hooks: Record<string, ClaudeHookGroup[]> }).hooks;
    expect(hooks.Stop![0]!.hooks[0]!.commandWindows).toBeUndefined();
  });

  test("wires the current SessionEnd lifecycle event", () => {
    const settings: Record<string, unknown> = {};
    wireHooks(settings as never, CODEX, HOOK, "codex", POSIX);
    const hooks = (settings as { hooks: Record<string, unknown[]> }).hooks;
    expect(hooks.SessionEnd).toHaveLength(1);
  });
});

describe("wireHooks: migration cleanup", () => {
  test("deduplicates repeated Harnery commands while keeping host handlers in a mixed group", () => {
    const command = `bash ${CLAUDE_HOOK} session-start --adapter claude-code`;
    const settings = {
      hooks: {
        SessionStart: [
          {
            hooks: [
              { type: "command", command },
              { type: "command", command: "bash scripts/hooks/host-start" },
              { type: "command", command },
            ],
          },
          { hooks: [{ type: "command", command }] },
        ],
      },
    };
    const result = wireHooks(settings as never, CLAUDE, HOOK, "claude-code", POSIX);
    expect(result.removed).toBe(2);
    expect(settings.hooks.SessionStart).toHaveLength(1);
    expect(settings.hooks.SessionStart[0]!.hooks.map((hook) => hook.command)).toEqual([
      command,
      "bash scripts/hooks/host-start",
    ]);
  });

  test("moves a Harnery subcommand off the wrong event and preserves that event's host handler", () => {
    const settings = {
      hooks: {
        Stop: [
          {
            hooks: [
              { type: "command", command: `bash ${HOOK} pre-compact --adapter claude-code` },
              { type: "command", command: "echo host-stop" },
            ],
          },
        ],
      },
    };
    const result = wireHooks(settings as never, CLAUDE, HOOK, "claude-code", POSIX);
    expect(result.removed).toBe(1);
    expect(settings.hooks.Stop[0]!.hooks[0]!.command).toBe("echo host-stop");
    expect((settings.hooks as Record<string, unknown[]>).PreCompact).toHaveLength(1);
  });

  test("preserves Cursor metadata on the surviving canonical entry", () => {
    const settings = {
      version: 1,
      hooks: {
        stop: [
          { command: `bash ${HOOK} stop --adapter cursor`, loop_limit: 2 },
          { command: `bash ${HOOK} stop --adapter cursor` },
        ],
      },
    };
    const result = wireHooks(settings as never, CURSOR, HOOK, "cursor", POSIX);
    expect(result.removed).toBe(1);
    expect(settings.hooks.stop).toEqual([
      { command: `bash ${HOOK} stop --adapter cursor`, loop_limit: 2 },
    ]);
  });

  test("pins Cursor stop followups to loop_limit 2 and upgrades a missing cap", () => {
    const settings: {
      version: number;
      hooks: { stop: Array<{ command: string; loop_limit?: number }> };
    } = {
      version: 1,
      hooks: {
        stop: [{ command: `bash ${HOOK} stop --adapter cursor` }],
      },
    };
    const result = wireHooks(settings as never, CURSOR, HOOK, "cursor", POSIX);
    expect(result.upgraded).toBeGreaterThan(0);
    expect(settings.hooks.stop).toEqual([
      { command: `bash ${HOOK} stop --adapter cursor`, loop_limit: 2 },
    ]);
    const second = wireHooks(settings as never, CURSOR, HOOK, "cursor", POSIX);
    expect(second.upgraded).toBe(0);
    expect(second.already).toBe(CURSOR.events.length);
  });
});

describe("event ledger V3 init compatibility", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) removeDir(dir);
  });

  test("init leaves an epoch with an unknown schema in place and names the replace command", async () => {
    const root = mkdtempSync(join(tmpdir(), "harnery-init-v3-unknown-"));
    dirs.push(root);
    initializeEventLedgerV3({
      coordRoot: root,
      harneryBuild: "fixture",
      hostBuild: "fixture",
      configDigest: sha256V3("config"),
      approvalRecordId: "test-init-unknown",
      now: () => new Date("2026-08-18T12:00:00.000Z"),
    });
    const events = new ReplayEventsV3();
    const session = events.session("newer");
    const active = join(root, ".harnery", "ledgers", "v3", "active.ndjson");
    appendFileSync(active, `${canonicalJsonV3(unknownDigestQueuedRowV3(events, session))}\n`);
    const before = readFileSync(active, "utf8");
    const control = readEventV3ControlState(root);
    expect(control).toEqual({ state: "invalid", reason: "epoch_schema_unknown" });
    expect(eventLedgerV3RuntimeIssues(control)).toEqual([]);
    expect(eventLedgerV3UnservableReason(control)).toBe("epoch_schema_unknown");

    const result = await runInit(root, ["--adapter", "codex"]);

    expect(result.text).toContain("event ledger V3 is invalid (epoch_schema_unknown)");
    expect(result.text).toContain("ledger-v3 initialize --force-new-epoch --yes");
    expect(readFileSync(active, "utf8")).toBe(before);
    expect(existsSync(join(root, ".harnery", "ledgers", "v3-archives"))).toBeFalse();
  });

  test("names a refreshable schema verdict as a runtime issue", () => {
    expect(
      eventLedgerV3RuntimeIssues({
        state: "invalid",
        reason: "genesis_schema_digest_incompatible",
      }),
    ).toEqual(["schema digest"]);
    expect(
      eventLedgerV3UnservableReason({
        state: "invalid",
        reason: "genesis_schema_digest_incompatible",
      }),
    ).toBeUndefined();
  });

  test("keeps the active epoch when only the live producer build changes", () => {
    const root = mkdtempSync(join(tmpdir(), "harnery-init-v3-runtime-"));
    dirs.push(root);
    const initialized = initializeEventLedgerV3({
      coordRoot: root,
      harneryBuild: "fixture",
      hostBuild: "fixture",
      configDigest: sha256V3("config"),
      approvalRecordId: "test-init-runtime",
      now: () => new Date("2026-08-18T12:00:00.000Z"),
    });
    expect(eventLedgerV3RuntimeIssues(initialized.control)).toEqual([]);

    const afterUpgrade = initializeEventLedgerV3({
      coordRoot: root,
      harneryBuild: "next-build",
      hostBuild: "fixture",
      configDigest: sha256V3("config"),
      approvalRecordId: "test-init-runtime-upgrade",
      replacement: initEventLedgerV3Replacement(),
      now: () => new Date("2026-08-18T12:01:00.000Z"),
    });

    expect(afterUpgrade.initialized).toBeFalse();
    expect(afterUpgrade.archived_epoch).toBeUndefined();
    expect(afterUpgrade.control.genesis).toEqual(initialized.control.genesis);
  });
});

describe("stampBinName", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const d of dirs.splice(0)) removeDir(d);
  });
  const cfgPath = () => {
    const d = mkdtempSync(join(tmpdir(), "harnery-stamp-"));
    dirs.push(d);
    return join(d, "config.jsonc");
  };
  const parse = (p: string) => JSON.parse(stripJsonComments(readFileSync(p, "utf8")));

  test("creates a commented stub when config is absent", () => {
    const p = cfgPath();
    const action = stampBinName(p, "acme", false);
    expect(action).toContain("stamped");
    expect(parse(p)).toEqual({ binName: "acme" });
    expect(readFileSync(p, "utf8")).toContain("//"); // keeps the explanatory comment
  });

  test("no-op when binName already matches", () => {
    const p = cfgPath();
    writeFileSync(p, `{ "binName": "acme" }`);
    expect(stampBinName(p, "acme", false)).toBeNull();
  });

  test("swaps an existing differing value, preserving comments", () => {
    const p = cfgPath();
    writeFileSync(p, `{\n  // host\n  "binName": "old"\n}`);
    const action = stampBinName(p, "myapp", false);
    expect(action).toContain("updated");
    expect(parse(p)).toEqual({ binName: "myapp" });
    expect(readFileSync(p, "utf8")).toContain("// host");
  });

  test("splices binName as first key, preserving a files section + comments", () => {
    const p = cfgPath();
    writeFileSync(p, `{\n  // policy\n  "files": { "deny_globs": ["**/*.secret"] }\n}\n`);
    const action = stampBinName(p, "acme", false);
    expect(action).toContain("added");
    const parsed = parse(p);
    expect(parsed.binName).toBe("acme");
    expect(parsed.files).toEqual({ deny_globs: ["**/*.secret"] });
    expect(readFileSync(p, "utf8")).toContain("// policy");
  });

  test("dry-run reports without writing", () => {
    const p = cfgPath();
    const action = stampBinName(p, "acme", true);
    expect(action).toContain("would");
    expect(existsSync(p)).toBe(false);
  });
});

describe("stampWorkflowDefaults", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const d of dirs.splice(0)) removeDir(d);
  });
  const cfgPath = () => {
    const d = mkdtempSync(join(tmpdir(), "harnery-wfstamp-"));
    dirs.push(d);
    return join(d, "config.jsonc");
  };
  const parse = (p: string) => JSON.parse(stripJsonComments(readFileSync(p, "utf8")));

  test("creates a commented stub when config is absent", () => {
    const p = cfgPath();
    const action = stampWorkflowDefaults(p, false);
    expect(action).toContain("pinned");
    expect(parse(p)).toEqual({ workflow: { subscriptionOnly: true } });
    expect(readFileSync(p, "utf8")).toContain("HARNERY_WORKFLOW_SUBSCRIPTION_ONLY=0");
  });

  test("splices the pin as first key, preserving binName + comments", () => {
    const p = cfgPath();
    writeFileSync(p, `{\n  // host\n  "binName": "acme"\n}\n`);
    const action = stampWorkflowDefaults(p, false);
    expect(action).toContain("pinned");
    expect(parse(p)).toEqual({ workflow: { subscriptionOnly: true }, binName: "acme" });
    expect(readFileSync(p, "utf8")).toContain("// host");
  });

  test("a workflow key of ANY shape is a deliberate choice: never touched", () => {
    const p = cfgPath();
    writeFileSync(p, `{ "workflow": { "subscriptionOnly": false } }`);
    expect(stampWorkflowDefaults(p, false)).toBeNull();
    expect(parse(p)).toEqual({ workflow: { subscriptionOnly: false } });
    writeFileSync(p, `{ "workflow": {} }`);
    expect(stampWorkflowDefaults(p, false)).toBeNull();
  });

  test("unparseable config is skipped, not clobbered", () => {
    const p = cfgPath();
    writeFileSync(p, `{ not json`);
    const action = stampWorkflowDefaults(p, false);
    expect(action).toContain("skipped");
    expect(readFileSync(p, "utf8")).toBe(`{ not json`);
  });

  test("dry-run reports without writing", () => {
    const p = cfgPath();
    const action = stampWorkflowDefaults(p, true);
    expect(action).toContain("would");
    expect(existsSync(p)).toBe(false);
  });
});

describe("init adapter set", () => {
  const roots: string[] = [];

  afterEach(() => {
    for (const root of roots.splice(0)) removeDir(root);
  });

  const fixture = () => {
    const root = mkdtempSync(join(tmpdir(), "harnery-init-adapters-"));
    roots.push(root);
    return root;
  };

  test("parses explicit flags, repeats, and all", () => {
    expect(resolveInitAdapters("/nonexistent", ["opencode"]).adapters).toEqual(["opencode"]);
    expect(resolveInitAdapters("/nonexistent", ["claude-code", "opencode"]).adapters).toEqual([
      "claude-code",
      "opencode",
    ]);
    expect(resolveInitAdapters("/nonexistent", ["all"]).adapters).toEqual([
      "claude-code",
      "cursor",
      "codex",
      "opencode",
      "antigravity",
    ]);
    const bad = resolveInitAdapters("/nonexistent", ["bogus"]);
    expect(bad.error).toContain("Unknown adapter 'bogus'");
    expect(bad.error).toContain("all");
  });

  test("defaults to installed harnesses plus wired adapters, else claude-code", async () => {
    const root = fixture();
    expect(resolveInitAdapters(root, [], []).adapters).toEqual(["claude-code"]);
    expect(resolveInitAdapters(root, [], ["opencode"]).adapters).toEqual(["opencode"]);
    await runInit(root, ["--adapter", "cursor"]);
    // Committed wiring keeps refreshing even when its CLI is not on PATH.
    expect(resolveInitAdapters(root, [], []).adapters).toEqual(["cursor"]);
    // Installed and wired union, in canonical adapter order.
    expect(resolveInitAdapters(root, [], ["opencode"]).adapters).toEqual(["cursor", "opencode"]);
  });

  test("plain init refreshes every wired adapter, including a stale opencode plugin", async () => {
    const root = fixture();
    await runInit(root, ["--adapter", "claude-code"]);
    await runInit(root, ["--adapter", "opencode"]);
    const entry = join(root, ".opencode", "plugins", "harnery", "index.ts");
    writeFileSync(entry, `${readFileSync(entry, "utf8")}// edited\n`);

    const result = await withoutInstalledHarnesses(() => runInit(root, []));
    expect(result.exitCode).toBe(0);
    // init prints the settings path with the platform's separator.
    expect(result.text).toMatch(/\.claude[\\/]settings\.json/);
    expect(result.text).toContain("refreshed the opencode plugin");
    expect(readFileSync(entry, "utf8")).not.toContain("// edited");
  });

  test("--adapter all wires every adapter in one pass", async () => {
    const root = fixture();
    const result = await runInit(root, ["--adapter", "all"]);
    expect(result.exitCode).toBe(0);
    expect(existsSync(join(root, ".claude", "settings.json"))).toBe(true);
    expect(existsSync(join(root, ".cursor", "hooks.json"))).toBe(true);
    expect(existsSync(join(root, ".codex", "hooks.json"))).toBe(true);
    expect(existsSync(join(root, ".opencode", "plugins", "harnery", "index.ts"))).toBe(true);
    expect(existsSync(join(root, ".agents", "hooks.json"))).toBe(true);

    const check = await runInit(root, ["--adapter", "all", "--check"]);
    expect(check.exitCode).toBe(0);
  });

  test("plain init wires harnesses detected as installed on PATH", async () => {
    const root = fixture();
    const bin = mkdtempSync(join(tmpdir(), "harnery-init-shims-"));
    try {
      const windows = process.platform === "win32";
      for (const name of ["claude", "opencode"]) {
        // Windows finds a `.cmd` shim through PATHEXT; elsewhere an executable script.
        const shim = join(bin, windows ? `${name}.cmd` : name);
        writeFileSync(shim, windows ? "@exit /b 0\r\n" : "#!/bin/sh\nexit 0\n");
        if (!windows) chmodSync(shim, 0o755);
      }
      const previous = process.env.PATH;
      const system = windows
        ? [join(process.env.SystemRoot ?? "C:\\Windows", "System32")]
        : ["/usr/bin", "/bin"];
      process.env.PATH = [bin, ...system].join(delimiter);
      let result: { text: string; exitCode: number };
      try {
        result = await runInit(root, []);
      } finally {
        process.env.PATH = previous;
      }
      expect(result.exitCode).toBe(0);
      expect(existsSync(join(root, ".claude", "settings.json"))).toBe(true);
      expect(existsSync(join(root, ".opencode", "plugins", "harnery", "index.ts"))).toBe(true);
      expect(existsSync(join(root, ".cursor", "hooks.json"))).toBe(false);
      expect(existsSync(join(root, ".codex", "hooks.json"))).toBe(false);
    } finally {
      removeDir(bin);
    }
  });

  test("reports an unknown adapter with the accepted set", async () => {
    const root = fixture();
    const result = await runInit(root, ["--adapter", "bogus"]);
    expect(result.exitCode).toBe(1);
    expect(result.text).toContain("Unknown adapter 'bogus'");
    expect(result.text).toContain("all");
  });
});
