import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { renamedT3ThreadTitle, t3ThreadIdForOpenCodeSession } from "./t3-store.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function store(rows: Array<[string, string, string]>): string {
  const dir = mkdtempSync(join(tmpdir(), "t3-store-"));
  dirs.push(dir);
  const dbPath = join(dir, "statev2.sqlite");
  const db = new Database(dbPath);
  db.exec(
    "CREATE TABLE orchestration_v2_projection_threads (thread_id TEXT PRIMARY KEY, title TEXT, payload_json TEXT)",
  );
  for (const row of rows) {
    db.query("INSERT INTO orchestration_v2_projection_threads VALUES (?, ?, ?)").run(...row);
  }
  db.close();
  return dbPath;
}

describe("renamedT3ThreadTitle", () => {
  test("returns the title of a thread T3 marks renamed", () => {
    const dbPath = store([
      ["t1", "Agent Damon - Prep", JSON.stringify({ titleRenamed: true })],
      ["t2", "New thread placeholder", JSON.stringify({ titleRenamed: false })],
      ["t3", "No flag", JSON.stringify({})],
    ]);
    expect(renamedT3ThreadTitle("t1", { dbPath })).toBe("Agent Damon - Prep");
    expect(renamedT3ThreadTitle("t2", { dbPath })).toBeUndefined();
    expect(renamedT3ThreadTitle("t3", { dbPath })).toBeUndefined();
    expect(renamedT3ThreadTitle("missing", { dbPath })).toBeUndefined();
    expect(renamedT3ThreadTitle(undefined, { dbPath })).toBeUndefined();
  });

  test("a missing store or an unknown schema reads as undefined", () => {
    expect(renamedT3ThreadTitle("t1", { dbPath: join(tmpdir(), "no-such-store.sqlite") })).toBe(
      undefined,
    );
    const dir = mkdtempSync(join(tmpdir(), "t3-store-"));
    dirs.push(dir);
    const dbPath = join(dir, "statev2.sqlite");
    new Database(dbPath).close();
    expect(renamedT3ThreadTitle("t1", { dbPath })).toBeUndefined();
  });
});

describe("t3ThreadIdForOpenCodeSession", () => {
  function providerStore(rows: Array<{ driver: string; nativeId: string; threadId: string }>) {
    const dbPath = store([]);
    const db = new Database(dbPath);
    db.exec(
      "CREATE TABLE orchestration_v2_projection_provider_threads (provider_thread_id TEXT PRIMARY KEY, thread_id TEXT, driver TEXT, updated_at TEXT, payload_json TEXT)",
    );
    rows.forEach(({ driver, nativeId, threadId }, index) => {
      db.query(
        "INSERT INTO orchestration_v2_projection_provider_threads VALUES (?, ?, ?, ?, ?)",
      ).run(
        `p${index}`,
        threadId,
        driver,
        `2026-01-0${index + 1}T00:00:00.000Z`,
        JSON.stringify({ nativeThreadRef: { driver, nativeId } }),
      );
    });
    db.close();
    return dbPath;
  }

  test("returns the thread that hosts an OpenCode session", () => {
    const dbPath = providerStore([
      { driver: "opencode", nativeId: "ses_1", threadId: "thread-1" },
      { driver: "opencode", nativeId: "ses_2", threadId: "thread:delegated-task:2" },
      { driver: "codex", nativeId: "ses_3", threadId: "thread-3" },
    ]);
    expect(t3ThreadIdForOpenCodeSession("ses_1", { dbPath })).toBe("thread-1");
    expect(t3ThreadIdForOpenCodeSession("ses_2", { dbPath })).toBe("thread:delegated-task:2");
    expect(t3ThreadIdForOpenCodeSession("ses_3", { dbPath })).toBeUndefined();
    expect(t3ThreadIdForOpenCodeSession("missing", { dbPath })).toBeUndefined();
  });

  test("a missing store or an unknown schema reads as undefined", () => {
    const dbPath = join(tmpdir(), "no-such-store.sqlite");
    expect(t3ThreadIdForOpenCodeSession("ses_1", { dbPath })).toBeUndefined();
    expect(t3ThreadIdForOpenCodeSession("ses_1", { dbPath: store([]) })).toBeUndefined();
  });
});
