import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeDir } from "../../tests/helpers/remove-dir.ts";
import { createHarneryProgram, type EmitContext } from "../commander.ts";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) removeDir(root);
});

function captureEmit(): { emit: EmitContext; text: string[] } {
  const text: string[] = [];
  return {
    text,
    emit: {
      config: () => {},
      data: () => {},
      rows: () => {},
      text: (value) => text.push(value),
      file: () => {},
      error: (error) => {
        throw error;
      },
      log: () => {},
      setExitCode: () => {},
    },
  };
}

function tempFile(name: string, bytes: Uint8Array): string {
  const root = mkdtempSync(join(tmpdir(), "harnery-read-command-"));
  roots.push(root);
  const path = join(root, name);
  writeFileSync(path, bytes);
  return path;
}

describe("read command input handling", () => {
  test("refuses a PDF file by its leading bytes", async () => {
    const path = tempFile("report.html", new TextEncoder().encode("%PDF-1.4\n1 0 obj\n"));
    const captured = captureEmit();
    await expect(
      createHarneryProgram({ emit: captured.emit }).parseAsync(["read", path], { from: "user" }),
    ).rejects.toMatchObject({
      code: "binary_content",
      message: expect.stringContaining("PDF document"),
    });
    expect(captured.text).toEqual([]);
  });

  test("refuses a legacy Office file", async () => {
    const path = tempFile(
      "old.doc",
      Uint8Array.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1, 0x00, 0x00]),
    );
    const captured = captureEmit();
    await expect(
      createHarneryProgram({ emit: captured.emit }).parseAsync(["read", path], { from: "user" }),
    ).rejects.toMatchObject({ code: "binary_content" });
  });

  test("decodes a file whose <meta charset> names windows-1252", async () => {
    const before = new TextEncoder().encode(
      `<html><head><meta charset="windows-1252"><title>Notes</title></head><body><article><p>${"Plenty of readable paragraph text for extraction. ".repeat(12)}Na`,
    );
    const after = new TextEncoder().encode("ve approach</p></article></body></html>");
    const path = tempFile("notes.html", new Uint8Array([...before, 0xef, ...after]));
    const captured = captureEmit();
    await createHarneryProgram({ emit: captured.emit }).parseAsync(["read", path], {
      from: "user",
    });
    expect(captured.text.join("")).toContain("Naïve approach");
  });
});
