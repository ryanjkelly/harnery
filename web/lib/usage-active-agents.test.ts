import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AgentsSnapshot, Heartbeat } from "./coord-reader";
import type { AccountStore, AccountUsage, ToolStatus } from "./devtools-reader";
import {
  attributeActiveAgents,
  createLocalSessionStoreMatcher,
  encodeClaudeProjectDir,
  normalizeNativeSessionId,
  readUsageActiveAgents,
} from "./usage-active-agents";

function makeAccount(
  id: string,
  overrides: Partial<AccountUsage> & { stores?: AccountStore[] } = {},
): AccountUsage {
  return {
    id,
    email: `${id}@example.com`,
    org: null,
    plan: "max",
    rateLimitTier: null,
    loggedIn: true,
    authExpiresAt: null,
    stores: [],
    source: "direct",
    sourceDetail: null,
    stale: false,
    asOf: null,
    quota: null,
    usage: null,
    spend: null,
    credits: null,
    resets: null,
    notes: [],
    ...overrides,
  };
}

function makeTool(tool: ToolStatus["tool"], accounts: AccountUsage[]): ToolStatus {
  return {
    tool,
    installed: true,
    loggedIn: accounts.some((a) => a.loggedIn),
    account: accounts[0]?.email ?? null,
    plan: accounts[0]?.plan ?? null,
    rateLimitTier: null,
    authExpiresAt: null,
    sessions: null,
    lastActivity: null,
    quota: null,
    tokensUsed: null,
    api: null,
    usage: null,
    spend: null,
    accounts,
    notes: [],
  };
}

function makeHeartbeat(overrides: Partial<Heartbeat> = {}): Heartbeat {
  return {
    instance_id: "inst_session-1",
    name: "Ada",
    kind: "session",
    platform: "claude-code",
    last_heartbeat: "2026-06-01T12:00:00.000Z",
    files_touched: [],
    task: "Inspect usage board",
    activity: "working",
    task_state: "active",
    model: "model-alpha",
    age_seconds: 12,
    ...overrides,
  };
}

const tempDirs: string[] = [];

function createTempDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "usage-active-agents-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("normalizeNativeSessionId", () => {
  test("prefers non-empty native_session_id over instance_id", () => {
    expect(
      normalizeNativeSessionId({
        instance_id: "inst_fallback-id",
        native_session_id: "native-123",
      }),
    ).toBe("native-123");
  });

  test("strips leading inst_ from instance_id when native_session_id is absent or blank", () => {
    expect(
      normalizeNativeSessionId({
        instance_id: "inst_abc-456",
        native_session_id: "   ",
      }),
    ).toBe("abc-456");
    expect(normalizeNativeSessionId({ instance_id: "plain-789" })).toBe("plain-789");
  });
});

describe("encodeClaudeProjectDir", () => {
  test("replaces characters outside [A-Za-z0-9-] with hyphens", () => {
    expect(encodeClaudeProjectDir("/a/b/c")).toBe("-a-b-c");
    expect(encodeClaudeProjectDir("/tmp/test_home/my.proj 1")).toBe("-tmp-test-home-my-proj-1");
  });
});

describe("attributeActiveAgents", () => {
  test("attributes multi-account sessions via store matcher and puts misses in unattributedByTool", () => {
    const tools = [
      makeTool("claude-code", [makeAccount("acct-a"), makeAccount("acct-b")]),
      makeTool("cursor", [makeAccount("cur-only")]),
    ];

    const heartbeats = [
      makeHeartbeat({
        instance_id: "inst_s1",
        name: "Ada",
        platform: "claude-code",
        activity: "idle",
        last_heartbeat: "2026-06-01T12:05:00.000Z",
      }),
      makeHeartbeat({
        instance_id: "inst_s2",
        name: "Ben",
        platform: "claude-code",
        activity: "working",
        last_heartbeat: "2026-06-01T12:01:00.000Z",
      }),
      makeHeartbeat({
        instance_id: "inst_s3",
        name: "Cora",
        platform: "claude-code",
        activity: "working",
        last_heartbeat: "2026-06-01T12:04:00.000Z",
      }),
      makeHeartbeat({
        instance_id: "inst_s4",
        name: "Dan",
        platform: "cursor",
        activity: "idle",
        last_heartbeat: "2026-06-01T12:02:00.000Z",
      }),
    ];

    const result = attributeActiveAgents(tools, heartbeats, (tool, nativeId, account) => {
      if (tool === "claude-code" && account.id === "acct-a") {
        return nativeId === "s1" || nativeId === "s2";
      }
      return false;
    });

    expect(result.byAccount["claude-code:acct-a"]?.map((a) => [a.name, a.matchKind])).toEqual([
      ["Ben", "store"],
      ["Ada", "store"],
    ]);
    expect(result.byAccount["claude-code:acct-b"]).toBeUndefined();
    expect(result.unattributedByTool["claude-code"]?.map((a) => a.name)).toEqual(["Cora"]);
    expect(result.byAccount["cursor:cur-only"]?.map((a) => [a.name, a.matchKind])).toEqual([
      ["Dan", "single-account"],
    ]);
    expect(new Set(result.agentNames)).toEqual(new Set(["Ada", "Ben", "Cora", "Dan"]));
  });

  test("falls back to single-account when multiple accounts exist but only one is loggedIn", () => {
    const tools = [
      makeTool("codex", [
        makeAccount("signed-out", { loggedIn: false }),
        makeAccount("active-acct", { loggedIn: true }),
      ]),
    ];
    const heartbeats = [
      makeHeartbeat({
        instance_id: "inst_codex-1",
        name: "Eli",
        platform: "codex",
      }),
    ];

    const result = attributeActiveAgents(tools, heartbeats, () => false);
    expect(result.byAccount["codex:active-acct"]?.map((a) => [a.name, a.matchKind])).toEqual([
      ["Eli", "single-account"],
    ]);
    expect(result.unattributedByTool.codex).toBeUndefined();
  });

  test("skips empty names, ignores unsupported platforms, dedupes instance_id, and sorts working/newest first", () => {
    const tools = [makeTool("antigravity", [makeAccount("ag-1")])];
    const heartbeats = [
      makeHeartbeat({
        instance_id: "inst_empty",
        name: "   ",
        platform: "antigravity",
      }),
      makeHeartbeat({
        instance_id: "inst_other",
        name: "Ghost",
        platform: "opencode",
      }),
      makeHeartbeat({
        instance_id: "inst_null",
        name: "NullPlatform",
        platform: null,
      }),
      makeHeartbeat({
        instance_id: "inst_dup",
        name: "Fay",
        platform: "antigravity",
        activity: "idle",
        last_heartbeat: "2026-06-01T12:00:00.000Z",
      }),
      makeHeartbeat({
        instance_id: "inst_dup",
        name: "Fay",
        platform: "antigravity",
        activity: "working",
        last_heartbeat: "2026-06-01T12:03:00.000Z",
      }),
      makeHeartbeat({
        instance_id: "inst_newer-working",
        name: "Gus",
        platform: "antigravity",
        activity: "working",
        last_heartbeat: "2026-06-01T12:09:00.000Z",
      }),
      makeHeartbeat({
        instance_id: "inst_idle-newest",
        name: "Hana",
        platform: "antigravity",
        activity: "idle",
        last_heartbeat: "2026-06-01T12:15:00.000Z",
      }),
    ];

    const result = attributeActiveAgents(tools, heartbeats, () => true);
    expect(result.byAccount["antigravity:ag-1"]?.map((a) => a.name)).toEqual([
      "Gus",
      "Fay",
      "Hana",
    ]);
    expect(result.agentNames).toHaveLength(3);
  });
});

describe("createLocalSessionStoreMatcher", () => {
  test("matches claude-code sessions via encoded project dir and fallback subdir scan", () => {
    const root = createTempDir();
    const projectRoot = path.join(root, "workspace");
    const claudeA = path.join(root, ".claude_a");
    const claudeB = path.join(root, ".claude_b");

    const encoded = encodeClaudeProjectDir(projectRoot);
    mkdirSync(path.join(claudeA, "projects", encoded), { recursive: true });
    writeFileSync(path.join(claudeA, "projects", encoded, "sess-fast.jsonl"), "{}\n");

    mkdirSync(path.join(claudeB, "projects", "-other-workspace"), { recursive: true });
    writeFileSync(
      path.join(claudeB, "projects", "-other-workspace", "sess-fallback.jsonl"),
      "{}\n",
    );

    const acctA = makeAccount("a", {
      stores: [{ kind: "claude-dir", path: claudeA, loggedIn: true, authExpiresAt: null }],
    });
    const acctB = makeAccount("b", {
      stores: [{ kind: "claude-dir", path: claudeB, loggedIn: true, authExpiresAt: null }],
    });

    const matcher = createLocalSessionStoreMatcher(projectRoot);
    expect(matcher("claude-code", "sess-fast", acctA)).toBe(true);
    expect(matcher("claude-code", "sess-fast", acctB)).toBe(false);
    expect(matcher("claude-code", "sess-fallback", acctA)).toBe(false);
    expect(matcher("claude-code", "sess-fallback", acctB)).toBe(true);
  });

  test("matches antigravity sessions via brain directory for acp and cli stores", () => {
    const root = createTempDir();
    const agA = path.join(root, ".ag_a");
    const agB = path.join(root, ".ag_b");
    mkdirSync(path.join(agA, "brain", "conv-1"), { recursive: true });
    mkdirSync(path.join(agB, "brain", "conv-2"), { recursive: true });

    const acctA = makeAccount("a", {
      stores: [{ kind: "antigravity-acp", path: agA, loggedIn: true, authExpiresAt: null }],
    });
    const acctB = makeAccount("b", {
      stores: [
        {
          kind: "antigravity-cli" as AccountStore["kind"],
          path: agB,
          loggedIn: true,
          authExpiresAt: null,
        },
      ],
    });

    const matcher = createLocalSessionStoreMatcher(root);
    expect(matcher("antigravity", "conv-1", acctA)).toBe(true);
    expect(matcher("antigravity", "conv-1", acctB)).toBe(false);
    expect(matcher("antigravity", "conv-2", acctB)).toBe(true);
  });

  test("matches codex sessions via producer runtime_transcript_path and date-dir fallback without prefix collisions", () => {
    const root = createTempDir();
    const codexBase = path.join(root, ".codex");
    const codexWork = path.join(root, ".codex-work");
    const producerDir = path.join(root, ".harnery", "ledgers", "v3", "private-producers", "codex");
    mkdirSync(producerDir, { recursive: true });

    writeFileSync(
      path.join(producerDir, "hid_aaa.json"),
      JSON.stringify({
        instance_id: "inst_codex-work-1",
        runtime_transcript_path: path.join(
          codexWork,
          "sessions",
          "2026",
          "06",
          "01",
          "rollout-codex-work-1.jsonl",
        ),
      }),
    );
    writeFileSync(path.join(producerDir, "hid_bad.json"), "{not-valid-json");

    // Fallback day directory for a session without a producer runtime_transcript_path.
    const now = new Date();
    const pad = (n: number) => String(n).padStart(2, "0");
    const todayDir = path.join(
      codexBase,
      "sessions",
      String(now.getFullYear()),
      pad(now.getMonth() + 1),
      pad(now.getDate()),
    );
    mkdirSync(todayDir, { recursive: true });
    writeFileSync(path.join(todayDir, "rollout-2026-06-01T10-00-00-codex-fallback-2.jsonl"), "");

    const acctBase = makeAccount("base", {
      stores: [{ kind: "codex-home", path: codexBase, loggedIn: true, authExpiresAt: null }],
    });
    const acctWork = makeAccount("work", {
      stores: [{ kind: "codex-home", path: codexWork, loggedIn: true, authExpiresAt: null }],
    });

    const matcher = createLocalSessionStoreMatcher(root);
    expect(matcher("codex", "codex-work-1", acctBase)).toBe(false);
    expect(matcher("codex", "codex-work-1", acctWork)).toBe(true);
    expect(matcher("codex", "codex-fallback-2", acctBase)).toBe(true);
    expect(matcher("codex", "codex-fallback-2", acctWork)).toBe(false);
    expect(matcher("codex", "../escape", acctBase)).toBe(false);
  });

  test("readUsageActiveAgents wires injected AgentsSnapshot and rootDir end to end", () => {
    const root = createTempDir();
    const claudeA = path.join(root, ".claude_a");
    const encoded = encodeClaudeProjectDir(root);
    mkdirSync(path.join(claudeA, "projects", encoded), { recursive: true });
    writeFileSync(path.join(claudeA, "projects", encoded, "live-1.jsonl"), "{}\n");

    const tools = [
      makeTool("claude-code", [
        makeAccount("a", {
          stores: [{ kind: "claude-dir", path: claudeA, loggedIn: true, authExpiresAt: null }],
        }),
        makeAccount("b", {
          stores: [
            {
              kind: "claude-dir",
              path: path.join(root, ".claude_missing"),
              loggedIn: true,
              authExpiresAt: null,
            },
          ],
        }),
      ]),
    ];

    const snap: AgentsSnapshot = {
      active: [
        makeHeartbeat({
          instance_id: "inst_live-1",
          name: "Iris",
          platform: "claude-code",
          activity: "working",
        }),
        makeHeartbeat({
          instance_id: "inst_live-2",
          name: "Jude",
          platform: "claude-code",
          activity: "idle",
        }),
      ],
      stale: [],
      terminal: [],
      claims: [],
      meta: {
        scanned_dir: path.join(root, ".harnery", "active"),
        count: 2,
        invalid: [],
        stale_threshold_seconds: 300,
        read_state: { ok: true },
      },
    };

    const result = readUsageActiveAgents(tools, { agents: snap, rootDir: root });
    expect(result.byAccount["claude-code:a"]?.map((a) => [a.name, a.matchKind])).toEqual([
      ["Iris", "store"],
    ]);
    expect(result.unattributedByTool["claude-code"]?.map((a) => a.name)).toEqual(["Jude"]);
    expect(result.agentNames).toEqual(["Iris", "Jude"]);
  });
});
