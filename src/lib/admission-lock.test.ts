import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeDir } from "../../tests/helpers/remove-dir.ts";
import { tryAdmissionLock } from "./admission-lock.ts";
import { startToken } from "./process-identity.ts";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) removeDir(root);
});

function lockDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "harnery-lock-"));
  roots.push(dir);
  return dir;
}

test("one owner at a time, and the next one after it", () => {
  const dir = lockDir();
  const release = tryAdmissionLock(dir);
  expect(release).toBeDefined();
  expect(tryAdmissionLock(dir)).toBeUndefined();
  release?.();
  expect(tryAdmissionLock(dir)).toBeDefined();
});

test("an owner that died blocks nobody; a live one is never overruled by its age", async () => {
  const dir = lockDir();
  const child = Bun.spawn([process.execPath, "-e", ""]);
  await child.exited;
  writeFileSync(join(dir, "00000007"), JSON.stringify({ pid: child.pid, start: "x", at: 1 }));
  tryAdmissionLock(dir)?.();
  expect(readdirSync(dir).sort()).toEqual(["00000007", "00000008.free"]);
  const start = startToken(process.pid);
  if (!start) return;
  writeFileSync(join(dir, "00000009"), JSON.stringify({ pid: process.pid, start, at: 1 }));
  expect(tryAdmissionLock(dir)).toBeUndefined();
});

test("a file cut short by a crash blocks for a minute, not for ever", () => {
  const dir = lockDir();
  const path = join(dir, "00000003");
  writeFileSync(path, "");
  expect(tryAdmissionLock(dir)).toBeUndefined();
  const old = new Date(Date.now() - 120_000);
  utimesSync(path, old, old);
  expect(tryAdmissionLock(dir)).toBeDefined();
});

test("an owner record without a usable time is judged by the age of its file", () => {
  // A live process without a start time to compare, and records that name nobody.
  const live = { pid: process.pid };
  for (const body of [{}, { at: null }, live, { ...live, at: "x" }, { ...live, at: 9e15 }]) {
    const dir = lockDir();
    const path = join(dir, "00000003");
    writeFileSync(path, JSON.stringify(body));
    expect(tryAdmissionLock(dir)).toBeUndefined();
    const old = new Date(Date.now() - 120_000);
    utimesSync(path, old, old);
    expect(tryAdmissionLock(dir)).toBeDefined();
  }
});

test("a failed look right after taking the lock gives it back", () => {
  const dir = lockDir();
  let looks = 0;
  const failing = () => {
    looks += 1;
    if (looks === 2) throw Object.assign(new Error("EIO"), { code: "EIO" });
    return { last: 0, free: true };
  };
  expect(() => tryAdmissionLock(dir, failing)).toThrow("EIO");
  expect(readdirSync(dir)).toEqual(["00000001.free"]);
  expect(tryAdmissionLock(dir)).toBeDefined();
});

test("old turns are cleared away", () => {
  const dir = lockDir();
  for (let i = 0; i < 60; i++) tryAdmissionLock(dir)?.();
  expect(readdirSync(dir).length).toBeLessThanOrEqual(17);
  expect(readdirSync(dir)).toContain("00000060.free");
});
