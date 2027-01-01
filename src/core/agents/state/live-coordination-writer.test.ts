import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { initializeV3Fixture, seedV3Session } from "../../../../tests/helpers/event-v3-runtime.ts";
import { removeDir } from "../../../../tests/helpers/remove-dir.ts";
import { holdWindowsFile } from "../../../../tests/helpers/windows-file-lock.ts";
import { repairLiveCoordinationHeartbeat } from "./live-coordination-writer.ts";

const OWNER = "cache-owner";
let root: string;
let active: string;
let cache: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "harn-live-writer-"));
  active = join(root, ".harnery", "active");
  cache = join(active, `${OWNER}.json`);
  initializeV3Fixture(root);
  seedV3Session(root, OWNER);
});

afterEach(() => removeDir(root));

const repair = () => repairLiveCoordinationHeartbeat(root, OWNER, OWNER, "codex");
const leftovers = () => readdirSync(active).filter((name) => name.includes(".tmp."));

describe("live coordination cache", () => {
  test("replaces a stale cache and leaves no temporary file", () => {
    writeFileSync(cache, "{}");
    expect(repair()?.instance_id).toBe(OWNER);
    expect(JSON.parse(readFileSync(cache, "utf8")).instance_id).toBe(OWNER);
    expect(leftovers()).toEqual([]);
  });

  test("removes its temporary file when the cache cannot be replaced", () => {
    removeDir(cache);
    mkdirSync(join(cache, "occupied"), { recursive: true });
    expect(repair).toThrow();
    expect(leftovers()).toEqual([]);
  });

  test.skipIf(process.platform !== "win32")(
    "waits for another Windows process to let go of the cache",
    async () => {
      writeFileSync(cache, "{}");
      const holder = await holdWindowsFile(cache);
      try {
        holder.releaseSoon();
        expect(repair()?.instance_id).toBe(OWNER);
        expect(JSON.parse(readFileSync(cache, "utf8")).instance_id).toBe(OWNER);
        expect(leftovers()).toEqual([]);
      } finally {
        await holder.stop();
      }
    },
    { timeout: 30_000 },
  );
});
