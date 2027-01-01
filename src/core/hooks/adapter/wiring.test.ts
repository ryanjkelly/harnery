/**
 * Locks the read-only wiring inspection that powers `harn doctor`'s adapter-hook
 * check and the SessionStart drift nudge. The load-bearing rule: drift is only
 * reported for a adapter the project has ALREADY opted into (≥1 hook wired), so
 * a bare `.claude/settings.json` never false-warns.
 */

import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeDir } from "../../../../tests/helpers/remove-dir.ts";
import {
  ADAPTER_SPECS,
  type AdapterId,
  CLAUDE_CODE_EVENTS,
  hookTimeoutFor,
  wiredHookTimeoutSec,
} from "./events.ts";
import { installOpenCodePlugin, OPENCODE_PLUGIN_ENTRY } from "./opencode-plugin.ts";
import {
  agentHookPathForProject,
  type ClaudeHookGroup,
  diffWiring,
  expectedCommandWindows,
  harneryPackageRoot,
  hookCommand,
  hookCommandWindows,
  loadAdapterWiring,
  type SettingsFile,
  summarizeAdapterWiring,
} from "./wiring.ts";

const CLAUDE = ADAPTER_SPECS["claude-code"];
const HOOK_BASE = "/repo/harnery/bin/agent-hook";

/** Build a Claude Code settings object wiring exactly the given subcommands. */
function settingsWiring(subcommands: string[], hookBase = HOOK_BASE): SettingsFile {
  const hooks: Record<string, { hooks: { type: string; command: string }[] }[]> = {};
  for (const sub of subcommands) {
    const event = CLAUDE_CODE_EVENTS.find((e) => e.subcommand === sub);
    if (!event) throw new Error(`no spec event for ${sub}`);
    const command =
      hookBase === "agent-hook"
        ? `agent-hook ${sub} --adapter claude-code`
        : `bash ${hookBase} ${sub} --adapter claude-code`;
    hooks[event.settingsKey] = [{ hooks: [{ type: "command", command }] }];
  }
  return { hooks };
}

describe("diffWiring", () => {
  test("fully wired → no missing, all present, no orphans", () => {
    const settings = settingsWiring(CLAUDE_CODE_EVENTS.map((e) => e.subcommand));
    const diff = diffWiring(settings, CLAUDE);
    expect(diff.missing).toHaveLength(0);
    expect(diff.present).toHaveLength(CLAUDE_CODE_EVENTS.length);
    expect(diff.orphans).toHaveLength(0);
  });

  test("partial wiring → reports exactly the missing events", () => {
    const wired = ["session-start", "stop"];
    const diff = diffWiring(settingsWiring(wired), CLAUDE);
    expect(diff.present.map((e) => e.subcommand).sort()).toEqual([...wired].sort());
    expect(diff.missing.map((e) => e.subcommand)).toContain("pre-tool-use");
    expect(diff.missing).toHaveLength(CLAUDE_CODE_EVENTS.length - wired.length);
  });

  test("empty settings → every spec event missing, none present", () => {
    const diff = diffWiring({}, CLAUDE);
    expect(diff.present).toHaveLength(0);
    expect(diff.missing).toHaveLength(CLAUDE_CODE_EVENTS.length);
  });

  test("`stop` does not falsely match `stop-failure` (trailing-space rule)", () => {
    // Wire ONLY stop-failure; `stop` must still read as missing.
    const diff = diffWiring(settingsWiring(["stop-failure"]), CLAUDE);
    expect(diff.present.map((e) => e.subcommand)).toEqual(["stop-failure"]);
    expect(diff.missing.map((e) => e.subcommand)).toContain("stop");
  });

  test("a wired subcommand not in the spec is reported as an orphan", () => {
    const settings: SettingsFile = {
      hooks: {
        SessionStart: [
          {
            hooks: [
              { type: "command", command: `bash ${HOOK_BASE} session-start --adapter claude-code` },
            ],
          },
        ],
        // A removed/renamed event left behind by an old init:
        LegacyEvent: [
          {
            hooks: [
              { type: "command", command: `bash ${HOOK_BASE} legacy-thing --adapter claude-code` },
            ],
          },
        ],
      },
    };
    const diff = diffWiring(settings, CLAUDE);
    expect(diff.orphans).toEqual(["legacy-thing"]);
    expect(diff.present.map((e) => e.subcommand)).toEqual(["session-start"]);
  });

  test("non-harnery hooks are ignored (not counted as present or orphan)", () => {
    const settings: SettingsFile = {
      hooks: {
        SessionStart: [
          { hooks: [{ type: "command", command: "bash /repo/scripts/my-own-hook.sh" }] },
        ],
      },
    };
    const diff = diffWiring(settings, CLAUDE);
    expect(diff.present).toHaveLength(0);
    expect(diff.orphans).toHaveLength(0);
    expect(diff.missing).toHaveLength(CLAUDE_CODE_EVENTS.length);
  });

  test("Codex reports fields and events rejected by its strict schema", () => {
    const codex = ADAPTER_SPECS.codex;
    const settings: SettingsFile = {
      _comment: "legacy metadata",
      hooks: {
        SessionStart: [
          {
            hooks: [
              { type: "command", command: `bash ${HOOK_BASE} session-start --adapter codex` },
            ],
          },
        ],
        LegacyEvent: [{ hooks: [{ type: "command", command: "echo unsupported" }] }],
      },
    };
    const diff = diffWiring(settings, codex);
    expect(diff.invalidTopLevelKeys).toEqual(["_comment"]);
    expect(diff.invalidEventKeys).toEqual(["LegacyEvent"]);
  });

  test("reports duplicate, misplaced, and stale Harnery commands separately", () => {
    const canonical = `bash ${HOOK_BASE} stop --adapter claude-code`;
    const settings: SettingsFile = {
      hooks: {
        Stop: [
          { hooks: [{ type: "command", command: canonical }] },
          { hooks: [{ type: "command", command: "bash old/agent-hook stop --adapter cursor" }] },
        ],
        SessionStart: [
          { hooks: [{ type: "command", command: `bash ${HOOK_BASE} stop --adapter claude-code` }] },
        ],
      },
    };
    const diff = diffWiring(settings, CLAUDE, {
      agentHookPath: HOOK_BASE,
      adapter: "claude-code",
    });
    expect(diff.duplicates.map((event) => event.settingsKey)).toEqual(["Stop"]);
    expect(diff.misplaced.map((event) => event.settingsKey)).toEqual(["Stop"]);
    expect(diff.stale.map((event) => event.settingsKey)).toEqual(["Stop"]);
  });

  test("Codex flags a missing or different timeout as stale", () => {
    const codex = ADAPTER_SPECS.codex;
    const entry = (subcommand: string, timeout?: number) => ({
      hooks: [
        {
          type: "command",
          command: hookCommand(codex, HOOK_BASE, subcommand, "codex"),
          commandWindows: expectedCommandWindows(codex, HOOK_BASE, subcommand, "codex"),
          ...(timeout === undefined ? {} : { timeout }),
        },
      ],
    });
    const settings: SettingsFile = {
      hooks: {
        PreToolUse: [entry("pre-tool-use")],
        PostToolUse: [entry("post-tool-use", 60)],
        Stop: [entry("stop", 20)],
        SessionEnd: [entry("session-end", 3)],
      },
    };
    const diff = diffWiring(settings, codex, { agentHookPath: HOOK_BASE, adapter: "codex" });
    expect(diff.stale.map((event) => event.settingsKey)).toEqual(["PreToolUse", "PostToolUse"]);
  });

  test("hookCommandWindows produces the frozen ADR 0197 text", () => {
    expect(
      hookCommandWindows(
        ADAPTER_SPECS.codex,
        "harnery/bin/agent-hook",
        "pre-tool-use",
        "codex",
        "codex-wsl-hook",
      ),
    ).toBe(
      "if ((Get-Command codex-wsl-hook -ErrorAction Ignore) -and $PWD.ProviderPath -like '\\\\wsl*') " +
        "{ codex-wsl-hook pre-tool-use --adapter codex } else " +
        `{ ${process.platform === "win32" ? 'node "harnery/bin/run.mjs" agent-hook' : "bash harnery/bin/agent-hook"} pre-tool-use --adapter codex }; exit $LASTEXITCODE`,
    );
  });

  test("Codex commandWindows drift follows the project's opt-in", () => {
    const codex = ADAPTER_SPECS.codex;
    const win = hookCommandWindows(codex, HOOK_BASE, "stop", "codex", "codex-wsl-hook");
    const handler = (commandWindows?: string) => ({
      type: "command",
      command: hookCommand(codex, HOOK_BASE, "stop", "codex"),
      ...(commandWindows ? { commandWindows } : {}),
      timeout: 20,
    });
    const settingsWith = (commandWindows?: string): SettingsFile => ({
      hooks: { Stop: [{ hooks: [handler(commandWindows)] }] },
    });
    const optedIn = {
      agentHookPath: HOOK_BASE,
      adapter: "codex" as const,
      windowsBridgeEntryPoint: "codex-wsl-hook",
    };
    const optedOut = { agentHookPath: HOOK_BASE, adapter: "codex" as const };
    expect(diffWiring(settingsWith(), codex, optedIn).stale.map((e) => e.settingsKey)).toEqual([
      "Stop",
    ]);
    expect(diffWiring(settingsWith(win), codex, optedIn).stale).toEqual([]);
    expect(diffWiring(settingsWith(win), codex, optedOut).stale.map((e) => e.settingsKey)).toEqual([
      "Stop",
    ]);
    const native = expectedCommandWindows(codex, HOOK_BASE, "stop", "codex");
    expect(diffWiring(settingsWith(native), codex, optedOut).stale).toEqual([]);
  });

  test("hookTimeoutFor applies per-event overrides and none for undeclared adapters", () => {
    expect(hookTimeoutFor(ADAPTER_SPECS.codex, "pre-tool-use")).toBe(20);
    expect(hookTimeoutFor(ADAPTER_SPECS.codex, "session-end")).toBe(3);
    expect(hookTimeoutFor(CLAUDE, "stop")).toBeUndefined();
    expect(wiredHookTimeoutSec("codex", "session-end")).toBe(3);
    // Harnery's own worker runs under the adapter's name but has no timeout.
    expect(wiredHookTimeoutSec("codex", "session-end-tail")).toBeUndefined();
    expect(wiredHookTimeoutSec("unknown", "stop")).toBeUndefined();
  });

  test("a hand-set timeout on an adapter without declared timeouts is not drift", () => {
    const settings: SettingsFile = {
      hooks: {
        Stop: [{ hooks: [{ type: "command", command: `bash ${HOOK_BASE} stop`, timeout: 45 }] }],
      },
    };
    expect(diffWiring(settings, CLAUDE).stale).toEqual([]);
  });

  test("recognizes a minimal command ending at the subcommand token", () => {
    const settings: SettingsFile = {
      hooks: { Stop: [{ hooks: [{ type: "command", command: `bash ${HOOK_BASE} stop` }] }] },
    };
    expect(diffWiring(settings, CLAUDE).present.map((event) => event.settingsKey)).toContain(
      "Stop",
    );
  });
});

describe("agentHookPathForProject", () => {
  test("uses a repo-relative launcher when Harnery is contained by the project", () => {
    const root = join(process.cwd(), "consumer-root");
    expect(agentHookPathForProject(root, join(root, "harnery"))).toBe(
      process.platform === "win32" ? "agent-hook" : join("harnery", "bin", "agent-hook"),
    );
  });

  test("uses the installed executable for a standalone consumer", () => {
    expect(
      agentHookPathForProject(
        join(process.cwd(), "creative-kit"),
        join(process.cwd(), "tools", "harnery"),
      ),
    ).toBe("agent-hook");
  });

  test("follows the injected platform and the portable opt-in", () => {
    const root = join(process.cwd(), "consumer-root");
    const pkg = join(root, "harnery");
    expect(agentHookPathForProject(root, pkg, { platform: "linux" })).toBe(
      join("harnery", "bin", "agent-hook"),
    );
    expect(agentHookPathForProject(root, pkg, { platform: "darwin" })).toBe(
      join("harnery", "bin", "agent-hook"),
    );
    expect(agentHookPathForProject(root, pkg, { platform: "win32" })).toBe("agent-hook");
    for (const platform of ["linux", "darwin", "win32"] as const) {
      expect(agentHookPathForProject(root, pkg, { platform, portableCommands: true })).toBe(
        "agent-hook",
      );
    }
  });
});

describe("hooks.portableCommands", () => {
  const codex = ADAPTER_SPECS.codex;
  const root = join(process.cwd(), "consumer-root");
  const pkg = join(root, "harnery");

  /** Every event of one adapter, wired the way init would on `platform`. */
  function wiredFor(
    spec: (typeof ADAPTER_SPECS)[AdapterId],
    adapter: AdapterId,
    options: { platform: NodeJS.Platform; portableCommands?: boolean },
  ): SettingsFile {
    const path = agentHookPathForProject(root, pkg, options);
    const hooks: SettingsFile["hooks"] = {};
    for (const { settingsKey, subcommand } of spec.events) {
      const commandWindows = expectedCommandWindows(spec, path, subcommand, adapter, options);
      const timeout = hookTimeoutFor(spec, subcommand);
      hooks[settingsKey] = [
        {
          hooks: [
            {
              type: "command",
              command: hookCommand(spec, path, subcommand, adapter, options),
              ...(commandWindows === undefined ? {} : { commandWindows }),
              ...(timeout === undefined ? {} : { timeout }),
            },
          ],
        },
      ];
    }
    return { hooks };
  }

  test("writes the PATH command and a native commandWindows on every OS", () => {
    for (const platform of ["linux", "darwin", "win32"] as const) {
      const options = { platform, portableCommands: true };
      const path = agentHookPathForProject(root, pkg, options);
      expect(hookCommand(codex, path, "stop", "codex", options)).toBe(
        "agent-hook stop --adapter codex",
      );
      expect(expectedCommandWindows(codex, path, "stop", "codex", options)).toBe(
        "agent-hook stop --adapter codex",
      );
      expect(hookCommand(CLAUDE, path, "stop", "claude-code", options)).toBe(
        "agent-hook stop --adapter claude-code",
      );
    }
  });

  test("one committed file is current on every OS", () => {
    for (const [spec, adapter] of [
      [CLAUDE, "claude-code"],
      [codex, "codex"],
    ] as const) {
      const committed = wiredFor(spec, adapter, { platform: "win32", portableCommands: true });
      expect(wiredFor(spec, adapter, { platform: "linux", portableCommands: true })).toEqual(
        committed,
      );
      expect(wiredFor(spec, adapter, { platform: "darwin", portableCommands: true })).toEqual(
        committed,
      );
      for (const platform of ["linux", "darwin", "win32"] as const) {
        const options = { platform, portableCommands: true };
        const diff = diffWiring(committed, spec, {
          agentHookPath: agentHookPathForProject(root, pkg, options),
          adapter,
          ...options,
        });
        expect(diff.stale).toEqual([]);
        expect(diff.missing).toEqual([]);
      }
    }
  });

  test("without the opt-in the default stays OS-specific", () => {
    const linux = wiredFor(codex, "codex", { platform: "linux" });
    const handler = (linux.hooks!.Stop![0] as ClaudeHookGroup).hooks[0]!;
    expect(handler).toEqual({
      type: "command",
      command: `bash ${join("harnery", "bin", "agent-hook")} stop --adapter codex`,
      timeout: 20,
    });
    const windows = wiredFor(codex, "codex", { platform: "win32" });
    expect(windows).toEqual(
      wiredFor(codex, "codex", { platform: "linux", portableCommands: true }),
    );
    const linuxOptions = { platform: "linux" as const };
    expect(
      diffWiring(windows, codex, {
        agentHookPath: agentHookPathForProject(root, pkg, linuxOptions),
        adapter: "codex",
        ...linuxOptions,
      }).stale.length,
    ).toBe(codex.events.length);
  });

  test("loadAdapterWiring reads the opt-in from the project config", () => {
    const dir = mkdtempSync(join(tmpdir(), "harnery-portable-"));
    try {
      const packageRoot = harneryPackageRoot();
      if (!packageRoot) throw new Error("harnery package root unavailable");
      mkdirSync(join(dir, ".harnery"), { recursive: true });
      writeFileSync(
        join(dir, ".harnery", "config.jsonc"),
        '{ "hooks": { "portableCommands": true } }',
      );
      mkdirSync(join(dir, ".codex"), { recursive: true });
      writeFileSync(
        join(dir, ".codex", "hooks.json"),
        JSON.stringify(wiredFor(codex, "codex", { platform: "win32", portableCommands: true })),
      );
      expect(loadAdapterWiring(dir)).toEqual([]);
    } finally {
      removeDir(dir);
    }
  });
});

describe("loadAdapterWiring (fs-backed)", () => {
  let dir: string;

  function setup(): string {
    dir = mkdtempSync(join(tmpdir(), "harnery-wiring-"));
    return dir;
  }
  function teardown(): void {
    if (dir && existsSync(dir)) removeDir(dir);
  }
  function writeClaudeSettings(root: string, settings: SettingsFile): void {
    mkdirSync(join(root, ".claude"), { recursive: true });
    writeFileSync(join(root, ".claude", "settings.json"), JSON.stringify(settings, null, 2));
  }

  test("no settings file → no drift", () => {
    const root = setup();
    try {
      expect(loadAdapterWiring(root)).toHaveLength(0);
    } finally {
      teardown();
    }
  });

  test("opted-in + fully current → no drift", () => {
    const root = setup();
    try {
      const packageRoot = harneryPackageRoot();
      if (!packageRoot) throw new Error("harnery package root unavailable");
      const hook = agentHookPathForProject(root, packageRoot);
      writeClaudeSettings(
        root,
        settingsWiring(
          CLAUDE_CODE_EVENTS.map((e) => e.subcommand),
          hook,
        ),
      );
      expect(loadAdapterWiring(root)).toHaveLength(0);
    } finally {
      teardown();
    }
  });

  test("opted-in + missing some → drift reported with the missing subcommands", () => {
    const root = setup();
    try {
      writeClaudeSettings(root, settingsWiring(["session-start", "stop"]));
      const drift = loadAdapterWiring(root);
      expect(drift).toHaveLength(1);
      expect(drift[0]!.adapter).toBe("claude-code");
      expect(drift[0]!.missing.map((m) => m.subcommand)).toContain("pre-tool-use");
    } finally {
      teardown();
    }
  });

  test("NOT opted in (zero harnery hooks present) → NOT drift, even with a settings file", () => {
    const root = setup();
    try {
      // A generic Claude Code settings.json with only the user's own hooks.
      writeClaudeSettings(root, {
        hooks: { SessionStart: [{ hooks: [{ type: "command", command: "echo hi" }] }] },
      });
      expect(loadAdapterWiring(root)).toHaveLength(0);
    } finally {
      teardown();
    }
  });

  test("unparseable settings file → reported as drift (no throw)", () => {
    const root = setup();
    try {
      mkdirSync(join(root, ".claude"), { recursive: true });
      writeFileSync(join(root, ".claude", "settings.json"), "{ not valid json");
      const drift = loadAdapterWiring(root);
      expect(drift).toHaveLength(1);
      expect(drift[0]!.parseError).toContain("JSON");
    } finally {
      teardown();
    }
  });

  test("orphan-only drift is reported when opted in", () => {
    const root = setup();
    try {
      writeClaudeSettings(root, {
        hooks: {
          SessionStart: [
            {
              hooks: [
                {
                  type: "command",
                  command: `bash ${HOOK_BASE} session-start --adapter claude-code`,
                },
              ],
            },
          ],
          ...settingsWiring(CLAUDE_CODE_EVENTS.map((e) => e.subcommand)).hooks,
          LegacyEvent: [
            {
              hooks: [
                { type: "command", command: `bash ${HOOK_BASE} gone-event --adapter claude-code` },
              ],
            },
          ],
        },
      });
      const drift = loadAdapterWiring(root);
      expect(drift).toHaveLength(1);
      expect(drift[0]!.missing).toHaveLength(0);
      expect(drift[0]!.orphans).toEqual(["gone-event"]);
    } finally {
      teardown();
    }
  });
});

/**
 * The classification behind doctor's "CLI installed but never wired" warn.
 * Both cases that `loadAdapterWiring` deliberately drops on the floor must
 * still be visible here: the settings file that doesn't exist (the path a
 * wholly missing adapter takes) and the one that exists carrying none of ours.
 */
describe("summarizeAdapterWiring (fs-backed)", () => {
  let dir: string;

  function setup(): string {
    dir = mkdtempSync(join(tmpdir(), "harnery-summary-"));
    return dir;
  }
  function teardown(): void {
    if (dir && existsSync(dir)) removeDir(dir);
  }
  function writeClaudeSettings(root: string, settings: SettingsFile): void {
    mkdirSync(join(root, ".claude"), { recursive: true });
    writeFileSync(join(root, ".claude", "settings.json"), JSON.stringify(settings, null, 2));
  }

  test("empty project → every adapter unwired, none wired", () => {
    const root = setup();
    try {
      const summary = summarizeAdapterWiring(root);
      expect(summary.wired).toEqual([]);
      const allAdapters = Object.keys(ADAPTER_SPECS) as AdapterId[];
      expect([...summary.unwired].sort()).toEqual(allAdapters.sort());
    } finally {
      teardown();
    }
  });

  test("absent settings file counts as unwired, not as absent-from-both", () => {
    const root = setup();
    try {
      writeClaudeSettings(root, settingsWiring(CLAUDE_CODE_EVENTS.map((e) => e.subcommand)));
      const summary = summarizeAdapterWiring(root);
      expect(summary.wired).toEqual(["claude-code"]);
      // codex + cursor have no settings file at all — the loadAdapterWiring
      // early-continue that hid them from doctor before this existed.
      expect(summary.unwired).toContain("codex");
      expect(summary.unwired).toContain("cursor");
    } finally {
      teardown();
    }
  });

  test("settings file with zero harnery hooks counts as unwired", () => {
    const root = setup();
    try {
      writeClaudeSettings(root, { hooks: {} });
      expect(summarizeAdapterWiring(root).unwired).toContain("claude-code");
      expect(summarizeAdapterWiring(root).wired).toEqual([]);
    } finally {
      teardown();
    }
  });

  test("partially wired still counts as wired (that case is drift, not unwired)", () => {
    const root = setup();
    try {
      writeClaudeSettings(root, settingsWiring(["session-start"]));
      const summary = summarizeAdapterWiring(root);
      expect(summary.wired).toEqual(["claude-code"]);
      expect(summary.unwired).not.toContain("claude-code");
    } finally {
      teardown();
    }
  });

  test("unparseable settings file lands in neither list", () => {
    const root = setup();
    try {
      mkdirSync(join(root, ".claude"), { recursive: true });
      writeFileSync(join(root, ".claude", "settings.json"), "{ not json");
      const summary = summarizeAdapterWiring(root);
      expect(summary.wired).not.toContain("claude-code");
      expect(summary.unwired).not.toContain("claude-code");
    } finally {
      teardown();
    }
  });
});

describe("opencode plugin install mode (fs-backed)", () => {
  let dir: string;
  function setup(): string {
    dir = mkdtempSync(join(tmpdir(), "harnery-wiring-oc-"));
    return dir;
  }
  function teardown(): void {
    if (dir && existsSync(dir)) removeDir(dir);
  }
  /** The launcher `loadAdapterWiring` expects for a standalone tmp project. */
  const STANDALONE = { binName: "harn", agentHook: "agent-hook" };

  test("absent plugin → unwired, no drift", () => {
    const root = setup();
    try {
      expect(loadAdapterWiring(root)).toHaveLength(0);
      expect(summarizeAdapterWiring(root).unwired).toContain("opencode");
    } finally {
      teardown();
    }
  });

  test("freshly installed plugin → wired, no drift", () => {
    const root = setup();
    try {
      installOpenCodePlugin(root, { ...STANDALONE, dryRun: false });
      expect(loadAdapterWiring(root)).toHaveLength(0);
      const summary = summarizeAdapterWiring(root);
      expect(summary.wired).toEqual(["opencode"]);
      expect(summary.unwired).not.toContain("opencode");
    } finally {
      teardown();
    }
  });

  test("hand-edited plugin → wired but drift with a plugin issue", () => {
    const root = setup();
    try {
      installOpenCodePlugin(root, { ...STANDALONE, dryRun: false });
      const entry = join(root, OPENCODE_PLUGIN_ENTRY);
      writeFileSync(entry, `${readFileSync(entry, "utf8")}\n// edited\n`);
      const drift = loadAdapterWiring(root);
      expect(drift).toHaveLength(1);
      expect(drift[0]!.adapter).toBe("opencode");
      expect(drift[0]!.missing).toEqual([]);
      expect(drift[0]!.pluginIssues).toEqual([
        `${OPENCODE_PLUGIN_ENTRY}: plugin source is stale (re-run init)`,
      ]);
      expect(summarizeAdapterWiring(root).wired).toEqual(["opencode"]);
    } finally {
      teardown();
    }
  });

  test("foreign file at the harnery path → drift, and counts as unwired", () => {
    const root = setup();
    try {
      mkdirSync(join(root, ".opencode", "plugins", "harnery"), { recursive: true });
      writeFileSync(join(root, OPENCODE_PLUGIN_ENTRY), "export default { id: 'mine' }\n");
      const drift = loadAdapterWiring(root);
      expect(drift).toHaveLength(1);
      expect(drift[0]!.pluginIssues?.[0]).toContain("without harnery's ownership header");
      expect(summarizeAdapterWiring(root).unwired).toContain("opencode");
    } finally {
      teardown();
    }
  });
});

describe("antigravity named-bucket hooks (.agents/hooks.json)", () => {
  const SPEC = ADAPTER_SPECS.antigravity;
  const LINUX = { platform: "linux" as const };

  test("hookCommand adjusts repo-relative hook paths for .agents/ CWD and leaves global agent-hook bare", () => {
    expect(hookCommand(SPEC, "harnery/bin/agent-hook", "session-start", "antigravity", LINUX)).toBe(
      "bash ../harnery/bin/agent-hook session-start --adapter antigravity",
    );
    expect(hookCommand(SPEC, "agent-hook", "session-start", "antigravity", LINUX)).toBe(
      "agent-hook session-start --adapter antigravity",
    );
    expect(
      hookCommand(SPEC, "harnery/bin/agent-hook", "pre-tool-use", "antigravity", {
        platform: "win32",
      }),
    ).toBe('node "../harnery/bin/run.mjs" agent-hook pre-tool-use --adapter antigravity');
  });

  test("diffWiring detects clean wiring, missing matcher, and stale timeout under the harnery bucket", () => {
    const clean = {
      "other-plugin": {
        PostToolUse: [
          { matcher: "run_command", hooks: [{ type: "command", command: "./lint.sh" }] },
        ],
      },
      harnery: {
        SessionStart: [
          {
            type: "command",
            command: "bash ../harnery/bin/agent-hook session-start --adapter antigravity",
            timeout: 20,
          },
        ],
        PreInvocation: [
          {
            type: "command",
            command: "bash ../harnery/bin/agent-hook user-prompt-submit --adapter antigravity",
            timeout: 20,
          },
        ],
        PreToolUse: [
          {
            matcher: "*",
            hooks: [
              {
                type: "command",
                command: "bash ../harnery/bin/agent-hook pre-tool-use --adapter antigravity",
                timeout: 20,
              },
            ],
          },
        ],
        PostToolUse: [
          {
            matcher: "*",
            hooks: [
              {
                type: "command",
                command: "bash ../harnery/bin/agent-hook post-tool-use --adapter antigravity",
                timeout: 20,
              },
            ],
          },
        ],
        Stop: [
          {
            type: "command",
            command: "bash ../harnery/bin/agent-hook stop --adapter antigravity",
            timeout: 20,
          },
        ],
      },
    };
    const expected = {
      agentHookPath: "harnery/bin/agent-hook",
      adapter: "antigravity" as const,
      ...LINUX,
    };
    const ok = diffWiring(clean as never, SPEC, expected);
    expect(ok.missing).toEqual([]);
    expect(ok.stale).toEqual([]);
    expect(ok.invalidEventKeys).toEqual([]);

    const badMatcher = structuredClone(clean);
    badMatcher.harnery.PreToolUse[0]!.matcher = "run_command";
    badMatcher.harnery.Stop[0]!.timeout = 60;
    const drifted = diffWiring(badMatcher as never, SPEC, expected);
    expect(drifted.stale.map((e) => e.settingsKey).sort()).toEqual(["PreToolUse", "Stop"]);
  });
});
