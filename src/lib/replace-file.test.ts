import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeDir } from "../../tests/helpers/remove-dir.ts";
import {
  assertPlainRenameRefused,
  holdWindowsFile,
} from "../../tests/helpers/windows-file-lock.ts";
import {
  type ReplaceFileSeam,
  removeTempDir,
  removeTempFile,
  replaceFile,
  withTempDir,
  withTempFile,
} from "./replace-file.ts";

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

/** Fails the first `failures` renames with `code`. */
function seamFailing(code: string, platform: NodeJS.Platform, failures: number) {
  return seamWith((call) => (call <= failures ? code : undefined), platform);
}

/** Fails each rename `codeFor` names a code for. Sleeping only moves a fake clock. */
function seamWith(codeFor: (call: number) => string | undefined, platform: NodeJS.Platform) {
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
      const code = codeFor(seam.calls);
      if (code) throw Object.assign(new Error(code), { code });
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

  test("retries a mix of transient refusals until the rename succeeds", () => {
    const codes = ["EPERM", "EBUSY", "EACCES", "EPERM"];
    const seam = seamWith((call) => codes[call - 1], "win32");
    replaceFile(temp, target, seam);
    expect(seam.calls).toBe(5);
    expect(readFileSync(target, "utf8")).toBe("new");
    expect(existsSync(temp)).toBe(false);
  });

  test("stops retrying when a transient refusal turns permanent", () => {
    const codes = ["EPERM", "EBUSY", "ENOSPC"];
    const seam = seamWith((call) => codes[call - 1], "win32");
    expect(() => replaceFile(temp, target, seam)).toThrow("ENOSPC");
    expect(seam.calls).toBe(3);
    expect(readFileSync(target, "utf8")).toBe("old");
    expect(existsSync(temp)).toBe(false);
  });

  test("throws the rename error even when the temp file cannot be removed", () => {
    // Removing a directory without `recursive` fails on every platform.
    rmSync(temp);
    mkdirSync(temp);
    expect(() => rmSync(temp, { force: true })).toThrow();
    const seam = seamFailing("ENOSPC", "win32", 1);
    expect(() => replaceFile(temp, target, seam)).toThrow("ENOSPC");
    expect(existsSync(temp)).toBe(true);
    expect(() => removeTempFile(temp)).not.toThrow();
    expect(readFileSync(target, "utf8")).toBe("old");
  });

  // The cases above imitate the refusal; this one gets it from Windows.
  test.skipIf(process.platform !== "win32")(
    "outlasts a real Windows lock, and keeps the old file when the lock stays",
    async () => {
      const holder = await holdWindowsFile(target);
      try {
        assertPlainRenameRefused(target);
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

describe("withTempFile", () => {
  /** Removing a directory without `recursive` fails on every platform. */
  function makeUnremovable(): void {
    rmSync(temp);
    mkdirSync(temp);
  }

  test("returns the save's result and removes the temp file", () => {
    expect(withTempFile(temp, () => "saved")).toBe("saved");
    expect(existsSync(temp)).toBe(false);
    expect(withTempFile(temp, () => "already moved")).toBe("already moved");
  });

  test("removes the temp file of a failed save and throws its error", () => {
    const failure = new Error("save failed");
    expect(() =>
      withTempFile(temp, () => {
        throw failure;
      }),
    ).toThrow(failure);
    expect(existsSync(temp)).toBe(false);
  });

  test("keeps the save error when the temp file cannot be removed", () => {
    makeUnremovable();
    expect(() =>
      withTempFile(temp, () => {
        throw new Error("save failed");
      }),
    ).toThrow("save failed");
    expect(existsSync(temp)).toBe(true);
  });

  test("reports a temp file left behind by a successful save", () => {
    makeUnremovable();
    expect(() => withTempFile(temp, () => "saved")).toThrow();
    expect(existsSync(temp)).toBe(true);
  });

  test("withTempDir and removeTempDir remove a staging directory with its files", () => {
    for (const remove of [() => withTempDir(temp, () => undefined), () => removeTempDir(temp)]) {
      rmSync(temp, { recursive: true, force: true });
      mkdirSync(temp);
      writeFileSync(join(temp, "part"), "content");
      remove();
      expect(existsSync(temp)).toBe(false);
    }
  });
});
