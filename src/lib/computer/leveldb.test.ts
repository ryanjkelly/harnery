import { describe, expect, test } from "bun:test";
import { internalKey, snappyLiteral, table } from "../../../tests/helpers/leveldb-table.ts";
import { findInTable, snappyDecompress } from "./leveldb.ts";

describe("snappyDecompress", () => {
  test("expands literals and overlapping copies", () => {
    // "ab", then a 6-byte copy from 2 back, then "!".
    const input = Buffer.from([9, 0x04, 0x61, 0x62, ((6 - 4) << 2) | 1, 2, 0x00, 0x21]);
    expect(snappyDecompress(input).toString()).toBe("abababab!");
  });

  test("expands a two-byte-offset copy and a long literal", () => {
    const text = "x".repeat(300);
    expect(snappyDecompress(snappyLiteral(Buffer.from(text))).toString()).toBe(text);
    const copy = Buffer.from([8, 0x0c, 0x77, 0x78, 0x79, 0x7a, ((4 - 1) << 2) | 2, 4, 0]);
    expect(snappyDecompress(copy).toString()).toBe("wxyzwxyz");
  });

  test("refuses a copy from before the start and a short block", () => {
    expect(() => snappyDecompress(Buffer.from([4, 0x01, 9]))).toThrow("Snappy");
    expect(() => snappyDecompress(Buffer.from([5, 0x00, 0x61]))).toThrow("Snappy");
  });
});

describe("findInTable", () => {
  const entries = [
    { key: internalKey("app:alpha", 5), value: Buffer.from("one") },
    { key: internalKey("app:alpine", 9), value: Buffer.from("new") },
    { key: internalKey("app:alpine", 4), value: Buffer.from("old") },
    { key: internalKey("app:beta", 7, false), value: Buffer.alloc(0) },
    { key: internalKey("app:gamma", 8), value: Buffer.from("last") },
  ];

  for (const compress of [false, true]) {
    for (const perBlock of [1, 2, 5]) {
      const file = table(entries, { compress, perBlock });
      test(`finds keys with ${perBlock} per block, ${compress ? "compressed" : "raw"}`, () => {
        expect(findInTable(file, Buffer.from("app:alpha"))?.value?.toString()).toBe("one");
        expect(findInTable(file, Buffer.from("app:alpine"))).toEqual({
          sequence: 9n,
          value: Buffer.from("new"),
        });
        expect(findInTable(file, Buffer.from("app:beta"))).toEqual({ sequence: 7n });
        expect(findInTable(file, Buffer.from("app:gamma"))?.value?.toString()).toBe("last");
        expect(findInTable(file, Buffer.from("app:alp"))).toBeUndefined();
        expect(findInTable(file, Buffer.from("zzz"))).toBeUndefined();
      });
    }
  }

  test("throws on a file that is not a table", () => {
    expect(() => findInTable(Buffer.from("short"), Buffer.from("a"))).toThrow("LevelDB");
    expect(() => findInTable(Buffer.alloc(100), Buffer.from("a"))).toThrow("LevelDB");
  });
});
