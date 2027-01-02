import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeDir } from "../../../../tests/helpers/remove-dir.ts";
import {
  backgroundWorkRunning,
  hasOpenWork,
  listWaitingParents,
  OPEN_WORK_MAX_QUIET_MS,
  readOpenWork,
} from "./open-work.ts";
import { clearOpenWork, linkOpenWorkParents, recordOpenWork } from "./open-work-writer.ts";

const roots: string[] = [];
const root = () => {
  const dir = mkdtempSync(join(tmpdir(), "harn-open-work-"));
  roots.push(dir);
  return dir;
};
afterEach(() => {
  for (const dir of roots.splice(0)) removeDir(dir);
});

describe("open work", () => {
  test("vouches for a quiet session until it is cleared", () => {
    const dir = root();
    const hourAgo = Date.now() - 3_600_000;
    expect(hasOpenWork(dir, "a", hourAgo)).toBeFalse();
    recordOpenWork(dir, "a", "turn", process.pid, new Date(hourAgo));
    expect(hasOpenWork(dir, "a", hourAgo)).toBeTrue();
    recordOpenWork(dir, "a", "background", process.pid);
    expect(readOpenWork(dir, "a")?.kind).toBe("background");
    clearOpenWork(dir, "a");
    expect(hasOpenWork(dir, "a", hourAgo)).toBeFalse();
  });

  test("expires after the longest allowed silence, measured from the last activity", () => {
    const dir = root();
    const start = Date.now() - OPEN_WORK_MAX_QUIET_MS - 60_000;
    recordOpenWork(dir, "a", "turn", process.pid, new Date(start));
    expect(hasOpenWork(dir, "a", start)).toBeFalse();
    expect(hasOpenWork(dir, "a", Date.now() - 60_000)).toBeTrue();
  });

  test("does not vouch for a dead process or accept an unsafe id", () => {
    const dir = root();
    recordOpenWork(dir, "a", "turn", 2 ** 30);
    expect(hasOpenWork(dir, "a", Date.now())).toBeFalse();
    recordOpenWork(dir, "../a", "turn", process.pid);
    expect(hasOpenWork(dir, "../a", Date.now())).toBeFalse();
  });

  test("a working helper vouches for the session waiting on it", () => {
    const dir = root();
    const hourAgo = Date.now() - 3_600_000;
    recordOpenWork(dir, "helper", "turn", process.pid);
    expect(hasOpenWork(dir, "parent", hourAgo)).toBeFalse();
    linkOpenWorkParents(dir, (id) => (id === "helper" ? "parent" : undefined));
    expect(hasOpenWork(dir, "parent", hourAgo)).toBeTrue();
    // The link survives a change of kind, and the lookup runs only for a new record.
    recordOpenWork(dir, "helper", "background", process.pid, new Date(), () => "other");
    expect(hasOpenWork(dir, "parent", hourAgo)).toBeTrue();
    clearOpenWork(dir, "helper");
    expect(hasOpenWork(dir, "parent", hourAgo)).toBeFalse();
    recordOpenWork(dir, "helper", "turn", process.pid, new Date(), () => "parent");
    expect(hasOpenWork(dir, "parent", hourAgo)).toBeTrue();
  });

  test("lists parents that only a working helper vouches for", () => {
    const dir = root();
    recordOpenWork(dir, "helper", "turn", process.pid, new Date(), () => "parent");
    recordOpenWork(dir, "dead", "turn", 2 ** 30, new Date(), () => "gone");
    expect(listWaitingParents(dir).map((row) => row.instance_id)).toEqual(["parent"]);
    recordOpenWork(dir, "parent", "turn", process.pid);
    expect(listWaitingParents(dir)).toEqual([]);
    clearOpenWork(dir, "parent");
    clearOpenWork(dir, "helper");
    expect(listWaitingParents(dir)).toEqual([]);
  });

  test("reads background work from each adapter's end-of-turn payload", () => {
    const task = (status: string) => ({ background_tasks: [{ id: "b1", type: "shell", status }] });
    expect(backgroundWorkRunning("claude-code", task("running"))).toBeTrue();
    expect(backgroundWorkRunning("claude-code", task("completed"))).toBeFalse();
    expect(backgroundWorkRunning("claude-code", { background_tasks: [] })).toBeFalse();
    expect(backgroundWorkRunning("antigravity", { fullyIdle: false })).toBeTrue();
    expect(backgroundWorkRunning("antigravity", { fullyIdle: true })).toBeFalse();
    expect(backgroundWorkRunning("codex", {})).toBeFalse();
  });
});
