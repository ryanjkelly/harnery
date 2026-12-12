import { describe, expect, test } from "bun:test";
import { join, resolve } from "node:path";
import { exactToolInputFingerprintV3, extractTargetsV3 } from "./targets.ts";

const fingerprintContext = {
  epochId: "pep_fixture",
  epochKey: new Uint8Array(32),
  rootId: "root_fixture",
  generationId: "gen_fixture",
} as const;

function digest(input: unknown): string {
  return exactToolInputFingerprintV3(fingerprintContext, "claude-code", "Write", input).digest;
}

describe("native tool fingerprints", () => {
  test("sorts object keys recursively while preserving array order", () => {
    expect(digest({ z: [{ b: 2, a: 1 }], a: true })).toBe(digest({ a: true, z: [{ a: 1, b: 2 }] }));
    expect(digest({ a: [1, 2] })).not.toBe(digest({ a: [2, 1] }));
  });

  test("distinguishes inputs whose first 8,000 characters match", () => {
    const prefix = "x".repeat(8_000);
    expect(digest({ content: `${prefix}A` })).not.toBe(digest({ content: `${prefix}B` }));
  });

  test("identifies the same external read target across offsets without exposing its path", () => {
    const coordRoot = resolve("project");
    const file = join(coordRoot, "..", "private", "a.ts");
    const targets = (offset: number) =>
      extractTargetsV3({
        coordRoot,
        toolNamespace: "claude-code",
        toolName: "Read",
        toolInput: { file_path: file, offset },
        fingerprintContext,
      });
    const first = targets(1);
    expect(first[0]?.fingerprint.digest).toMatch(/^sha256:[a-f0-9]{64}$/);
    expect(first).toEqual(targets(2));
    expect(JSON.stringify(first)).not.toContain("private");
  });
});
