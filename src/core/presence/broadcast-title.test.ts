import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  missingBroadcastTitleNote,
  readBroadcastTitle,
  validBroadcastTitle,
  writeBroadcastTitle,
} from "./broadcast-title.ts";

test("a viewer caption belongs only to its declared assignment", () => {
  const dir = mkdtempSync(join(tmpdir(), "broadcast-title-"));
  try {
    writeBroadcastTitle(dir, "a", "private", "Build the viewer");
    expect(readBroadcastTitle(dir, "a", "private")).toBe("Build the viewer");
    expect(readBroadcastTitle(dir, "b", "private")).toBeUndefined();
    expect(readBroadcastTitle(dir, "a", "changed")).toBeUndefined();
    writeBroadcastTitle(dir, "a", "private", "");
    expect(readBroadcastTitle(dir, "a", "private")).toBeUndefined();
    for (const value of ["  ", "a\nb", "a\u202eb", "a".repeat(97)])
      expect(validBroadcastTitle(value)).toBe(false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("asks for a caption only when a published task has none", () => {
  const dir = mkdtempSync(join(tmpdir(), "broadcast-title-"));
  try {
    expect(missingBroadcastTitleNote(dir, "a", "private", "harn")).toBeUndefined();
    mkdirSync(join(dir, ".harnery", "private"), { recursive: true });
    writeFileSync(join(dir, ".harnery", "private", "codec-broadcast.json"), "{}");
    const note = missingBroadcastTitleNote(dir, "a", "private", "harn");
    expect(note).toContain("harn agents set-task");
    expect(note).toContain("--broadcast-title");
    expect(missingBroadcastTitleNote(dir, "a", undefined, "harn")).toBeUndefined();
    writeBroadcastTitle(dir, "a", "private", "Build the viewer");
    expect(missingBroadcastTitleNote(dir, "a", "private", "harn")).toBeUndefined();
    expect(missingBroadcastTitleNote(dir, "a", "changed", "harn")).toBeTruthy();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
