import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeDir } from "../../../../tests/helpers/remove-dir.ts";
import { holdWindowsFile } from "../../../../tests/helpers/windows-file-lock.ts";
import { editJournal } from "./journal.ts";

let root: string;
let journal: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "harn-edit-journal-"));
  const dir = join(root, ".harnery", "journal");
  mkdirSync(dir, { recursive: true });
  journal = join(dir, "owner.md");
  writeFileSync(journal, "before\n");
});

afterEach(() => removeDir(root));

function expectEdited(result: ReturnType<typeof editJournal>): void {
  expect(result.ok).toBe(true);
  const text = readFileSync(journal, "utf8");
  expect(text).toStartWith("before\n## [");
  expect(text).toContain("fixed a typo\n");
  expect(text).toEndWith("after\n");
  expect(readFileSync(result.archivePath!, "utf8")).toBe("before\n");
  expect(readdirSync(join(root, ".harnery", "journal")).filter((n) => n.includes(".tmp."))).toEqual(
    [],
  );
}

describe("editJournal", () => {
  test("archives the old text and writes the new text in place", () => {
    expectEdited(editJournal(root, "owner", "after", "fixed a typo"));
  });

  test.skipIf(process.platform !== "win32")(
    "waits for another Windows process to let go of the journal",
    async () => {
      const holder = await holdWindowsFile(journal);
      try {
        holder.releaseSoon();
        expectEdited(editJournal(root, "owner", "after", "fixed a typo"));
      } finally {
        await holder.stop();
      }
    },
    { timeout: 30_000 },
  );
});
