import { Database } from "bun:sqlite";
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { removeDir } from "../../../../tests/helpers/remove-dir.ts";
import { clearPresence, readPresence, writePresence } from "../../../lib/presence.ts";
import { T3_DELEGATED_THREAD_PREFIX } from "../../agents/session-title/surfaces/t3-code.ts";
import { sha256V3 } from "../../events/v3/canonical.ts";
import { initializeEventLedgerV3 } from "../../events/v3/index.ts";
import { detectTurnPresence } from "./index.ts";
import { detectT3Presence } from "./t3-presence.ts";

const HARNERY_DIR = resolve(import.meta.dir, "../../../..");
const AGENT_HOOK_TS = join(HARNERY_DIR, "src", "core", "hooks", "cli.ts");

const SCHEMA_SQL = `
CREATE TABLE orchestration_v2_projection_messages (
  message_id TEXT PRIMARY KEY,
  thread_id TEXT NOT NULL,
  role TEXT NOT NULL,
  created_at TEXT NOT NULL,
  payload_json TEXT NOT NULL
);
CREATE INDEX orchestration_v2_projection_messages_thread_created_idx
  ON orchestration_v2_projection_messages(thread_id, created_at, message_id);
`;

interface SeedMessage {
  messageId: string;
  threadId: string;
  role: "user" | "assistant";
  createdAt: string;
  payload: Record<string, unknown>;
}

function createT3Store(dir: string, messages: SeedMessage[], wal = false): string {
  const dbPath = join(dir, ".t3", "userdata", "statev2.sqlite");
  mkdirSync(join(dir, ".t3", "userdata"), { recursive: true });
  const db = new Database(dbPath);
  if (wal) db.exec("PRAGMA journal_mode = WAL");
  db.exec(SCHEMA_SQL);
  const insert = db.query(
    "INSERT INTO orchestration_v2_projection_messages (message_id, thread_id, role, created_at, payload_json) VALUES (?, ?, ?, ?, ?)",
  );
  for (const m of messages) {
    insert.run(m.messageId, m.threadId, m.role, m.createdAt, JSON.stringify(m.payload));
  }
  db.close();
  return dbPath;
}

function linkOpenCodeSession(dbPath: string, sessionId: string, threadId: string): void {
  const db = new Database(dbPath);
  db.exec(
    "CREATE TABLE IF NOT EXISTS orchestration_v2_projection_provider_threads (thread_id TEXT, driver TEXT, updated_at TEXT, payload_json TEXT)",
  );
  db.query(
    "INSERT INTO orchestration_v2_projection_provider_threads VALUES (?, 'opencode', '2026-12-04', ?)",
  ).run(threadId, JSON.stringify({ nativeThreadRef: { nativeId: sessionId } }));
  db.close();
}

describe("detectT3Presence", () => {
  let root: string;

  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), "harnery-t3-presence-"));
  });

  afterAll(() => {
    removeDir(root);
  });

  test("an OpenCode session is found in T3's store, whatever thread its server inherited", () => {
    const homeDir = mkdtempSync(join(root, "case-"));
    const message = (threadId: string, creationSource: string): SeedMessage => ({
      messageId: `m-${threadId}`,
      threadId,
      role: "user",
      createdAt: "2026-12-04T02:00:00.000Z",
      payload: { creationSource, createdBy: "user" },
    });
    const delegated = `${T3_DELEGATED_THREAD_PREFIX}1`;
    const dbPath = createT3Store(homeDir, [
      message("thread-inherited", "web"),
      message("thread-own", "mobile"),
      message(delegated, "mobile"),
    ]);
    linkOpenCodeSession(dbPath, "ses_own", "thread-own");
    linkOpenCodeSession(dbPath, "ses_child", delegated);
    const env = { T3CODE_THREAD_ID: "thread-inherited" };
    const opencode = (nativeSessionId?: string) =>
      detectT3Presence({ adapter: "opencode", nativeSessionId, env, homeDir });
    expect(opencode("ses_own")).toMatchObject({ kind: "detected", state: "mobile" });
    expect(opencode("ses_child")).toEqual({ kind: "ignore", reason: "delegated-thread" });
    // An unknown session says nothing; it never falls back to the inherited thread.
    expect(opencode("ses_other")).toEqual({ kind: "unavailable", reason: "no-thread-id" });
    expect(opencode()).toEqual({ kind: "unavailable", reason: "no-thread-id" });
    // Every other adapter keeps the variable T3 set in its own environment.
    expect(
      detectT3Presence({ adapter: "codex", nativeSessionId: "ses_own", env, homeDir }),
    ).toMatchObject({ kind: "detected", state: "office" });
  });

  test("maps human mobile and web user messages and uses the latest user row", () => {
    const homeDir = mkdtempSync(join(root, "case-"));
    createT3Store(homeDir, [
      {
        messageId: "m1",
        threadId: "thread-1",
        role: "user",
        createdAt: "2026-12-04T02:00:00.000Z",
        payload: { creationSource: "web", createdBy: "user" },
      },
      {
        messageId: "m2",
        threadId: "thread-1",
        role: "assistant",
        createdAt: "2026-12-04T02:01:00.000Z",
        payload: { creationSource: "provider", createdBy: "agent" },
      },
      {
        messageId: "m3",
        threadId: "thread-1",
        role: "user",
        createdAt: "2026-12-04T02:02:00.000Z",
        payload: { creationSource: "mobile", createdBy: "user" },
      },
      {
        messageId: "m4",
        threadId: "thread-2",
        role: "user",
        createdAt: "2026-12-04T02:03:00.000Z",
        payload: { creationSource: "web", createdBy: "user" },
      },
    ]);

    expect(detectT3Presence({ env: { T3CODE_THREAD_ID: "thread-1" }, homeDir })).toEqual({
      kind: "detected",
      state: "mobile",
      creationSource: "mobile",
    });
    expect(detectT3Presence({ env: { T3CODE_THREAD_ID: "thread-2" }, homeDir })).toEqual({
      kind: "detected",
      state: "office",
      creationSource: "web",
    });
  });

  test("reads uncommitted WAL frames while a writer holds the store open", () => {
    const homeDir = mkdtempSync(join(root, "wal-"));
    const dbPath = createT3Store(
      homeDir,
      [
        {
          messageId: "m1",
          threadId: "thread-wal",
          role: "user",
          createdAt: "2026-12-04T02:00:00.000Z",
          payload: { creationSource: "web", createdBy: "user" },
        },
      ],
      true,
    );

    const writer = new Database(dbPath);
    try {
      writer.exec("PRAGMA journal_mode = WAL");
      writer
        .query(
          "INSERT INTO orchestration_v2_projection_messages (message_id, thread_id, role, created_at, payload_json) VALUES (?, ?, ?, ?, ?)",
        )
        .run(
          "m2",
          "thread-wal",
          "user",
          "2026-12-04T02:05:00.000Z",
          JSON.stringify({ creationSource: "mobile", createdBy: "user" }),
        );

      expect(detectT3Presence({ env: { T3CODE_THREAD_ID: "thread-wal" }, homeDir })).toEqual({
        kind: "detected",
        state: "mobile",
        creationSource: "mobile",
      });
    } finally {
      writer.close();
    }
  });

  test("ignores delegated child threads and non-human sources", () => {
    const homeDir = mkdtempSync(join(root, "ignore-"));
    createT3Store(homeDir, [
      {
        messageId: "m-server-user",
        threadId: "thread-server",
        role: "user",
        createdAt: "2026-12-04T02:00:00.000Z",
        payload: { creationSource: "server", createdBy: "user" },
      },
      {
        messageId: "m-mcp-agent",
        threadId: "thread-mcp",
        role: "user",
        createdAt: "2026-12-04T02:00:00.000Z",
        payload: { creationSource: "mcp", createdBy: "agent" },
      },
      {
        messageId: "m-provider-agent",
        threadId: "thread-provider",
        role: "user",
        createdAt: "2026-12-04T02:00:00.000Z",
        payload: { creationSource: "provider", createdBy: "agent" },
      },
      {
        messageId: "m-mobile-agent",
        threadId: "thread-agent-mobile",
        role: "user",
        createdAt: "2026-12-04T02:00:00.000Z",
        payload: { creationSource: "mobile", createdBy: "agent" },
      },
    ]);

    expect(
      detectT3Presence({ env: { T3CODE_THREAD_ID: `${T3_DELEGATED_THREAD_PREFIX}abc` }, homeDir }),
    ).toEqual({ kind: "ignore", reason: "delegated-thread" });

    for (const threadId of [
      "thread-server",
      "thread-mcp",
      "thread-provider",
      "thread-agent-mobile",
    ]) {
      expect(detectT3Presence({ env: { T3CODE_THREAD_ID: threadId }, homeDir })).toEqual({
        kind: "ignore",
        reason: "non-human-source",
      });
    }
  });

  test("returns unavailable on missing env, missing db, missing table, unknown thread, or missing fields", () => {
    const emptyHome = mkdtempSync(join(root, "empty-"));
    expect(detectT3Presence({ env: {}, homeDir: emptyHome })).toEqual({
      kind: "unavailable",
      reason: "no-thread-id",
    });
    expect(detectT3Presence({ env: { T3CODE_THREAD_ID: "t1" }, homeDir: emptyHome })).toEqual({
      kind: "unavailable",
      reason: "missing-db",
    });

    const badDbHome = mkdtempSync(join(root, "bad-db-"));
    const badPath = join(badDbHome, ".t3", "userdata", "statev2.sqlite");
    mkdirSync(join(badDbHome, ".t3", "userdata"), { recursive: true });
    writeFileSync(badPath, "not a sqlite database");
    expect(detectT3Presence({ env: { T3CODE_THREAD_ID: "t1" }, homeDir: badDbHome })).toEqual({
      kind: "unavailable",
      reason: "query-failed",
    });

    const noTableHome = mkdtempSync(join(root, "no-table-"));
    const noTablePath = join(noTableHome, ".t3", "userdata", "statev2.sqlite");
    mkdirSync(join(noTableHome, ".t3", "userdata"), { recursive: true });
    const db = new Database(noTablePath);
    db.exec("CREATE TABLE other (id TEXT)");
    db.close();
    expect(detectT3Presence({ env: { T3CODE_THREAD_ID: "t1" }, homeDir: noTableHome })).toEqual({
      kind: "unavailable",
      reason: "query-failed",
    });

    const schemaHome = mkdtempSync(join(root, "schema-"));
    createT3Store(schemaHome, [
      {
        messageId: "m1",
        threadId: "thread-unknown-fields",
        role: "user",
        createdAt: "2026-12-04T02:00:00.000Z",
        payload: { text: "hello" },
      },
    ]);
    expect(detectT3Presence({ env: { T3CODE_THREAD_ID: "missing" }, homeDir: schemaHome })).toEqual(
      {
        kind: "unavailable",
        reason: "no-message",
      },
    );
    expect(
      detectT3Presence({ env: { T3CODE_THREAD_ID: "thread-unknown-fields" }, homeDir: schemaHome }),
    ).toEqual({
      kind: "unavailable",
      reason: "unknown-schema",
    });
  });
});

describe("detectTurnPresence", () => {
  let savedHome: string | undefined;
  let tmpHome: string;

  beforeAll(() => {
    savedHome = process.env.HOME;
    tmpHome = mkdtempSync(join(tmpdir(), "harnery-turn-presence-home-"));
    process.env.HOME = tmpHome;
    createT3Store(tmpHome, [
      {
        messageId: "m-mobile",
        threadId: "thread-mobile",
        role: "user",
        createdAt: "2026-12-04T02:00:00.000Z",
        payload: { creationSource: "mobile", createdBy: "user" },
      },
      {
        messageId: "m-web",
        threadId: "thread-web",
        role: "user",
        createdAt: "2026-12-04T02:00:00.000Z",
        payload: { creationSource: "web", createdBy: "user" },
      },
      {
        messageId: "m-server",
        threadId: "thread-server",
        role: "user",
        createdAt: "2026-12-04T02:00:00.000Z",
        payload: { creationSource: "server", createdBy: "user" },
      },
    ]);
  });

  afterAll(() => {
    if (savedHome === undefined) delete process.env.HOME;
    else process.env.HOME = savedHome;
    removeDir(tmpHome);
  });

  beforeEach(() => {
    clearPresence();
  });

  test("sets mobile on turn 1 even when wrapped instructions add straight quotes", () => {
    writePresence("office", "cli");
    detectTurnPresence({
      env: { T3CODE_THREAD_ID: "thread-mobile" },
      homeDir: tmpHome,
      allowPromptFallback: true,
      prompt: '<t3_code_instructions>mode="default"</t3_code_instructions>\nDoes T3 know I’m here?',
    });
    expect(readPresence()).toMatchObject({ state: "mobile", source: "hook", pinned: false });
  });

  test("updates presence from T3 even when prompt fallback is disabled (e.g. Codex)", () => {
    writePresence("office", "cli");
    detectTurnPresence({
      env: { T3CODE_THREAD_ID: "thread-mobile" },
      homeDir: tmpHome,
      allowPromptFallback: false,
      prompt: "",
    });
    expect(readPresence()).toMatchObject({ state: "mobile", source: "hook", pinned: false });

    detectTurnPresence({
      env: { T3CODE_THREAD_ID: "thread-web" },
      homeDir: tmpHome,
      allowPromptFallback: false,
      prompt: "",
    });
    expect(readPresence()).toMatchObject({ state: "office", source: "hook", pinned: false });
  });

  test("does not fall back to prompt punctuation on automated or delegated T3 turns", () => {
    writePresence("mobile", "cli");
    detectTurnPresence({
      env: { T3CODE_THREAD_ID: "thread-server" },
      homeDir: tmpHome,
      allowPromptFallback: true,
      prompt: "Automated update with 'straight' quotes",
    });
    expect(readPresence()).toMatchObject({ state: "mobile", source: "cli" });

    detectTurnPresence({
      env: { T3CODE_THREAD_ID: `${T3_DELEGATED_THREAD_PREFIX}child-1` },
      homeDir: tmpHome,
      allowPromptFallback: true,
      prompt: "Delegated task with 'straight' quotes",
    });
    expect(readPresence()).toMatchObject({ state: "mobile", source: "cli" });
  });

  test("respects pinned presence when T3 reports the opposite state", () => {
    writePresence("office", "cli", true);
    detectTurnPresence({
      env: { T3CODE_THREAD_ID: "thread-mobile" },
      homeDir: tmpHome,
      allowPromptFallback: true,
      prompt: "I’m on mobile",
    });
    expect(readPresence()).toMatchObject({ state: "office", source: "cli", pinned: true });
  });

  test("falls back to prompt detection outside T3 only when allowPromptFallback is true", () => {
    writePresence("office", "cli");
    detectTurnPresence({
      env: {},
      homeDir: tmpHome,
      allowPromptFallback: false,
      prompt: "I’m on mobile",
    });
    expect(readPresence()).toMatchObject({ state: "office", source: "cli" });

    detectTurnPresence({
      env: {},
      homeDir: tmpHome,
      allowPromptFallback: true,
      prompt: "I’m on mobile",
    });
    expect(readPresence()).toMatchObject({ state: "mobile", source: "hook" });
  });

  test("agent-hook user-prompt-submit updates presence from T3 SQLite for Codex", () => {
    const projectRoot = mkdtempSync(join(tmpdir(), "harnery-t3-hook-proj-"));
    const hookHome = mkdtempSync(join(tmpdir(), "harnery-t3-hook-home-"));
    try {
      mkdirSync(join(projectRoot, ".harnery"), { recursive: true });
      writeFileSync(join(projectRoot, ".harnery", "config.jsonc"), '{ "binName": "acme" }\n');
      initializeEventLedgerV3({
        coordRoot: projectRoot,
        harneryBuild: "test-harnery",
        hostBuild: "test-host",
        configDigest: sha256V3("{}"),
        approvalRecordId: "test-approval",
      });
      createT3Store(hookHome, [
        {
          messageId: "m-codex-mobile",
          threadId: "thread-codex-mobile",
          role: "user",
          createdAt: "2026-12-04T02:00:00.000Z",
          payload: { creationSource: "mobile", createdBy: "user" },
        },
      ]);

      const env = { ...process.env };
      for (const key of [
        "HARNERY_AGENT_COORD_SESSION_ID",
        "CLAUDE_CODE_SESSION_ID",
        "CURSOR_SESSION_ID",
        "CURSOR_CONVERSATION_ID",
        "CODEX_SESSION_ID",
        "CODEX_THREAD_ID",
        "ANTIGRAVITY_CONVERSATION_ID",
        "HARNERY_AGENT_COORD_OWNER",
        "HARNERY_AGENT_COORD_BRIDGE",
        "HARNERY_COORD_ROOT_OVERRIDE",
        "T3CODE_THREAD_ID",
      ]) {
        delete env[key];
      }

      const result = spawnSync(
        process.execPath,
        [AGENT_HOOK_TS, "user-prompt-submit", "--adapter", "codex"],
        {
          input: JSON.stringify({
            session_id: "codex-t3-presence-test",
            cwd: projectRoot,
            hook_event_name: "UserPromptSubmit",
          }),
          cwd: projectRoot,
          encoding: "utf8",
          env: {
            ...env,
            HOME: hookHome,
            USERPROFILE: hookHome,
            HARNERY_PRESENCE: "0",
            T3CODE_THREAD_ID: "thread-codex-mobile",
          },
        },
      );
      expect(result.status).toBe(0);
      const record = JSON.parse(readFileSync(join(hookHome, ".claude", "presence"), "utf8"));
      expect(record).toMatchObject({ state: "mobile", source: "hook", pinned: false });
    } finally {
      removeDir(projectRoot);
      removeDir(hookHome);
    }
  });
});
