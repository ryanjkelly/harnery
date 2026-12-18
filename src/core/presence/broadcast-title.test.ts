import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readBroadcastTitle, validBroadcastTitle, writeBroadcastTitle } from "./broadcast-title.ts";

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
