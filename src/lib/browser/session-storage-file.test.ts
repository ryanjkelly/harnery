import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { chromium } from "playwright";
import { expectPathPermissions, makeFixtureParent } from "../../../tests/helpers/private-path.ts";
import { restoreProcessEnv } from "../../../tests/helpers/restore-env.ts";
import {
  readSessionStorageFile,
  SESSION_STORAGE_SNAPSHOT_EXPRESSION,
  sessionStorageInitScript,
  writeSessionStorageOrigin,
} from "./session-storage-file.ts";

const dirs: string[] = [];
function tempFile(): string {
  const dir = mkdtempSync(join(tmpdir(), "session-storage-file-"));
  dirs.push(dir);
  return join(dir, "state.json");
}
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

test("a missing or malformed state file reads as empty", () => {
  const file = tempFile();
  expect(readSessionStorageFile(file)).toEqual({});
  writeFileSync(file, "not json");
  expect(readSessionStorageFile(file)).toEqual({});
  writeFileSync(
    file,
    JSON.stringify({ "https://a.test": { ok: "1", bad: 2 }, "https://b.test": { ok: "2" } }),
  );
  expect(readSessionStorageFile(file)).toEqual({ "https://b.test": { ok: "2" } });
});

test("writing one origin preserves other origins and file permissions", () => {
  const file = tempFile();
  writeSessionStorageOrigin(file, "https://a.test", { k: "1" });
  writeSessionStorageOrigin(file, "https://b.test", { k: "2" });
  writeSessionStorageOrigin(file, "https://a.test", { k: "3" });
  expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({
    "https://a.test": { k: "3" },
    "https://b.test": { k: "2" },
  });
  expectPathPermissions([file, 0o600]);
});

for (const shared of [false, true]) {
  const kind = shared ? "shared" : "private";
  test(`browser state stays owner-only on creation and replacement in a ${kind} parent`, () => {
    const parent = join(dirname(tempFile()), kind);
    makeFixtureParent(parent, shared);
    const file = join(parent, "state.json");
    for (const value of ["first", "replacement 🌍"]) {
      writeSessionStorageOrigin(file, "https://a.test", { value });
      expectPathPermissions([file, 0o600]);
      expect(readSessionStorageFile(file)["https://a.test"]).toEqual({ value });
    }
  }, 20_000);
}

test.if(process.platform === "win32")(
  "a missing secure writer leaves existing browser state intact",
  () => {
    const file = join(dirname(tempFile()), "new", "state.json");
    writeSessionStorageOrigin(file, "https://a.test", { value: "original" });
    expectPathPermissions([dirname(file), 0o700], [file, 0o600]);
    const before = readFileSync(file);
    const saved = { ...process.env };
    try {
      delete process.env.SystemRoot;
      expect(() => writeSessionStorageOrigin(file, "https://b.test", { value: "new" })).toThrow(
        /Windows system root unavailable/,
      );
    } finally {
      restoreProcessEnv(saved);
    }
    expect(readFileSync(file)).toEqual(before);
    expect(readdirSync(dirname(file))).toEqual(["state.json"]);
  },
);

test("the init script restores only the matching origin and never overwrites a held key", async () => {
  const browser = await chromium.launch();
  try {
    const context = await browser.newContext();
    await context.addInitScript(() => {
      if (location.origin === "https://a.test") window.sessionStorage.setItem("kept", "page");
    });
    await context.addInitScript(
      sessionStorageInitScript({
        "https://a.test": { kept: "saved", fresh: "saved" },
        "https://b.test": { other: "x" },
      }),
    );
    await context.route("**/*", (route) =>
      route.fulfill({ status: 200, contentType: "text/html", body: "<p>ok</p>" }),
    );
    const page = await context.newPage();
    await page.goto("https://a.test/");
    const snapshot = await page.evaluate(SESSION_STORAGE_SNAPSHOT_EXPRESSION);
    expect(snapshot).toEqual({
      origin: "https://a.test",
      entries: { kept: "page", fresh: "saved" },
    });
  } finally {
    await browser.close();
  }
});
