import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { Browser } from "../../src/lib/browser/client.ts";
import { removeDir } from "../helpers/remove-dir.ts";

const fixture = (name: string) =>
  pathToFileURL(resolve(import.meta.dir, `../fixtures/accessibility/${name}`)).href;
const brokenUrl = fixture("index.html");
const optedInUrl = fixture("opted-in.html");
const dirs: string[] = [];

function tempDir(prefix: string): string {
  const path = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(path);
  return path;
}

afterEach(() => {
  for (const path of dirs.splice(0)) removeDir(path);
});

function browse(...args: string[]) {
  const result = Bun.spawnSync({
    cmd: [
      process.execPath,
      resolve(import.meta.dir, "../../src/cli.ts"),
      "browse",
      ...args,
      "--no-cookies",
      "--profile",
      tempDir("harnery-a11y-profile-"),
    ],
    cwd: resolve(import.meta.dir, "../.."),
    stdout: "pipe",
    stderr: "pipe",
  });
  return {
    exitCode: result.exitCode,
    stdout: result.stdout.toString(),
    stderr: result.stderr.toString(),
  };
}

const ruleIds = (result: { violations: Array<{ id: string }> }) =>
  result.violations.map((v) => v.id).sort();

describe("browse accessibility checks", () => {
  test("the rule pass reports violations per scope and honors the impact threshold", async () => {
    const browser = new Browser({ profileDir: tempDir("harnery-a11y-"), jar: null });
    try {
      await browser.open();
      await browser.navigate(brokenUrl);
      const base = {
        tags: ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"],
        disableRules: [],
        maxNodesPerRule: 10,
      };
      const [doc, clean, missing] = await browser.checkA11y([null, "#clean", "#nope"], {
        ...base,
        failImpact: "minor",
      });
      expect(doc!.outcome).toBe("fail");
      expect(ruleIds(doc!)).toEqual(["html-has-lang", "image-alt", "label"]);
      expect(doc!.violations[0]!.impact).toBe("critical");
      expect(clean!.outcome).toBe("pass");
      expect(missing).toMatchObject({ found: false, outcome: "fail" });

      const [critical] = await browser.checkA11y([null], {
        ...base,
        disableRules: ["image-alt", "label"],
        failImpact: "critical",
      });
      expect(ruleIds(critical!)).toEqual(["html-has-lang"]);
      expect(critical!.outcome).toBe("pass");
    } finally {
      await browser.close();
    }
  });

  test("browser-source scaling grows relative text and reports fixed text", () => {
    const run = browse(brokenUrl, "--check-text-scale", "#text", "--json");
    expect(run.exitCode).toBe(0);
    const textScale = JSON.parse(run.stdout).textScale;
    expect(textScale).toMatchObject({
      outcome: "fail",
      factor: 2,
      source: "browser",
      rootBeforePx: 16,
      rootAfterPx: 32,
      textScaleMeta: null,
      counts: { scaled: 1, fixed: 1, total: 2 },
    });
    expect(textScale.findings[0]).toMatchObject({ selector: "#fixed", afterPx: 16 });
    // Text inside a transparent container is not sampled.
    expect(textScale.findings.map((f: { selector: string }) => f.selector)).not.toContain("#ghost");
  });

  test("os-source scaling applies only to pages that opt in", () => {
    const plain = JSON.parse(
      browse(brokenUrl, "--check-text-scale", "#text", "--text-scale-source", "os", "--json")
        .stdout,
    ).textScale;
    expect(plain).toMatchObject({ rootAfterPx: 16, counts: { scaled: 0, fixed: 2 } });

    const optedIn = JSON.parse(
      browse(optedInUrl, "--check-text-scale", "main", "--text-scale-source", "os", "--json")
        .stdout,
    ).textScale;
    expect(optedIn).toMatchObject({
      textScaleMeta: "scale",
      rootAfterPx: 32,
      counts: { scaled: 2, fixed: 1, total: 3 },
    });
  }, 30_000);

  test("--evaluate runs on the enlarged page", () => {
    const probe =
      '(() => { const p = document.createElement("span"); p.style.fontSize = "medium"; ' +
      "document.body.append(p); const px = parseFloat(getComputedStyle(p).fontSize); " +
      "p.remove(); return px; })()";
    const scaled = JSON.parse(
      browse(optedInUrl, "--text-scale", "1.5", "--evaluate", probe, "--json").stdout,
    );
    expect(scaled.eval).toBe(24);
    const plain = JSON.parse(browse(optedInUrl, "--evaluate", probe, "--json").stdout);
    expect(plain.eval).toBe(16);
  }, 30_000);

  test("fail flags exit 2 and bare optional-selector flags check the document", () => {
    const failing = browse(brokenUrl, "--check-a11y-fail", "--check-text-scale-fail", "--json");
    expect(failing.exitCode).toBe(2);
    expect(failing.stderr).toContain("check-a11y FAIL document");
    expect(failing.stderr).toContain("check-text-scale FAIL document");

    const bare = JSON.parse(
      browse(brokenUrl, "--check-a11y", "--check-a11y", "#clean", "--check-hit", "--json").stdout,
    );
    expect(bare.a11y.map((r: { selector: string | null }) => r.selector)).toEqual([null, "#clean"]);
    expect(bare.hit.map((r: { selector: string | null }) => r.selector)).toEqual([null]);

    // A bare use after a scoped one must keep the earlier scope.
    const mixed = JSON.parse(
      browse(brokenUrl, "--check-a11y", "#clean", "--check-a11y", "--check-a11y", "#text", "--json")
        .stdout,
    );
    expect(mixed.a11y.map((r: { selector: string | null }) => r.selector)).toEqual([
      "#clean",
      null,
      "#text",
    ]);

    const tooSmall = browse(brokenUrl, "--text-scale", "1.05", "--check-text-scale", "--json");
    expect(tooSmall.exitCode).not.toBe(0);
    expect(tooSmall.stderr).toContain("--check-text-scale needs --text-scale 1.25 or more");

    const passing = browse(optedInUrl, "--check-a11y-fail", "--json");
    expect(passing.exitCode).toBe(0);
  }, 60_000);
});
