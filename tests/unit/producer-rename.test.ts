import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

// On Windows a plain rename over a file another process has open fails, and a
// producer that loses its state write loses the signal. State files go through
// replaceFile, which waits for the other process. Only these may rename:
const ALLOWED: Record<string, { calls: number; reason: string }> = {
  "intake.ts": { calls: 2, reason: "moves a file to a name nothing else holds" },
  "diagnostic-summaries.ts": {
    calls: 1,
    reason: "a failure falls back to a loose diagnostic, which must not wait",
  },
};

const PRODUCERS = join(import.meta.dir, "../../src/core/events/v3/producers");

/** `rename`, `renameSync` and `fs.renameSync` calls, ignoring comment lines. */
function renameCalls(source: string): number {
  return source
    .split("\n")
    .filter((line) => !/^\s*(\/\/|\*|\/\*)/.test(line))
    .reduce((count, line) => count + (line.match(/\brename(Sync)?\s*\(/g)?.length ?? 0), 0);
}

describe("producer rename guard", () => {
  test("producers replace state files with replaceFile, not a plain rename", () => {
    const found: Record<string, number> = {};
    for (const name of readdirSync(PRODUCERS)) {
      if (!name.endsWith(".ts") || name.endsWith(".test.ts")) continue;
      const source = readFileSync(join(PRODUCERS, name), "utf8");
      // An alias would hide the calls from the count below.
      expect(source, name).not.toMatch(/\brename(Sync)?\s+as\b/);
      const calls = renameCalls(source);
      if (calls > 0) found[name] = calls;
    }
    expect(
      found,
      "Use replaceFile from src/lib/replace-file.ts, or add the file to ALLOWED with its reason.",
    ).toEqual(
      Object.fromEntries(Object.entries(ALLOWED).map(([name, { calls }]) => [name, calls])),
    );
  });

  test("counts calls and ignores comments and imports", () => {
    expect(renameCalls("  renameSync(a, b);\n  fs.renameSync (a, b); rename(a, b);")).toBe(3);
    expect(renameCalls("  renameSync,\n// renameSync(a, b)\n * renameSync(a, b)")).toBe(0);
    expect(renameCalls("  replaceFile(a, b);")).toBe(0);
  });
});
