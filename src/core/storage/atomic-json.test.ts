import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeDir } from "../../../tests/helpers/remove-dir.ts";
import {
  assertPlainRenameRefused,
  holdWindowsFile,
} from "../../../tests/helpers/windows-file-lock.ts";
import { writePrivateJsonAtomic } from "./atomic-json.ts";

let dir: string;
let path: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "harn-atomic-json-"));
  path = join(dir, "state.json");
});

afterEach(() => removeDir(dir));

test("replaces the file and leaves no temporary file", () => {
  writePrivateJsonAtomic(path, { a: 1 });
  writePrivateJsonAtomic(path, { a: 2 });
  expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({ a: 2 });
  expect(readdirSync(dir)).toEqual(["state.json"]);
});

test("removes the temporary file when the replacement fails for good", () => {
  // A rename cannot put a file where a non-empty directory is.
  mkdirSync(path);
  writeFileSync(join(path, "keep"), "");
  expect(() => writePrivateJsonAtomic(path, { a: 1 })).toThrow();
  expect(readdirSync(dir)).toEqual(["state.json"]);
  expect(readdirSync(path)).toEqual(["keep"]);
});

test.skipIf(process.platform !== "win32")(
  "waits for another Windows process to let go of the file",
  async () => {
    writePrivateJsonAtomic(path, { a: 1 });
    const holder = await holdWindowsFile(path);
    try {
      assertPlainRenameRefused(path);
      holder.releaseSoon();
      writePrivateJsonAtomic(path, { a: 2 });
      expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({ a: 2 });
    } finally {
      await holder.stop();
    }
  },
  { timeout: 30_000 },
);
