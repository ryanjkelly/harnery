import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeDir } from "../../tests/helpers/remove-dir.ts";
import { holdWindowsFile } from "../../tests/helpers/windows-file-lock.ts";
import { type ReplaceFileSeam, replaceFile } from "./replace-file.ts";

let dir: string;
let temp: string;
let target: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "harn-replace-file-"));
  temp = join(dir, "state.tmp");
  target = join(dir, "state");
  writeFileSync(temp, "new");
  writeFileSync(target, "old");
});

afterEach(() => {
  removeDir(dir);
});

/** Fails the first `failures` renames with `code`. Sleeping only moves a fake clock. */
function seamFailing(code: string, platform: NodeJS.Platform, failures: number) {
  const seam = {
    calls: 0,
    clock: 0,
    platform,
    now: () => seam.clock,
    sleep: (ms: number) => {
      seam.clock += ms;
    },
    rename: (from: string, to: string) => {
      seam.calls += 1;
      if (seam.calls <= failures) throw Object.assign(new Error(code), { code });
      renameSync(from, to);
    },
  };
  return seam satisfies ReplaceFileSeam;
}

describe("replaceFile", () => {
  test("replaces the destination with the real rename", () => {
    replaceFile(temp, target);
    expect(readFileSync(target, "utf8")).toBe("new");
    expect(existsSync(temp)).toBe(false);
  });

  for (const code of ["EPERM", "EACCES", "EBUSY"]) {
    test(`retries ${code} on Windows until the rename succeeds`, () => {
      const seam = seamFailing(code, "win32", 3);
      replaceFile(temp, target, seam);
      expect(seam.calls).toBe(4);
      expect(readFileSync(target, "utf8")).toBe("new");
      expect(existsSync(temp)).toBe(false);
    });
  }

  for (const [code, platform] of [
    ["EPERM", "linux"],
    ["EPERM", "darwin"],
    ["ENOSPC", "win32"],
  ] as const) {
    test(`throws ${code} at once on ${platform}`, () => {
      const seam = seamFailing(code, platform, Number.POSITIVE_INFINITY);
      expect(() => replaceFile(temp, target, seam)).toThrow(code);
      expect(seam.calls).toBe(1);
      expect(seam.clock).toBe(0);
      expect(readFileSync(target, "utf8")).toBe("old");
      expect(existsSync(temp)).toBe(false);
    });
  }

  test("gives up on Windows at the deadline and removes the temp file", () => {
    const seam = seamFailing("EPERM", "win32", Number.POSITIVE_INFINITY);
    expect(() => replaceFile(temp, target, seam)).toThrow("EPERM");
    expect(seam.calls).toBeGreaterThan(1);
    expect(seam.clock).toBe(2_000);
    expect(readFileSync(target, "utf8")).toBe("old");
    expect(existsSync(temp)).toBe(false);
  });

  // The cases above imitate the refusal; this one gets it from Windows.
  test.skipIf(process.platform !== "win32")(
    "outlasts a real Windows lock, and keeps the old file when the lock stays",
    async () => {
      const holder = await holdWindowsFile(target);
      try {
        expect(() => renameSync(temp, target)).toThrow(/EPERM|EACCES|EBUSY/);
        expect(() => replaceFile(temp, target)).toThrow(/EPERM|EACCES|EBUSY/);
        expect(readFileSync(target, "utf8")).toBe("old");
        expect(existsSync(temp)).toBe(false);

        writeFileSync(temp, "new");
        holder.releaseSoon();
        replaceFile(temp, target);
        expect(readFileSync(target, "utf8")).toBe("new");
        expect(existsSync(temp)).toBe(false);
      } finally {
        await holder.stop();
      }
    },
    { timeout: 30_000 },
  );
});
