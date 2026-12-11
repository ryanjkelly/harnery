import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { renamedT3ThreadTitle } from "./t3-store.ts";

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
