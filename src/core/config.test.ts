import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { removeDir } from "../../tests/helpers/remove-dir.ts";
import {
  agentsFinalizationRoots,
  agentsGitSyncCommand,
  agentsGitSyncOnEndTurn,
  agentsRequireGitFinalization,
  agentsWorktreePolicy,
  artifactDefaultRetentionDays,
  artifactMaxBytes,
  artifactMaxUnitBytes,
  backupConfig,
  codexWindowsBridgeConfig,
  coordFreshnessSeconds,
  DEFAULT_BIN_NAME,
  DEFAULT_FRESHNESS_SECS,
  docketShareEnabled,
  endOfTurnStatusCommand,
  eventLedgerArchivePolicy,
  feedShareEnabled,
  hostPromptContextConfig,
  hostPromptReminder,
  inspectFinalizationRoots,
  logStorageConfigSource,
  MAX_HOST_PROMPT_REMINDER_CHARS,
  pinnedBinName,
  portableHookCommands,
  presenceRemoteDetail,
  readAdmissionConfig,
  readAutoUpdateConfig,
  readComputerConfig,
  readComputerPreferences,
  readPublishCheckConfig,
  readViewerStartConfig,
  resolveBinName,
  resolveStatusStyle,
  sessionFinalizationConfig,
  stripJsonComments,
  writeAgentWindowPreference,
  writeBrowserAttachPreference,
  writeComputerPreference,
  writeSignInPreference,
} from "./config.ts";

function makeRoot(configBody?: string): string {
  const root = mkdtempSync(join(tmpdir(), "harnery-config-"));
  mkdirSync(join(root, ".harnery"), { recursive: true });
  if (configBody !== undefined) {
    writeFileSync(join(root, ".harnery", "config.jsonc"), configBody);
  }
  return root;
}

describe("config reader layer contracts", () => {
  const cases: {
    setting: string;
    section: string;
    key: string;
    read: (root: string) => unknown;
    value: unknown;
    other: unknown;
    fallback: unknown;
    layers: readonly string[];
    env?: string;
    overrides?: [string, unknown][];
  }[] = [
    {
      setting: "agents.gitSyncCommand",
      section: "agents",
      key: "gitSyncCommand",
      read: agentsGitSyncCommand,
      value: "sync-project",
      other: "sync-other",
      fallback: null,
      layers: ["project"],
    },
    {
      setting: "agents.gitSyncOnEndTurn",
      section: "agents",
      key: "gitSyncOnEndTurn",
      read: agentsGitSyncOnEndTurn,
      value: true,
      other: false,
      fallback: false,
      layers: ["project"],
      env: "HARNERY_AGENTS_GIT_SYNC_ON_END_TURN",
      overrides: [
        ["0", false],
        ["1", true],
      ],
    },
    {
      setting: "agents.worktrees",
      section: "agents",
      key: "worktrees",
      read: agentsWorktreePolicy,
      value: "deny",
      other: "allow",
      fallback: "allow",
      layers: ["project"],
      env: "HARNERY_AGENTS_WORKTREES",
      overrides: [
        ["allow", "allow"],
        ["deny", "deny"],
      ],
    },
    {
      setting: "agents.statusStyle",
      section: "agents",
      key: "statusStyle",
      read: resolveStatusStyle,
      value: "plain",
      other: "box",
      fallback: "box",
      layers: ["user", "project", "local"],
      env: "HARNERY_STATUS_STYLE",
      overrides: [
        [" box ", "box"],
        ["plain", "plain"],
      ],
    },
    {
      setting: "files.start_command",
      section: "files",
      key: "start_command",
      read: (root) => readViewerStartConfig(root)?.command ?? null,
      value: ["start-project"],
      other: ["start-other"],
      fallback: null,
      layers: ["project"],
    },
    {
      setting: "files.start_timeout_seconds",
      section: "files",
      key: "start_timeout_seconds",
      read: (root) => readViewerStartConfig(root)?.timeoutMs,
      value: 45,
      other: 30,
      fallback: 600_000,
      layers: ["user", "project", "local"],
    },
    {
      setting: "decision.share",
      section: "decision",
      key: "share",
      read: docketShareEnabled,
      value: true,
      other: false,
      fallback: false,
      layers: ["project"],
      env: "HARNERY_DOCKET_SHARE",
      overrides: [
        ["0", false],
        ["1", true],
      ],
    },
    {
      setting: "feed.share",
      section: "feed",
      key: "share",
      read: feedShareEnabled,
      value: true,
      other: false,
      fallback: false,
      layers: ["project"],
      env: "HARNERY_FEED_SHARE",
      overrides: [
        ["0", false],
        ["1", true],
      ],
    },
    {
      setting: "presence.publishCheck",
      section: "presence",
      key: "publishCheck",
      read: (root) => readPublishCheckConfig(root)?.command ?? null,
      value: ["check-project"],
      other: ["check-other"],
      fallback: null,
      layers: ["project"],
    },
    {
      setting: "presence.remote_detail",
      section: "presence",
      key: "remote_detail",
      read: presenceRemoteDetail,
      value: "summary",
      other: "off",
      fallback: "full",
      layers: ["user", "project", "local"],
      env: "HARNERY_PRESENCE_REMOTE_DETAIL",
      overrides: [
        [" full ", "full"],
        ["off", "off"],
      ],
    },
  ];
  const envKeys = [
    "XDG_CONFIG_HOME",
    "HARNERY_PRESENCE",
    ...cases.flatMap((c) => (c.env ? [c.env] : [])),
  ];
  const saved = new Map(envKeys.map((key) => [key, process.env[key]]));
  const roots: string[] = [];
  beforeEach(() => {
    for (const key of envKeys) delete process.env[key];
  });
  afterEach(() => {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    for (const root of roots.splice(0)) removeDir(root);
  });

  test.each(cases)("$setting honours only its declared layers and env", (c) => {
    const root = makeRoot();
    roots.push(root);
    const xdg = join(root, "user-config");
    mkdirSync(join(xdg, "harnery"), { recursive: true });
    process.env.XDG_CONFIG_HOME = xdg;
    const paths = {
      user: join(xdg, "harnery", "config.jsonc"),
      project: join(root, ".harnery", "config.jsonc"),
      local: join(root, ".harnery", "config.local.jsonc"),
    };
    const base = c.key === "start_timeout_seconds" ? { start_command: ["start-project"] } : {};
    const write = (layer: keyof typeof paths, value?: unknown) =>
      writeFileSync(
        paths[layer],
        JSON.stringify({
          ...(layer === "project" ? { files: base } : {}),
          ...(value === undefined
            ? {}
            : {
                [c.section]: {
                  ...(layer === "project" && c.section === "files" ? base : {}),
                  [c.key]: value,
                },
              }),
        }),
      );
    const expected = (value: unknown) =>
      c.key === "start_timeout_seconds" ? (value as number) * 1000 : value;
    const layers = ["user", "project", "local"] as const;
    for (const layer of layers) {
      for (const reset of layers) write(reset);
      write(layer, c.value);
      expect(c.read(root)).toEqual(c.layers.includes(layer) ? expected(c.value) : c.fallback);
    }
    // Competing values establish precedence, including false replacing true.
    let result = c.fallback;
    for (const layer of layers) {
      const value = layer === "project" ? c.other : c.value;
      write(layer, value);
      if (c.layers.includes(layer)) result = expected(value);
    }
    expect(c.read(root)).toEqual(result);
    if (c.env) {
      for (const [value, result] of c.overrides ?? []) {
        process.env[c.env] = value;
        expect(c.read(root)).toEqual(result);
      }
      process.env[c.env] = "unrecognized";
      expect(c.read(root)).toEqual(result);
    }
    // Malformed JSONC in an allowed higher layer falls through to the lower one.
    for (const layer of layers) write(layer, c.value);
    writeFileSync(paths.local, "{ malformed");
    writeFileSync(paths.user, "{ malformed");
    expect(c.read(root)).toEqual(expected(c.value));
    writeFileSync(paths.project, "{ malformed");
    expect(c.read(root)).toEqual(c.key === "start_timeout_seconds" ? undefined : c.fallback);
  });

  test("publish check timeout is project-only, defaulted and clamped", () => {
    const cases: [unknown, number][] = [
      [undefined, 5_000],
      [100, 500],
      [2_500, 2_500],
      [99_999, 15_000],
      [0, 5_000],
      [-1, 5_000],
      [1.5, 5_000],
      ["2000", 5_000],
    ];
    for (const [timeout, expected] of cases) {
      const root = makeRoot(
        JSON.stringify({ presence: { publishCheck: ["check"], publishCheckTimeoutMs: timeout } }),
      );
      roots.push(root);
      writeFileSync(
        join(root, ".harnery", "config.local.jsonc"),
        '{"presence":{"publishCheckTimeoutMs":600}}',
      );
      expect(readPublishCheckConfig(root)?.timeoutMs).toBe(expected);
    }
  });

  test("an invalid publish check throws rather than reading as absent", () => {
    for (const bad of ['"check"', "[]", '[""]', "[1]"]) {
      const root = makeRoot(`{"presence":{"publishCheck":${bad}}}`);
      roots.push(root);
      expect(() => readPublishCheckConfig(root)).toThrow("presence.publishCheck");
    }
    const root = makeRoot('{"presence":{"publishCheck":null}}');
    roots.push(root);
    expect(readPublishCheckConfig(root)).toBeNull();
  });

  test("docket env cannot bypass disabled presence", () => {
    const root = makeRoot('{"presence":{"enabled":false},"decision":{"share":true}}');
    roots.push(root);
    process.env.HARNERY_DOCKET_SHARE = "1";
    expect(docketShareEnabled(root)).toBe(false);
  });

  test("viewer timeout skips a malformed section and returned argv cannot mutate the cache", () => {
    const root = makeRoot('{"files":{"start_command":["start"],"start_timeout_seconds":45}}');
    roots.push(root);
    writeFileSync(join(root, ".harnery", "config.local.jsonc"), '{"files":null}');
    const config = readViewerStartConfig(root);
    expect(config?.timeoutMs).toBe(45_000);
    config?.command.push("untrusted");
    expect(readViewerStartConfig(root)?.command).toEqual(["start"]);
  });
});

describe("resolveBinName", () => {
  const roots: string[] = [];
  const savedBin = process.env.HARNERY_BIN;

  beforeEach(() => {
    // env vars must be unset, not set to the string "undefined"
    delete process.env.HARNERY_BIN;
  });
  afterEach(() => {
    for (const r of roots.splice(0)) removeDir(r);
    if (savedBin === undefined) {
      // env vars must be unset, not set to the string "undefined"
      delete process.env.HARNERY_BIN;
    } else {
      process.env.HARNERY_BIN = savedBin;
    }
  });

  test("HARNERY_BIN env wins over config + default", () => {
    process.env.HARNERY_BIN = "envbin";
    const root = makeRoot(`{ "binName": "cfgbin" }`);
    roots.push(root);
    expect(resolveBinName(root)).toBe("envbin");
  });

  test("reads binName from config.jsonc when no env", () => {
    const root = makeRoot(`{ "binName": "acme" }`);
    roots.push(root);
    expect(resolveBinName(root)).toBe("acme");
  });

  test("parses JSONC with comments", () => {
    const root = makeRoot(`{\n  // host CLI\n  "binName": "myapp"\n}`);
    roots.push(root);
    expect(resolveBinName(root)).toBe("myapp");
  });

  test("falls back to harn when config has no binName", () => {
    const root = makeRoot(`{ "files": { "deny_globs": [] } }`);
    roots.push(root);
    expect(resolveBinName(root)).toBe(DEFAULT_BIN_NAME);
  });

  test("falls back to harn when config.jsonc is absent", () => {
    const root = makeRoot();
    roots.push(root);
    expect(resolveBinName(root)).toBe(DEFAULT_BIN_NAME);
  });

  test("falls back to harn when config.jsonc is unparseable", () => {
    const root = makeRoot(`{ "binName": `);
    roots.push(root);
    expect(resolveBinName(root)).toBe(DEFAULT_BIN_NAME);
  });
});

describe("logStorageConfigSource", () => {
  const roots: string[] = [];
  const savedXdg = process.env.XDG_CONFIG_HOME;

  afterEach(() => {
    for (const root of roots.splice(0)) removeDir(root);
    if (savedXdg === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = savedXdg;
  });

  test("preserves user and project layers for provenance-aware resolution", () => {
    const xdg = mkdtempSync(join(tmpdir(), "harnery-log-config-xdg-"));
    const root = makeRoot(
      `{ "logs": { "storage": { "classes": { "debug-log": { "max_age_days": 2 } } } } }`,
    );
    roots.push(xdg, root);
    mkdirSync(join(xdg, "harnery"), { recursive: true });
    writeFileSync(
      join(xdg, "harnery", "config.jsonc"),
      `{ "logs": { "storage": { "classes": { "debug-log": { "max_bytes": 10485760 } } } } }`,
    );
    process.env.XDG_CONFIG_HOME = xdg;

    const source = logStorageConfigSource(root);
    expect(source.layers.map(({ layer, invalid }) => ({ layer, invalid }))).toEqual([
      { layer: "user", invalid: false },
      { layer: "project", invalid: false },
    ]);
    expect(source.layers[0].value).toMatchObject({
      classes: { "debug-log": { max_bytes: 10_485_760 } },
    });
    expect(source.layers[1].value).toMatchObject({
      classes: { "debug-log": { max_age_days: 2 } },
    });
  });

  test("reports a malformed layer instead of substituting retention defaults", () => {
    const xdg = mkdtempSync(join(tmpdir(), "harnery-log-config-invalid-xdg-"));
    const root = makeRoot(`{ "logs": {`);
    roots.push(xdg, root);
    mkdirSync(join(xdg, "harnery"), { recursive: true });
    writeFileSync(join(xdg, "harnery", "config.jsonc"), `{}`);
    process.env.XDG_CONFIG_HOME = xdg;

    const source = logStorageConfigSource(root);
    expect(source.layers[0].invalid).toBeFalse();
    expect(source.layers[1]).toMatchObject({ layer: "project", invalid: true, value: undefined });
  });
});

describe("pinnedBinName", () => {
  const roots: string[] = [];
  const savedBin = process.env.HARNERY_BIN;

  afterEach(() => {
    for (const r of roots.splice(0)) removeDir(r);
    if (savedBin === undefined) {
      // env vars must be unset, not set to the string "undefined"
      delete process.env.HARNERY_BIN;
    } else {
      process.env.HARNERY_BIN = savedBin;
    }
  });

  test("returns the config pin, ignoring HARNERY_BIN", () => {
    // init must honor the committed pin even under an env override — the pin
    // guards committed surfaces, not per-process display strings.
    process.env.HARNERY_BIN = "envbin";
    const root = makeRoot(`{ "binName": "harn" }`);
    roots.push(root);
    expect(pinnedBinName(root)).toBe("harn");
  });

  test("returns null when nothing is pinned (absent file or field)", () => {
    const empty = makeRoot();
    const noField = makeRoot(`{ "files": { "deny_globs": [] } }`);
    roots.push(empty, noField);
    expect(pinnedBinName(empty)).toBeNull();
    expect(pinnedBinName(noField)).toBeNull();
  });
});

describe("agentsRequireGitFinalization", () => {
  const roots: string[] = [];
  const saved = process.env.HARNERY_AGENTS_REQUIRE_GIT_FINALIZATION;

  beforeEach(() => {
    delete process.env.HARNERY_AGENTS_REQUIRE_GIT_FINALIZATION;
  });
  afterEach(() => {
    for (const r of roots.splice(0)) removeDir(r);
    if (saved === undefined) delete process.env.HARNERY_AGENTS_REQUIRE_GIT_FINALIZATION;
    else process.env.HARNERY_AGENTS_REQUIRE_GIT_FINALIZATION = saved;
  });

  test("defaults off and keeps the ordinary status command", () => {
    const root = makeRoot(`{ "binName": "acme" }`);
    roots.push(root);
    expect(agentsRequireGitFinalization(root)).toBe(false);
    expect(endOfTurnStatusCommand(root)).toBe("acme agents status");
  });

  test("project config opts into the guarded status command", () => {
    const root = makeRoot(`{ "binName": "acme", "agents": { "requireGitFinalization": true } }`);
    roots.push(root);
    expect(agentsRequireGitFinalization(root)).toBe(true);
    expect(endOfTurnStatusCommand(root)).toBe("acme agents status --end-turn");
  });

  test("environment override wins in both directions", () => {
    const enabled = makeRoot(`{ "agents": { "requireGitFinalization": true } }`);
    const disabled = makeRoot(`{}`);
    roots.push(enabled, disabled);

    process.env.HARNERY_AGENTS_REQUIRE_GIT_FINALIZATION = "0";
    expect(agentsRequireGitFinalization(enabled)).toBe(false);

    process.env.HARNERY_AGENTS_REQUIRE_GIT_FINALIZATION = "1";
    expect(agentsRequireGitFinalization(disabled)).toBe(true);
  });
});

describe("hostPromptReminder", () => {
  const roots: string[] = [];
  const savedXdg = process.env.XDG_CONFIG_HOME;

  afterEach(() => {
    for (const root of roots.splice(0)) removeDir(root);
    if (savedXdg === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = savedXdg;
  });

  test("reads and trims one bounded project-owned line", () => {
    const root = makeRoot(`{ "instructions": { "promptReminder": "  Use the host voice.  " } }`);
    roots.push(root);
    expect(hostPromptReminder(root)).toBe("Use the host voice.");
  });

  test("ignores blank, multiline, oversized, and non-string values", () => {
    const values = ["   ", "first\nsecond", "x".repeat(MAX_HOST_PROMPT_REMINDER_CHARS + 1), 42];
    for (const value of values) {
      const root = makeRoot(JSON.stringify({ instructions: { promptReminder: value } }));
      roots.push(root);
      expect(hostPromptReminder(root)).toBeNull();
    }
  });

  test("does not carry a user-global host reminder into another project", () => {
    const xdg = mkdtempSync(join(tmpdir(), "harnery-reminder-xdg-"));
    const root = makeRoot(`{}`);
    roots.push(xdg, root);
    mkdirSync(join(xdg, "harnery"), { recursive: true });
    writeFileSync(
      join(xdg, "harnery", "config.jsonc"),
      `{ "instructions": { "promptReminder": "private global wording" } }`,
    );
    process.env.XDG_CONFIG_HOME = xdg;
    expect(hostPromptReminder(root)).toBeNull();
  });
});

describe("hostPromptContextConfig", () => {
  const roots: string[] = [];
  const savedXdg = process.env.XDG_CONFIG_HOME;

  afterEach(() => {
    for (const root of roots.splice(0)) removeDir(root);
    if (savedXdg === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = savedXdg;
  });

  test("defaults off in project config", () => {
    const root = makeRoot(`{}`);
    roots.push(root);
    expect(hostPromptContextConfig(root)).toEqual({
      enabled: false,
      timeoutMs: 15_000,
      maxOutputBytes: 65_536,
    });
  });

  test("reads bounded settings only from the project", () => {
    const xdg = mkdtempSync(join(tmpdir(), "harnery-prompt-context-xdg-"));
    const root = makeRoot(
      `{ "hooks": { "promptContext": { "enabled": true, "timeoutMs": 2500, "maxOutputBytes": 8192 } } }`,
    );
    roots.push(xdg, root);
    mkdirSync(join(xdg, "harnery"), { recursive: true });
    writeFileSync(
      join(xdg, "harnery", "config.jsonc"),
      `{ "hooks": { "promptContext": { "enabled": true, "timeoutMs": 9999 } } }`,
    );
    process.env.XDG_CONFIG_HOME = xdg;

    expect(hostPromptContextConfig(root)).toEqual({
      enabled: true,
      timeoutMs: 2_500,
      maxOutputBytes: 8_192,
    });
  });

  test("rejects malformed enabled settings", () => {
    const root = makeRoot(
      `{ "hooks": { "promptContext": { "enabled": true, "maxOutputBytes": 0 } } }`,
    );
    roots.push(root);
    expect(hostPromptContextConfig(root)).toBeNull();
  });
});

describe("agentsFinalizationRoots", () => {
  const roots: string[] = [];
  const savedXdg = process.env.XDG_CONFIG_HOME;

  afterEach(() => {
    for (const root of roots.splice(0)) removeDir(root);
    if (savedXdg === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = savedXdg;
  });

  test("reads valid roots from project config", () => {
    const root = makeRoot(
      `{ "agents": { "finalizationRoots": [` +
        `{ "path": "../sibling", "disposition": "git" },` +
        `{ "path": "../exports", "disposition": "output" }` +
        `] } }`,
    );
    roots.push(root);
    expect(agentsFinalizationRoots(root)).toEqual([
      { path: "../sibling", disposition: "git" },
      { path: "../exports", disposition: "output" },
    ]);
  });

  test("does not grant filesystem authority from user-global config", () => {
    const xdg = mkdtempSync(join(tmpdir(), "harnery-user-config-"));
    const root = makeRoot(`{}`);
    roots.push(xdg, root);
    mkdirSync(join(xdg, "harnery"), { recursive: true });
    writeFileSync(
      join(xdg, "harnery", "config.jsonc"),
      `{ "agents": { "finalizationRoots": [` +
        `{ "path": "/tmp/global-grant", "disposition": "output" }` +
        `] } }`,
    );
    process.env.XDG_CONFIG_HOME = xdg;

    expect(agentsFinalizationRoots(root)).toEqual([]);
  });

  test("expands the home prefix and leaves other tildes and literal paths unchanged", () => {
    const paths = ["~/scratch", "~someone/scratch", "../exports", join(tmpdir(), "output")];
    const root = makeRoot(
      JSON.stringify({
        agents: { finalizationRoots: paths.map((path) => ({ path, disposition: "output" })) },
      }),
    );
    roots.push(root);
    expect(agentsFinalizationRoots(root).map((entry) => entry.path)).toEqual([
      join(homedir(), "scratch"),
      ...paths.slice(1),
    ]);
  });

  test("expands every uid token before returning relative and home paths", () => {
    const root = makeRoot(
      JSON.stringify({
        agents: {
          finalizationRoots: [
            { path: "../scratch-{uid}/{uid}", disposition: "output" },
            { path: "~/scratch-{uid}", disposition: "git" },
          ],
        },
      }),
    );
    roots.push(root);
    const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
    const getuid = Object.getOwnPropertyDescriptor(process, "getuid");
    try {
      Object.defineProperty(process, "platform", { value: "linux" });
      Object.defineProperty(process, "getuid", { configurable: true, value: () => 42 });
      expect(agentsFinalizationRoots(root)).toEqual([
        { path: "../scratch-42/42", disposition: "output" },
        { path: join(homedir(), "scratch-42"), disposition: "git" },
      ]);
    } finally {
      Object.defineProperty(process, "platform", platform);
      if (getuid) Object.defineProperty(process, "getuid", getuid);
      else Reflect.deleteProperty(process, "getuid");
    }
  });

  test("skips uid entries on Windows and still reports their unknown tokens", () => {
    const root = makeRoot(
      JSON.stringify({
        agents: {
          finalizationRoots: [
            { path: "../scratch-{uid}/{unknown}", disposition: "output" },
            { path: "../exports", disposition: "output" },
          ],
        },
      }),
    );
    roots.push(root);
    const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
    try {
      Object.defineProperty(process, "platform", { value: "win32" });
      expect(inspectFinalizationRoots(root)).toEqual({
        roots: [{ path: "../exports", disposition: "output" }],
        unknownTokens: ["{unknown}"],
      });
    } finally {
      Object.defineProperty(process, "platform", platform);
    }
  });

  test("preserves unknown tokens literally and reports each once", () => {
    const root = makeRoot(
      JSON.stringify({
        agents: { finalizationRoots: [{ path: "../{user}/{user}/{UID}", disposition: "git" }] },
      }),
    );
    roots.push(root);
    expect(inspectFinalizationRoots(root)).toEqual({
      roots: [{ path: "../{user}/{user}/{UID}", disposition: "git" }],
      unknownTokens: ["{user}", "{UID}"],
    });
  });
});

describe("stripJsonComments", () => {
  test("leaves comment-like runs inside strings alone", () => {
    const out = stripJsonComments(`{ "url": "http://x/y", "n": 1 /* c */ }`);
    expect(JSON.parse(out)).toEqual({ url: "http://x/y", n: 1 });
  });
});

// The tunable coord/artifact/backup/sync accessors and the config keys they honor.

describe("coordFreshnessSeconds", () => {
  const roots: string[] = [];
  const saved = {
    coord: process.env.HARNERY_AGENT_COORD_FRESHNESS,
  };
  beforeEach(() => {
    delete process.env.HARNERY_AGENT_COORD_FRESHNESS;
  });
  afterEach(() => {
    for (const r of roots.splice(0)) removeDir(r);
    for (const [k, v] of [["HARNERY_AGENT_COORD_FRESHNESS", saved.coord]] as const) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  test("defaults to 600 when nothing set", () => {
    const root = makeRoot(`{}`);
    roots.push(root);
    expect(coordFreshnessSeconds(root)).toBe(DEFAULT_FRESHNESS_SECS);
  });

  test("reads coord.freshness_seconds from config", () => {
    const root = makeRoot(`{ "coord": { "freshness_seconds": 1200 } }`);
    roots.push(root);
    expect(coordFreshnessSeconds(root)).toBe(1200);
  });

  test("canonical env wins over config", () => {
    process.env.HARNERY_AGENT_COORD_FRESHNESS = "45";
    const root = makeRoot(`{ "coord": { "freshness_seconds": 1200 } }`);
    roots.push(root);
    expect(coordFreshnessSeconds(root)).toBe(45);
  });

  test("invalid config value falls back to the default", () => {
    const root = makeRoot(`{ "coord": { "freshness_seconds": -5 } }`);
    roots.push(root);
    expect(coordFreshnessSeconds(root)).toBe(DEFAULT_FRESHNESS_SECS);
  });
});

describe("sessionFinalizationConfig", () => {
  test("uses safe defaults and clamps idle finalization after observation", () => {
    const empty = makeRoot(`{}`);
    const configured = makeRoot(
      JSON.stringify({
        coord: {
          finalization: {
            archive_grace_seconds: 90,
            idle_observe_seconds: 500,
            idle_finalize_seconds: 100,
            cascade_grace_seconds: 30,
            reconcile_interval_seconds: 45,
          },
        },
      }),
    );
    expect(sessionFinalizationConfig(empty)).toMatchObject({
      archiveGraceSeconds: 600,
      idleObserveSeconds: 259_200,
      idleFinalizeSeconds: 604_800,
      cascadeGraceSeconds: 3_600,
      reconcileIntervalSeconds: 900,
    });
    expect(sessionFinalizationConfig(configured)).toEqual({
      archiveGraceSeconds: 90,
      idleObserveSeconds: 500,
      idleFinalizeSeconds: 500,
      cascadeGraceSeconds: 30,
      reconcileIntervalSeconds: 45,
    });
    removeDir(empty);
    removeDir(configured);
  });
});

describe("artifactDefaultRetentionDays", () => {
  const roots: string[] = [];
  const saved = process.env.HARNERY_ARTIFACT_RETENTION_DAYS;

  beforeEach(() => {
    delete process.env.HARNERY_ARTIFACT_RETENTION_DAYS;
  });
  afterEach(() => {
    for (const r of roots.splice(0)) removeDir(r);
    if (saved === undefined) delete process.env.HARNERY_ARTIFACT_RETENTION_DAYS;
    else process.env.HARNERY_ARTIFACT_RETENTION_DAYS = saved;
  });

  test("defaults to three days and reads project config", () => {
    const empty = makeRoot(`{}`);
    const configured = makeRoot(`{ "artifacts": { "default_retention_days": 7 } }`);
    roots.push(empty, configured);
    expect(artifactDefaultRetentionDays(empty)).toBe(3);
    expect(artifactDefaultRetentionDays(configured)).toBe(7);
  });

  test("environment override wins and invalid values fail closed to config", () => {
    const root = makeRoot(`{ "artifacts": { "default_retention_days": 5 } }`);
    roots.push(root);
    process.env.HARNERY_ARTIFACT_RETENTION_DAYS = "9";
    expect(artifactDefaultRetentionDays(root)).toBe(9);
    process.env.HARNERY_ARTIFACT_RETENTION_DAYS = "-1";
    expect(artifactDefaultRetentionDays(root)).toBe(5);
  });
});

describe("bounded local storage settings", () => {
  const roots: string[] = [];

  afterEach(() => {
    for (const root of roots.splice(0)) removeDir(root);
  });

  test("uses conservative artifact and closed-epoch defaults", () => {
    const root = makeRoot(`{}`);
    roots.push(root);
    expect(artifactMaxBytes(root)).toBe(20 * 1024 * 1024 * 1024);
    expect(artifactMaxUnitBytes(root)).toBe(1024 * 1024 * 1024);
    expect(eventLedgerArchivePolicy(root)).toEqual({
      maxBytes: 1024 * 1024 * 1024,
      maxAgeDays: 7,
      keepMin: 2,
      autoClean: true,
    });
  });

  test("reads valid project overrides and ignores unsafe values", () => {
    const root = makeRoot(`{
      "artifacts": { "max_bytes": 134217728, "max_unit_bytes": 33554432 },
      "events": {
        "archive_max_bytes": 268435456,
        "archive_max_age_days": 14,
        "archive_keep_min": 4,
        "archive_auto_clean": false
      }
    }`);
    const invalid = makeRoot(`{
      "artifacts": { "max_bytes": 1, "max_unit_bytes": -1 },
      "events": { "archive_max_bytes": 1, "archive_max_age_days": 0, "archive_keep_min": 0 }
    }`);
    roots.push(root, invalid);
    expect(artifactMaxBytes(root)).toBe(134217728);
    expect(artifactMaxUnitBytes(root)).toBe(33554432);
    expect(eventLedgerArchivePolicy(root)).toEqual({
      maxBytes: 268435456,
      maxAgeDays: 14,
      keepMin: 4,
      autoClean: false,
    });
    expect(artifactMaxBytes(invalid)).toBe(20 * 1024 * 1024 * 1024);
    expect(eventLedgerArchivePolicy(invalid).keepMin).toBe(2);
  });
});

describe("backupConfig", () => {
  const roots: string[] = [];
  const saved = {
    repo: process.env.HARNERY_RESTIC_REPO,
    pw: process.env.HARNERY_RESTIC_PASSWORD_FILE,
  };
  beforeEach(() => {
    delete process.env.HARNERY_RESTIC_REPO;
    delete process.env.HARNERY_RESTIC_PASSWORD_FILE;
  });
  afterEach(() => {
    for (const r of roots.splice(0)) removeDir(r);
    for (const [k, v] of [
      ["HARNERY_RESTIC_REPO", saved.repo],
      ["HARNERY_RESTIC_PASSWORD_FILE", saved.pw],
    ] as const) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  test("built-in defaults when config is empty", () => {
    const root = makeRoot(`{}`);
    roots.push(root);
    const c = backupConfig(root);
    expect(c.repo).toContain(join("harnery", "restic-repo"));
    expect(c.passwordFile).toContain(join("harnery", "restic-password"));
    expect(c.include).toEqual([]);
    expect(c.exclude).toEqual([]);
    expect(c.maxBytes).toBe(50 * 1_024 * 1_024);
    expect(c.schedule).toBeNull();
    expect([c.keepDaily, c.keepWeekly, c.keepMonthly]).toEqual([7, 4, 6]);
  });

  test("reads repo/password_file/keep_* from config", () => {
    const root = makeRoot(
      `{ "backup": { "repo": "rclone:gdrive:hb/proj", "password_file": "/etc/pw", "keep_daily": 14, "keep_weekly": 8, "keep_monthly": 12 } }`,
    );
    roots.push(root);
    const c = backupConfig(root);
    expect(c.repo).toBe("rclone:gdrive:hb/proj");
    expect(c.passwordFile).toBe("/etc/pw");
    expect([c.keepDaily, c.keepWeekly, c.keepMonthly]).toEqual([14, 8, 12]);
  });

  test("env repo wins over config repo", () => {
    process.env.HARNERY_RESTIC_REPO = "/env/repo";
    const root = makeRoot(`{ "backup": { "repo": "/cfg/repo" } }`);
    roots.push(root);
    expect(backupConfig(root).repo).toBe("/env/repo");
  });

  test("reads selection, size, schedule, and a root-relative password file", () => {
    const root = makeRoot(
      `{ "backup": { "password_file": ".credentials/restic.password", "include": ["extra"], "exclude": ["workflow-run-history"], "max_bytes": 12345, "schedule": { "if_stale": "24h", "tags": ["daily"] } } }`,
    );
    roots.push(root);
    expect(backupConfig(root)).toMatchObject({
      passwordFile: join(root, ".credentials", "restic.password"),
      include: ["extra"],
      exclude: ["workflow-run-history"],
      maxBytes: 12345,
      schedule: { ifStale: "24h", tags: ["daily"] },
    });
  });
});

describe("user-global config layer", () => {
  const roots: string[] = [];
  const savedXdg = process.env.XDG_CONFIG_HOME;
  const savedBin = process.env.HARNERY_BIN;

  beforeEach(() => {
    delete process.env.HARNERY_BIN;
  });
  afterEach(() => {
    for (const r of roots.splice(0)) removeDir(r);
    if (savedXdg === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = savedXdg;
    if (savedBin === undefined) delete process.env.HARNERY_BIN;
    else process.env.HARNERY_BIN = savedBin;
  });

  /** Point XDG_CONFIG_HOME at a temp dir carrying a user-global config, return the project root. */
  function withGlobal(globalBody: string, projectBody?: string): string {
    const xdg = mkdtempSync(join(tmpdir(), "harnery-xdg-"));
    roots.push(xdg);
    mkdirSync(join(xdg, "harnery"), { recursive: true });
    writeFileSync(join(xdg, "harnery", "config.jsonc"), globalBody);
    process.env.XDG_CONFIG_HOME = xdg;
    const root = makeRoot(projectBody);
    roots.push(root);
    return root;
  }

  test("a user-global value is read when the project omits it", () => {
    const root = withGlobal(`{ "coord": { "freshness_seconds": 300 } }`, `{}`);
    delete process.env.HARNERY_AGENT_COORD_FRESHNESS;
    expect(coordFreshnessSeconds(root)).toBe(300);
  });

  test("project overrides the user-global value field-by-field", () => {
    const root = withGlobal(
      `{ "backup": { "repo": "/global/repo", "keep_daily": 30 } }`,
      `{ "backup": { "repo": "/project/repo" } }`,
    );
    delete process.env.HARNERY_RESTIC_REPO;
    const c = backupConfig(root);
    // project wins on repo; global keep_daily survives the merge (not wiped).
    expect(c.repo).toBe("/project/repo");
    expect(c.keepDaily).toBe(30);
  });

  test("pinnedBinName ignores a user-global binName (project-only)", () => {
    const root = withGlobal(`{ "binName": "globalcli" }`, `{}`);
    expect(pinnedBinName(root)).toBeNull();
    // resolveBinName, by contrast, DOES honor the global fallback.
    expect(resolveBinName(root)).toBe("globalcli");
  });
});

describe("codexWindowsBridgeConfig", () => {
  const roots: string[] = [];
  afterEach(() => {
    for (const root of roots.splice(0)) removeDir(root);
  });
  const root = (body?: string) => {
    const r = makeRoot(body);
    roots.push(r);
    return r;
  };

  test("is off without the key", () => {
    expect(codexWindowsBridgeConfig(root("{}"))).toEqual({ entryPoint: null, error: null });
    expect(codexWindowsBridgeConfig(root())).toEqual({ entryPoint: null, error: null });
  });

  test("returns a plain command name", () => {
    const r = root('{ "hooks": { "codexWindowsBridge": { "entryPoint": "codex-wsl-hook" } } }');
    expect(codexWindowsBridgeConfig(r)).toEqual({ entryPoint: "codex-wsl-hook", error: null });
  });

  test("ignores and reports a value that could inject PowerShell", () => {
    for (const bad of ['"x; rm -rf /"', '"$(evil)"', '"a b"', '""', "7"]) {
      const r = root(`{ "hooks": { "codexWindowsBridge": { "entryPoint": ${bad} } } }`);
      const result = codexWindowsBridgeConfig(r);
      expect(result.entryPoint).toBeNull();
      expect(result.error).toContain("hooks.codexWindowsBridge.entryPoint");
    }
  });
});

describe("portableHookCommands", () => {
  const roots: string[] = [];
  afterEach(() => {
    for (const root of roots.splice(0)) removeDir(root);
  });
  const root = (body?: string) => {
    const r = makeRoot(body);
    roots.push(r);
    return r;
  };

  test("is off without the key", () => {
    expect(portableHookCommands(root())).toBe(false);
    expect(portableHookCommands(root("{}"))).toBe(false);
    expect(portableHookCommands(root('{ "hooks": {} }'))).toBe(false);
  });

  test("is on only for literal true", () => {
    expect(portableHookCommands(root('{ "hooks": { "portableCommands": true } }'))).toBe(true);
    for (const value of ["false", '"true"', "1", "{}"]) {
      expect(portableHookCommands(root(`{ "hooks": { "portableCommands": ${value} } }`))).toBe(
        false,
      );
    }
  });
});

describe("readAdmissionConfig", () => {
  test("undefined without an admission block", () => {
    const root = makeRoot("{}");
    try {
      expect(readAdmissionConfig(root)).toBeUndefined();
    } finally {
      removeDir(root);
    }
  });

  test("reads resources and guard, dropping malformed values one by one", () => {
    const root = makeRoot(`{
      // comments are fine
      "admission": {
        "resources": {
          "build": {
            "capacity": 2,
            "timeout_minutes": 30,
            "defer_on_pressure": { "psi_full_avg10": 40, "max_wait_seconds": 300 }
          },
          "media": { "capacity": 0, "timeout_minutes": 1.5, "defer_on_pressure": { "psi_full_avg10": 40 } },
          "busy": { "defer_on_cpu": { "runnable_per_cpu": 1.75, "max_wait_seconds": 300, "settle_seconds": 0, "release_per_cpu": 9, "rest_seconds": 900 } },
          "merely-full": { "defer_on_cpu": { "runnable_per_cpu": 1, "max_wait_seconds": 300 } },
          "unbounded": { "defer_on_cpu": { "runnable_per_cpu": 1.75 } },
          "bad": "nope"
        },
        "guard": { "resource": "build" }
      }
    }`);
    try {
      expect(readAdmissionConfig(root)).toEqual({
        resources: {
          build: {
            capacity: 2,
            timeout_minutes: 30,
            defer_on_pressure: { psi_full_avg10: 40, max_wait_seconds: 300 },
          },
          media: {},
          busy: {
            defer_on_cpu: {
              runnable_per_cpu: 1.75,
              max_wait_seconds: 300,
              settle_seconds: 0,
              rest_seconds: 900,
            },
          },
          "merely-full": {},
          unbounded: {},
        },
        guard: { resource: "build" },
      });
    } finally {
      removeDir(root);
    }
  });
});

describe("readAdmissionConfig guard programs", () => {
  const entry = { program: "encoder", resource: "media", args_any: ["-b"], args_none: ["--help"] };
  const guard = (admission: unknown, local?: unknown) => {
    const root = makeRoot(JSON.stringify({ admission }));
    try {
      if (local) {
        writeFileSync(
          join(root, ".harnery", "config.local.jsonc"),
          JSON.stringify({ admission: local }),
        );
      }
      return readAdmissionConfig(root)?.guard;
    } finally {
      removeDir(root);
    }
  };

  test("work without a resource for heavy checks, and drop whole when malformed", () => {
    const programs = [
      entry,
      { program: "encoder", resource: "undeclared" },
      { program: "/opt/encoder", resource: "media" },
      { program: "other", resource: "media", args_any: "-b" },
      { program: "other", resource: "media", args_none: [] },
      "nope",
    ];
    expect(guard({ resources: { media: {} }, guard: { programs } })).toEqual({
      programs: [entry],
    });
    expect(guard({ resources: { media: {} }, guard: { programs: [] } })).toBeUndefined();
  });

  test("turning the resource off on one machine turns its programs off", () => {
    const shared = { resources: { media: {} }, guard: { resource: "build", programs: [entry] } };
    expect(guard(shared)?.programs).toHaveLength(1);
    expect(guard(shared, { resources: { media: false } })).toEqual({ resource: "build" });
  });
});

describe("readAutoUpdateConfig", () => {
  test("null without an autoUpdate section", () => {
    const root = makeRoot("{}");
    try {
      expect(readAutoUpdateConfig(root)).toBeNull();
    } finally {
      removeDir(root);
    }
  });

  test("null when the project has no config file", () => {
    const root = makeRoot();
    try {
      expect(readAutoUpdateConfig(root)).toBeNull();
    } finally {
      removeDir(root);
    }
  });

  test("defaults fill an enabled section", () => {
    const root = makeRoot(JSON.stringify({ autoUpdate: { enabled: true } }));
    try {
      expect(readAutoUpdateConfig(root)).toEqual({
        enabled: true,
        checkMinutes: 15,
        steps: [],
        dailySteps: [],
        watch: [],
        timeoutMinutes: 20,
        cleanup: true,
      });
    } finally {
      removeDir(root);
    }
  });

  test("enabled is true only for exactly true", () => {
    const root = makeRoot(JSON.stringify({ autoUpdate: { enabled: "yes" } }));
    try {
      expect(readAutoUpdateConfig(root)?.enabled).toBe(false);
    } finally {
      removeDir(root);
    }
  });

  test("drops malformed steps and watch entries, clamps numbers", () => {
    const root = makeRoot(`{
      // comments are allowed
      "autoUpdate": {
        "enabled": true,
        "steps": [["bin/pull", "--quiet"], [], ["ok", ""], "bin/x", [1], ["bin/sync"]],
        "dailySteps": [["bin/doctor"], null],
        "watch": ["~/.tool/hooks.json", "", 3, "$HOME/x"],
        "checkMinutes": 0,
        "timeoutMinutes": 9999,
        "cleanup": false
      }
    }`);
    try {
      expect(readAutoUpdateConfig(root)).toEqual({
        enabled: true,
        checkMinutes: 1,
        steps: [["bin/pull", "--quiet"], ["bin/sync"]],
        dailySteps: [["bin/doctor"]],
        watch: ["~/.tool/hooks.json", "$HOME/x"],
        timeoutMinutes: 240,
        cleanup: false,
      });
    } finally {
      removeDir(root);
    }
  });

  test("upper clamp on checkMinutes and fallback for non-numbers", () => {
    const root = makeRoot(
      JSON.stringify({ autoUpdate: { enabled: true, checkMinutes: 5000, timeoutMinutes: "x" } }),
    );
    try {
      const cfg = readAutoUpdateConfig(root);
      expect(cfg?.checkMinutes).toBe(1440);
      expect(cfg?.timeoutMinutes).toBe(20);
    } finally {
      removeDir(root);
    }
  });

  test("ignores a user-global autoUpdate section", () => {
    const root = makeRoot("{}");
    const xdg = mkdtempSync(join(tmpdir(), "harnery-autoupdate-xdg-"));
    const prev = process.env.XDG_CONFIG_HOME;
    process.env.XDG_CONFIG_HOME = xdg;
    try {
      mkdirSync(join(xdg, "harnery"), { recursive: true });
      writeFileSync(
        join(xdg, "harnery", "config.jsonc"),
        JSON.stringify({ autoUpdate: { enabled: true } }),
      );
      expect(readAutoUpdateConfig(root)).toBeNull();
    } finally {
      if (prev === undefined) delete process.env.XDG_CONFIG_HOME;
      else process.env.XDG_CONFIG_HOME = prev;
      removeDir(root);
      removeDir(xdg);
    }
  });
});

describe("readComputerConfig", () => {
  const none = {};

  test("off unless the project turns it on", () => {
    expect(readComputerConfig(makeRoot(), none)).toMatchObject({ enabled: false, mode: "off" });
    expect(readComputerConfig(makeRoot('{"computer":{}}'), none).mode).toBe("off");
  });

  test("mode wins; enabled true without mode means on", () => {
    expect(readComputerConfig(makeRoot('{"computer":{"enabled":true}}'), none).mode).toBe("on");
    const ask = readComputerConfig(
      makeRoot('{"computer":{"mode":"ask-each-task","grant_minutes":15}}'),
      none,
    );
    expect(ask).toMatchObject({
      enabled: true,
      mode: "ask-each-task",
      project_enabled: true,
      grant_minutes: 15,
    });
  });

  test("the quiet wait before a foreground action is tunable, and 0 is a setting", () => {
    const read = (body: string) =>
      readComputerConfig(makeRoot(`{"computer":{"mode":"on",${body}}}`), none);
    expect(read('"foreground_quiet_seconds":5,"foreground_wait_seconds":90')).toMatchObject({
      foreground_quiet_seconds: 5,
      foreground_wait_seconds: 90,
    });
    expect(read('"foreground_quiet_seconds":0').foreground_quiet_seconds).toBe(0);
    const bad = read('"foreground_quiet_seconds":-1,"foreground_wait_seconds":"long"');
    expect(bad.foreground_quiet_seconds).toBeUndefined();
    expect(bad.foreground_wait_seconds).toBeUndefined();
  });

  test("a malformed or contradictory section is off and says why", () => {
    const bad = readComputerConfig(makeRoot('{"computer":{"mode":"yes"}}'), none);
    expect(bad).toMatchObject({ enabled: false, mode: "off" });
    expect(bad.config_error).toContain("computer.mode must be one of");
    const clash = readComputerConfig(makeRoot('{"computer":{"enabled":false,"mode":"on"}}'), none);
    expect(clash.mode).toBe("off");
    expect(clash.config_error).toContain("remove one of them");
  });

  test("a person's own mode applies only where the project allows desktop control", () => {
    const root = makeRoot('{"computer":{"mode":"ask-each-task"}}');
    expect(readComputerConfig(root, { mode: "on" })).toMatchObject({
      mode: "on",
      mode_source: "user-default",
      project_mode: "ask-each-task",
    });
    expect(readComputerConfig(root, { mode: "on", projects: { [root]: "off" } })).toMatchObject({
      enabled: false,
      mode: "off",
      mode_source: "user-project",
      project_enabled: true,
    });
    const offRoot = makeRoot('{"computer":{"mode":"off"}}');
    expect(
      readComputerConfig(offRoot, { mode: "on", projects: { [offRoot]: "on" } }),
    ).toMatchObject({
      enabled: false,
      mode: "off",
      mode_source: "project",
    });
  });

  test("personal choices round-trip through computer.json", () => {
    const file = join(mkdtempSync(join(tmpdir(), "harnery-computer-prefs-")), "computer.json");
    writeComputerPreference(null, "ask-once-per-session", file);
    writeComputerPreference("/p", "on", file);
    expect(readComputerPreferences(file)).toEqual({
      mode: "ask-once-per-session",
      projects: { "/p": "on" },
    });
    writeComputerPreference("/p", null, file);
    writeComputerPreference(null, null, file);
    expect(readComputerPreferences(file)).toEqual({});
  });

  test("agent sign-in is off unless the project allows it and the person turns it on", () => {
    const root = makeRoot('{"computer":{"mode":"ask-each-task","sign_in":true}}');
    expect(readComputerConfig(root, none)).toMatchObject({
      sign_in: false,
      project_sign_in: true,
      sign_in_source: "default",
    });
    expect(readComputerConfig(root, { sign_in: true })).toMatchObject({
      sign_in: true,
      sign_in_source: "user-default",
    });
    expect(
      readComputerConfig(root, { sign_in: true, sign_in_projects: { [root]: false } }),
    ).toMatchObject({ sign_in: false, sign_in_source: "user-project" });
    // Without desktop control, nobody's choice turns it on, but the saved choice is reported.
    expect(readComputerConfig(root, { mode: "off", sign_in: true })).toMatchObject({
      sign_in: false,
      person_sign_in: true,
    });
    const notAllowed = makeRoot('{"computer":{"mode":"ask-each-task"}}');
    expect(readComputerConfig(notAllowed, { sign_in: true })).toMatchObject({
      sign_in: false,
      project_sign_in: false,
    });
    const desktopOff = makeRoot('{"computer":{"mode":"off","sign_in":true}}');
    expect(readComputerConfig(desktopOff, { sign_in: true }).project_sign_in).toBe(false);
  });

  test("sign-in choices round-trip beside the mode", () => {
    const file = join(mkdtempSync(join(tmpdir(), "harnery-computer-prefs-")), "computer.json");
    writeComputerPreference(null, "on", file);
    writeSignInPreference("/p", true, file);
    writeSignInPreference(null, false, file);
    expect(readComputerPreferences(file)).toEqual({
      mode: "on",
      sign_in: false,
      sign_in_projects: { "/p": true },
    });
    writeSignInPreference("/p", null, file);
    writeSignInPreference(null, null, file);
    expect(readComputerPreferences(file)).toEqual({ mode: "on" });
  });

  test("browser attach is off unless the project allows it and the person turns it on", () => {
    const root = makeRoot('{"computer":{"mode":"on","browser_attach":true}}');
    expect(readComputerConfig(root, none)).toMatchObject({
      browser_attach: false,
      project_browser_attach: true,
      browser_attach_source: "default",
    });
    expect(readComputerConfig(root, { browser_attach: true })).toMatchObject({
      browser_attach: true,
      browser_attach_source: "user-default",
    });
    expect(
      readComputerConfig(root, {
        browser_attach: true,
        browser_attach_projects: { [root]: false },
      }),
    ).toMatchObject({ browser_attach: false, browser_attach_source: "user-project" });
    expect(readComputerConfig(root, { mode: "off", browser_attach: true })).toMatchObject({
      browser_attach: false,
      person_browser_attach: true,
    });
    // Agent sign-in and browser attach are separate choices.
    expect(readComputerConfig(root, { sign_in: true }).browser_attach).toBe(false);
    const notAllowed = makeRoot('{"computer":{"mode":"on","sign_in":true}}');
    expect(readComputerConfig(notAllowed, { browser_attach: true })).toMatchObject({
      browser_attach: false,
      project_browser_attach: false,
    });
  });

  test("browser-attach choices round-trip beside the other choices", () => {
    const file = join(mkdtempSync(join(tmpdir(), "harnery-computer-prefs-")), "computer.json");
    writeSignInPreference(null, true, file);
    writeBrowserAttachPreference("/p", true, file);
    expect(readComputerPreferences(file)).toEqual({
      sign_in: true,
      browser_attach_projects: { "/p": true },
    });
    writeBrowserAttachPreference("/p", null, file);
    expect(readComputerPreferences(file)).toEqual({ sign_in: true });
  });

  test("agent windows default to the smallest size in the secondary display's bottom-right corner", () => {
    const placement = readComputerConfig(makeRoot('{"computer":{"mode":"on"}}'), none);
    expect(placement.agent_window).toEqual({
      display: "secondary",
      corner: "bottom-right",
      margin: 0,
      move_apps: true,
    });
    expect(placement.agent_window_source).toBe("default");
    // Placement belongs to the machine, so it resolves with desktop control off too.
    expect(readComputerConfig(makeRoot(), { agent_window: { corner: "top-left" } })).toMatchObject({
      agent_window: { corner: "top-left" },
      agent_window_source: "user",
    });
  });

  test("the project's agent window applies under the person's, field by field", () => {
    const root = makeRoot(
      '{"computer":{"mode":"on","agent_window":{"display":"primary","corner":"top-right","width":800,"height":600,"margin":8,"move_apps":false}}}',
    );
    expect(readComputerConfig(root, none)).toMatchObject({
      agent_window: {
        display: "primary",
        corner: "top-right",
        width: 800,
        height: 600,
        margin: 8,
        move_apps: false,
      },
      agent_window_source: "project",
    });
    expect(
      readComputerConfig(root, { agent_window: { display: "2", width: 400, move_apps: true } }),
    ).toMatchObject({
      agent_window: {
        display: "2",
        corner: "top-right",
        width: 400,
        height: 600,
        margin: 8,
        move_apps: true,
      },
      agent_window_source: "user",
    });
  });

  test("a bad agent-window field is dropped and the rest kept", () => {
    const root = makeRoot(
      '{"computer":{"mode":"on","agent_window":{"display":"","corner":"middle","width":0,"height":1.5,"margin":2001,"move_apps":"yes"}}}',
    );
    const config = readComputerConfig(root, none);
    expect(config.agent_window).toEqual({
      display: "secondary",
      corner: "bottom-right",
      margin: 0,
      move_apps: true,
    });
    expect(config.agent_window_source).toBe("default");
    const mixed = makeRoot(
      '{"computer":{"mode":"on","agent_window":{"corner":"top-left","width":20001,"height":300,"margin":2000}}}',
    );
    expect(readComputerConfig(mixed, none).agent_window).toEqual({
      display: "secondary",
      corner: "top-left",
      height: 300,
      margin: 2000,
      move_apps: true,
    });
  });

  test("the person's agent-window choice is patched, field-cleared and cleared in computer.json", () => {
    const file = join(mkdtempSync(join(tmpdir(), "harnery-computer-prefs-")), "computer.json");
    writeSignInPreference(null, true, file);
    writeAgentWindowPreference({ corner: "top-left", width: 640, height: 480 }, file);
    writeAgentWindowPreference({ display: "primary", margin: 12 }, file);
    expect(readComputerPreferences(file)).toEqual({
      sign_in: true,
      agent_window: { display: "primary", corner: "top-left", width: 640, height: 480, margin: 12 },
    });
    writeAgentWindowPreference({ width: null, height: null }, file);
    expect(readComputerPreferences(file).agent_window).toEqual({
      display: "primary",
      corner: "top-left",
      margin: 12,
    });
    writeAgentWindowPreference(null, file);
    expect(readComputerPreferences(file)).toEqual({ sign_in: true });
    writeFileSync(file, JSON.stringify({ agent_window: { corner: "nowhere", margin: -1 } }));
    expect(readComputerPreferences(file)).toEqual({});
  });
});
