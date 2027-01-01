import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { plantFakeCli } from "../../../tests/helpers/fake-cli.ts";
import { removeDir } from "../../../tests/helpers/remove-dir.ts";
import {
  buildOpenCodeInvocation,
  normalizeOpenCodeResult,
  openCodeSpawner,
  openCodeVersionRefusal,
  parseOpenCodeStream,
} from "./spawn-opencode.ts";

describe("parseOpenCodeStream", () => {
  test("joins text parts in order and takes the session id from any line", () => {
    const stdout = [
      JSON.stringify({ type: "step_start", sessionID: "ses_abc", part: { type: "step-start" } }),
      "stray log line",
      JSON.stringify({
        type: "text",
        sessionID: "ses_abc",
        part: { type: "text", text: "Hello, " },
      }),
      JSON.stringify({
        type: "tool_use",
        sessionID: "ses_abc",
        part: { type: "tool", tool: "read" },
      }),
      JSON.stringify({
        type: "text",
        sessionID: "ses_abc",
        part: { type: "text", text: "world." },
      }),
      "",
    ].join("\n");
    expect(parseOpenCodeStream(stdout)).toEqual({ text: "Hello, world.", sessionId: "ses_abc" });
  });

  test("empty or non-JSON output yields empty text and no session id", () => {
    expect(parseOpenCodeStream("")).toEqual({ text: "", sessionId: undefined });
    expect(parseOpenCodeStream("not json\n{broken")).toEqual({ text: "", sessionId: undefined });
  });

  test("ignores a text part without a string body", () => {
    const stdout = JSON.stringify({ type: "text", sessionID: "ses_1", part: { type: "text" } });
    expect(parseOpenCodeStream(stdout)).toEqual({ text: "", sessionId: "ses_1" });
  });
});

describe("buildOpenCodeInvocation", () => {
  const request = { prompt: "p", model: "provider/model", timeoutMs: 1, maxTurns: 1, cwd: "/tmp" };

  test("keeps the ordinary argv for a sandboxed request", () => {
    expect(buildOpenCodeInvocation(request).argv).toEqual([
      "opencode",
      "run",
      "--format",
      "json",
      "--auto",
      "--model",
      "provider/model",
      "p",
    ]);
  });

  test("refuses full access, which OpenCode cannot represent (ADR 0192)", () => {
    expect(() => buildOpenCodeInvocation({ ...request, access: "full-access" })).toThrow(
      /opencode declares no full-access mode/,
    );
  });
});

describe("cost on the engine's result", () => {
  const stdout = JSON.stringify({
    type: "step_finish",
    sessionID: "ses_1",
    part: { messageID: "msg_1", cost: 0.125 },
  });

  test("is carried for a finished run and a failed one", () => {
    const raw = { stdout, stderr: "", durationMs: 1 };
    expect(normalizeOpenCodeResult({ ...raw, exitCode: 0 })).toMatchObject({
      ok: true,
      costUsd: 0.125,
    });
    expect(normalizeOpenCodeResult({ ...raw, exitCode: 1 })).toMatchObject({
      ok: false,
      costUsd: 0.125,
    });
  });
});

describe("minimum OpenCode version", () => {
  test("only a version known to be older is refused", () => {
    expect(openCodeVersionRefusal("opencode v2.0.11")).toMatch(
      /^opencode 2\.0\.11 is older than 2\.3\.2.*opencode upgrade 2\.3\.2$/,
    );
    for (const line of ["opencode v2.3.2", "opencode v2.4.0", "dev", null]) {
      expect(openCodeVersionRefusal(line)).toBeUndefined();
    }
  });

  describe("at launch", () => {
    let bin: string;
    let savedPath: string | undefined;
    beforeEach(() => {
      bin = mkdtempSync(join(tmpdir(), "spawn-opencode-"));
      savedPath = process.env.PATH;
      process.env.PATH = `${bin}${delimiter}${savedPath ?? ""}`;
    });
    afterEach(() => {
      process.env.PATH = savedPath;
      removeDir(bin);
    });

    const launch = (version: string) => {
      plantFakeCli(
        bin,
        "opencode",
        `import { writeFileSync } from "node:fs";
if (process.argv[2] === "--version") { console.log("opencode v${version}"); process.exit(0); }
writeFileSync(${JSON.stringify(join(bin, "ran"))}, "");
console.log('{"type":"text","sessionID":"ses_1","part":{"text":"done"}}');`,
      );
      return openCodeSpawner({ prompt: "p", timeoutMs: 30_000, maxTurns: 1, cwd: bin });
    };

    test("an older binary never starts a session; a current one does", async () => {
      expect(await launch("2.3.1")).toMatchObject({ ok: false, class: "environment" });
      expect(existsSync(join(bin, "ran"))).toBe(false);
      removeDir(join(bin, "opencode"));
      expect(await launch("2.3.2")).toMatchObject({ ok: true, text: "done" });
      expect(existsSync(join(bin, "ran"))).toBe(true);
    }, 60_000);

    test("an upgrade behind an unchanged executable is accepted in the same process", async () => {
      // Version-manager shims never change, and release binaries share one fixed timestamp.
      const version = join(bin, "version");
      plantFakeCli(
        bin,
        "opencode",
        `import { readFileSync } from "node:fs";
if (process.argv[2] === "--version") { console.log(readFileSync(${JSON.stringify(version)}, "utf8")); process.exit(0); }
console.log('{"type":"text","sessionID":"ses_1","part":{"text":"done"}}');`,
      );
      const run = () => openCodeSpawner({ prompt: "p", timeoutMs: 30_000, maxTurns: 1, cwd: bin });
      writeFileSync(version, "opencode v2.3.1");
      expect(await run()).toMatchObject({ ok: false, class: "environment" });
      writeFileSync(version, "opencode v2.3.2");
      expect(await run()).toMatchObject({ ok: true, text: "done" });
    }, 60_000);
  });
});
