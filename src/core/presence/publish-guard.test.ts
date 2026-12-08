import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeDir } from "../../../tests/helpers/remove-dir.ts";
import {
  checkPublishContent,
  PUBLISH_CHECK_SCHEMA,
  PUBLISH_GUARD_RECHECK_SECS,
  publishGuardSkipReason,
  recentPublishBlock,
} from "./publish-guard.ts";

/**
 * The host publish check (ADR 0286). Checks run as `process.execPath -e <js>`
 * so the same tests pass on Windows and POSIX without a shell.
 */

let root: string;
let xdg: string;
const savedXdg = process.env.XDG_CONFIG_HOME;

function writeProject(presence: Record<string, unknown>): void {
  writeFileSync(join(root, ".harnery", "config.jsonc"), JSON.stringify({ presence }));
}

function check(js: string): string[] {
  return [process.execPath, "-e", js];
}

/** Reads stdin, saves it beside the config, then runs `then` with `d` = stdin. */
function stdinCheck(then: string): string[] {
  return check(
    `let d="";process.stdin.setEncoding("utf8");process.stdin.on("data",c=>d+=c);` +
      `process.stdin.on("end",()=>{require("node:fs").writeFileSync(".harnery/received.json",d);${then}});`,
  );
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "harnery-publish-guard-"));
  mkdirSync(join(root, ".harnery"), { recursive: true });
  xdg = join(root, "user-config");
  mkdirSync(join(xdg, "harnery"), { recursive: true });
  process.env.XDG_CONFIG_HOME = xdg;
});

afterEach(() => {
  if (savedXdg === undefined) delete process.env.XDG_CONFIG_HOME;
  else process.env.XDG_CONFIG_HOME = savedXdg;
  removeDir(root);
});

describe("checkPublishContent", () => {
  test("without a publishCheck it allows at once and starts nothing", () => {
    const spawn = (() => {
      throw new Error("must not spawn");
    }) as never;
    expect(checkPublishContent(root, "presence", { a: 1 }, { spawn })).toEqual({
      allowed: true,
      configured: false,
    });
    writeProject({ enabled: true });
    expect(checkPublishContent(root, "feed", { a: 1 }, { spawn })).toEqual({
      allowed: true,
      configured: false,
    });
  });

  test("exit 0 allows, and the check gets the envelope on stdin in the coord root", () => {
    writeProject({ publishCheck: stdinCheck("process.exit(0)") });
    const payload = { machine: "m", agents: [{ task: "hello" }] };
    expect(checkPublishContent(root, "docket", payload)).toEqual({
      allowed: true,
      configured: true,
    });
    const received = JSON.parse(readFileSync(join(root, ".harnery", "received.json"), "utf8"));
    expect(received).toEqual({ schema: PUBLISH_CHECK_SCHEMA, kind: "docket", payload });
  });

  test("a non-zero exit blocks with the check's first line, cleaned and capped", () => {
    writeProject({
      publishCheck: stdinCheck(
        `process.stderr.write("\\n\\u001b[31mblocked: client token\\u0007\\nsecond line\\n");process.exit(1)`,
      ),
    });
    expect(checkPublishContent(root, "mail", { body: "SECRET-42" })).toEqual({
      allowed: false,
      configured: true,
      reason: "blocked: client token",
    });

    writeProject({ publishCheck: check(`console.log("x".repeat(500));process.exit(2)`) });
    const long = checkPublishContent(root, "mail", {});
    expect(long.allowed).toBe(false);
    if (!long.allowed) expect(long.reason.length).toBeLessThanOrEqual(200);
  });

  test("a silent refusal names the exit code and never repeats the payload", () => {
    writeProject({ publishCheck: stdinCheck("process.exit(3)") });
    const verdict = checkPublishContent(root, "feed", { body: "SECRET-123" });
    expect(verdict).toEqual({ allowed: false, configured: true, reason: "publishCheck exited 3" });
    expect(JSON.stringify(verdict)).not.toContain("SECRET-123");
  });

  test("a timeout fails closed", () => {
    writeProject({
      publishCheck: check("setTimeout(()=>{},10000)"),
      publishCheckTimeoutMs: 500,
    });
    const verdict = checkPublishContent(root, "presence", {});
    expect(verdict).toEqual({
      allowed: false,
      configured: true,
      reason: "publishCheck timed out after 500ms",
    });
  });

  test("a missing executable fails closed", () => {
    writeProject({ publishCheck: ["harnery-test-no-such-publish-check"] });
    const verdict = checkPublishContent(root, "presence", {});
    expect(verdict.allowed).toBe(false);
    if (!verdict.allowed) expect(verdict.reason).toStartWith("publishCheck could not run");
  });

  test("an invalid publishCheck fails closed instead of turning the guard off", () => {
    for (const bad of ["node check.js", [], [""], [1], {}]) {
      writeProject({ publishCheck: bad });
      expect(checkPublishContent(root, "presence", {})).toEqual({
        allowed: false,
        configured: true,
        reason: "presence.publishCheck must be a non-empty array of non-empty strings",
      });
    }
  });

  test("a relative script path resolves against the coord root", () => {
    writeFileSync(
      join(root, "check.js"),
      `process.stderr.write("from script\\n");process.exit(1);`,
    );
    writeProject({ publishCheck: [process.execPath, "check.js"] });
    expect(checkPublishContent(root, "presence", {})).toEqual({
      allowed: false,
      configured: true,
      reason: "from script",
    });
  });

  test("user-global and machine-local files can neither remove nor replace the check", () => {
    writeProject({ publishCheck: check("process.exit(1)") });
    for (const value of [null, [], [process.execPath, "-e", "process.exit(0)"]]) {
      const layer = JSON.stringify({ presence: { publishCheck: value } });
      writeFileSync(join(xdg, "harnery", "config.jsonc"), layer);
      writeFileSync(join(root, ".harnery", "config.local.jsonc"), layer);
      expect(checkPublishContent(root, "presence", {})).toMatchObject({ allowed: false });
    }
    // Nor can they add one the project does not name.
    writeProject({});
    expect(checkPublishContent(root, "presence", {})).toEqual({
      allowed: true,
      configured: false,
    });
  });
});

describe("recentPublishBlock", () => {
  test("remembers a refused hash inside the recheck window only", () => {
    const at = Date.parse("2026-01-01T00:00:00Z");
    const block = { hash: "h1", at: new Date(at).toISOString(), reason: "no" };
    expect(recentPublishBlock(block, "h1", at + 1_000)).toBe("no");
    expect(recentPublishBlock(block, "h2", at + 1_000)).toBeNull();
    expect(recentPublishBlock(block, "h1", at + PUBLISH_GUARD_RECHECK_SECS * 1000)).toBeNull();
    expect(recentPublishBlock(block, "h1", at - 1)).toBeNull();
    expect(recentPublishBlock(undefined, "h1", at)).toBeNull();
    expect(publishGuardSkipReason("no")).toBe("publish_guard_blocked: no");
  });
});
