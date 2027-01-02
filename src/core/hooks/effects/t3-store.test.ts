import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  lookupT3ThreadForOpenCodeSession,
  lookupT3ThreadTitle,
  OPENCODE_THREAD_SQL,
  renamedT3ThreadTitle,
  t3DelegatingSession,
  t3ThreadIdForOpenCodeSession,
} from "./t3-store.ts";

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

/** A file that exists but is not a database, so every query on it fails. */
function brokenStore(): string {
  const dir = mkdtempSync(join(tmpdir(), "t3-store-"));
  dirs.push(dir);
  const dbPath = join(dir, "statev2.sqlite");
  writeFileSync(dbPath, "not a database, long enough to fail the SQLite header check\n".repeat(40));
  return dbPath;
}

describe("lookupT3ThreadTitle", () => {
  test("tells a placeholder, a chosen title and an unmarked thread apart", () => {
    const dbPath = store([
      ["t1", "Agent Damon - Prep", JSON.stringify({ titleRenamed: true })],
      ["t2", "New thread placeholder", JSON.stringify({ titleRenamed: false })],
      ["t3", "No flag", JSON.stringify({})],
      ["t4", "Malformed", "{"],
      ["t5", "  ", JSON.stringify({ titleRenamed: true })],
    ]);
    expect(lookupT3ThreadTitle("t1", { dbPath })).toEqual({
      state: "renamed",
      title: "Agent Damon - Prep",
    });
    expect(lookupT3ThreadTitle("t2", { dbPath }).state).toBe("placeholder");
    for (const id of ["t3", "t4", "t5"]) {
      expect(lookupT3ThreadTitle(id, { dbPath }).state).toBe("unknown");
    }
    expect(lookupT3ThreadTitle("missing", { dbPath }).state).toBe("not-found");
  });

  test("reports an unreadable store instead of a missing thread", () => {
    expect(lookupT3ThreadTitle("t1", { dbPath: brokenStore() })).toMatchObject({
      state: "unavailable",
      reason: "query-failed",
    });
  });
});

interface ProviderRow {
  driver: string;
  nativeId: string;
  threadId: string | null;
  instance?: string;
  payload?: string;
}

function providerStore(rows: ProviderRow[]) {
  const dbPath = store([]);
  const db = new Database(dbPath);
  db.exec(
    "CREATE TABLE orchestration_v2_projection_provider_threads (provider_thread_id TEXT PRIMARY KEY, thread_id TEXT, driver TEXT, provider_instance_id TEXT, updated_at TEXT, payload_json TEXT)",
  );
  // T3's own index, as its store declares it.
  db.exec(`CREATE INDEX native_id_idx ON orchestration_v2_projection_provider_threads(
    driver,
    provider_instance_id,
    CASE
      WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.nativeThreadRef.nativeId')
    END,
    thread_id
  )
  WHERE (
    CASE
      WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.nativeThreadRef.nativeId')
    END
  ) IS NOT NULL`);
  rows.forEach(({ driver, nativeId, threadId, instance, payload }, index) => {
    db.query(
      "INSERT INTO orchestration_v2_projection_provider_threads VALUES (?, ?, ?, ?, ?, ?)",
    ).run(
      `p${index}`,
      threadId,
      driver,
      instance ?? driver,
      `2026-01-0${index + 1}T00:00:00.000Z`,
      payload ?? JSON.stringify({ nativeThreadRef: { driver, nativeId } }),
    );
  });
  db.close();
  return dbPath;
}

describe("OpenCode thread lookup", () => {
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
    expect(lookupT3ThreadForOpenCodeSession("missing", { dbPath }).state).toBe("not-found");
    expect(lookupT3ThreadForOpenCodeSession(undefined, { dbPath }).state).toBe("not-found");
  });

  test("a session linked to two threads is ambiguous, not the newer one", () => {
    const dbPath = providerStore([
      { driver: "opencode", nativeId: "ses_1", threadId: "thread-1" },
      { driver: "opencode", nativeId: "ses_1", threadId: "thread-2", instance: "opencode_work" },
    ]);
    expect(lookupT3ThreadForOpenCodeSession("ses_1", { dbPath })).toEqual({ state: "ambiguous" });
    expect(t3ThreadIdForOpenCodeSession("ses_1", { dbPath })).toBeUndefined();
  });

  test("other drivers and repeated rows for one thread do not make it ambiguous", () => {
    const dbPath = providerStore([
      { driver: "codex", nativeId: "ses_1", threadId: "thread-9" },
      { driver: "claudeAgent", nativeId: "ses_1", threadId: "thread-8" },
      { driver: "opencode", nativeId: "ses_1", threadId: "thread-1" },
      { driver: "opencode", nativeId: "ses_1", threadId: "thread-1", instance: "opencode_work" },
      { driver: "opencode", nativeId: "ses_1", threadId: null },
    ]);
    expect(lookupT3ThreadForOpenCodeSession("ses_1", { dbPath })).toEqual({
      state: "found",
      threadId: "thread-1",
    });
  });

  test("one malformed payload does not hide the other rows", () => {
    const dbPath = providerStore([
      { driver: "opencode", nativeId: "", threadId: "thread-0", payload: "{broken" },
      { driver: "opencode", nativeId: "ses_1", threadId: "thread-1" },
    ]);
    expect(t3ThreadIdForOpenCodeSession("ses_1", { dbPath })).toBe("thread-1");
  });

  test("tells a missing store, a missing table and a failed query apart from no row", () => {
    const missing = join(tmpdir(), "no-such-store.sqlite");
    expect(lookupT3ThreadForOpenCodeSession("ses_1", { dbPath: missing })).toEqual({
      state: "unavailable",
      reason: "missing-store",
    });
    const noTable = lookupT3ThreadForOpenCodeSession("ses_1", { dbPath: store([]) });
    expect(noTable).toMatchObject({ state: "unavailable", reason: "query-failed" });
    expect("detail" in noTable && noTable.detail).toContain("no such table");
    const broken = brokenStore();
    expect(lookupT3ThreadForOpenCodeSession("ses_1", { dbPath: broken })).toMatchObject({
      state: "unavailable",
      reason: "query-failed",
    });
    for (const dbPath of [missing, broken]) {
      expect(t3ThreadIdForOpenCodeSession("ses_1", { dbPath })).toBeUndefined();
    }
  });

  test("the query is answered from T3's index", () => {
    const db = new Database(providerStore([]), { readonly: true });
    const plan = db.query(`EXPLAIN QUERY PLAN ${OPENCODE_THREAD_SQL}`).all("ses_1") as Array<{
      detail: string;
    }>;
    db.close();
    expect(plan.map((step) => step.detail).join("\n")).toContain(
      "USING COVERING INDEX native_id_idx",
    );
  });
});

describe("t3DelegatingSession", () => {
  function helpers(rows: Array<{ parent: string; child: string; status?: string }>): string {
    const dir = mkdtempSync(join(tmpdir(), "t3-store-"));
    dirs.push(dir);
    const dbPath = join(dir, "statev2.sqlite");
    const db = new Database(dbPath);
    db.exec(`
      CREATE TABLE orchestration_v2_projection_threads (thread_id TEXT PRIMARY KEY, active_provider_thread_id TEXT, archived_at TEXT, deleted_at TEXT);
      CREATE TABLE orchestration_v2_projection_provider_threads (provider_thread_id TEXT PRIMARY KEY, payload_json TEXT);
      CREATE TABLE orchestration_v2_projection_subagents (thread_id TEXT, child_thread_id TEXT, origin TEXT, status TEXT);
    `);
    for (const { parent, child, status } of rows) {
      for (const id of [parent, child]) {
        db.query(
          "INSERT OR IGNORE INTO orchestration_v2_projection_threads VALUES (?, ?, NULL, NULL)",
        ).run(`t-${id}`, `p-${id}`);
        db.query(
          "INSERT OR IGNORE INTO orchestration_v2_projection_provider_threads VALUES (?, ?)",
        ).run(`p-${id}`, JSON.stringify({ nativeThreadRef: { nativeId: id } }));
      }
      db.query(
        "INSERT INTO orchestration_v2_projection_subagents VALUES (?, ?, 'app_owned', ?)",
      ).run(`t-${parent}`, `t-${child}`, status ?? "running");
    }
    db.close();
    return dbPath;
  }

  test("names the session waiting on a running helper", () => {
    const dbPath = helpers([
      { parent: "lead", child: "helper" },
      { parent: "lead", child: "finished", status: "completed" },
      { parent: "one", child: "shared" },
      { parent: "two", child: "shared" },
    ]);
    expect(t3DelegatingSession("helper", { dbPath })).toBe("lead");
    expect(t3DelegatingSession("finished", { dbPath })).toBeUndefined();
    expect(t3DelegatingSession("shared", { dbPath })).toBeUndefined();
    expect(t3DelegatingSession("lead", { dbPath })).toBeUndefined();
    expect(t3DelegatingSession("helper", { dbPath: brokenStore() })).toBeUndefined();
  });
});
