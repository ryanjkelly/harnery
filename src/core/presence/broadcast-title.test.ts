import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  broadcastTitleNote,
  readBroadcastTitle,
  validBroadcastTitle,
  writeBroadcastTitle,
} from "./broadcast-title.ts";

test("a caption outlives its task and says it was written for an earlier one", () => {
  const dir = mkdtempSync(join(tmpdir(), "broadcast-title-"));
  try {
    writeBroadcastTitle(dir, "a", "private", "Build the viewer");
    const title = "Build the viewer";
    expect(readBroadcastTitle(dir, "a", "private")).toEqual({ title, earlier: false });
    expect(readBroadcastTitle(dir, "a", "changed")).toEqual({ title, earlier: true });
    expect(readBroadcastTitle(dir, "a", undefined)).toEqual({ title, earlier: true });
    expect(readBroadcastTitle(dir, "b", "private")).toBeUndefined();
    writeBroadcastTitle(dir, "a", "changed", "Test the viewer");
    expect(readBroadcastTitle(dir, "a", "changed")).toEqual({
      title: "Test the viewer",
      earlier: false,
    });
    writeBroadcastTitle(dir, "a", "changed", "");
    expect(readBroadcastTitle(dir, "a", "changed")).toBeUndefined();
    for (const value of ["  ", "a\nb", "a\u202eb", "a".repeat(97)])
      expect(validBroadcastTitle(value)).toBe(false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("asks for a caption when there is none, and once when the task moves on", () => {
  const dir = mkdtempSync(join(tmpdir(), "broadcast-title-"));
  const note = (task: string | undefined, changed: boolean) =>
    broadcastTitleNote(dir, "a", task, "harn", changed);
  try {
    expect(note("private", true)).toBeUndefined();
    mkdirSync(join(dir, ".harnery", "private"), { recursive: true });
    writeFileSync(join(dir, ".harnery", "private", "codec-broadcast.json"), "{}");
    expect(note("private", false)).toContain("harn agents set-task");
    expect(note(undefined, true)).toBeUndefined();
    writeBroadcastTitle(dir, "a", "private", "Build the viewer");
    expect(note("private", true)).toBeUndefined();
    expect(note("changed", true)).toContain("Build the viewer");
    expect(note("changed", false)).toBeUndefined();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
