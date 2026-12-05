import { describe, expect, test } from "bun:test";
import type { LaunchRequest } from "../types.ts";
import { cursorProfile } from "./cursor.ts";

const base: LaunchRequest = { cli: "cursor", prompt: "P", cwd: "/w", timeoutMs: 1000 };

describe("cursor profile", () => {
  test("writing launch forces; read-only asks instead", () => {
    expect(cursorProfile.buildArgv({ ...base, model: "m" })).toEqual([
      "cursor-agent",
      "-p",
      "P",
      "--output-format",
      "json",
      "--trust",
      "--force",
      "--model",
      "m",
    ]);
    const ro = cursorProfile.buildArgv({ ...base, readOnly: true });
    expect(ro).toContain("ask");
    expect(ro).not.toContain("--force");
    expect(() => cursorProfile.buildArgv({ ...base, effort: "high" })).toThrow(
      /supported values: none/,
    );
  });

  test("reply: envelope, plain-text fallback and upstream is_error", () => {
    const run = { stderr: "", exitCode: 0, timedOut: false, durationMs: 1 };
    expect(
      cursorProfile.parseReply({ ...run, stdout: '{"result":"ok","session_id":"s"}' }),
    ).toEqual({
      ok: true,
      text: "ok",
      sessionId: "s",
    });
    expect(cursorProfile.parseReply({ ...run, stdout: "plain" })).toEqual({
      ok: true,
      text: "plain",
    });
    expect(
      cursorProfile.parseReply({
        ...run,
        stdout: '{"is_error":true,"result":"429 too many requests"}',
      }),
    ).toMatchObject({ ok: false, upstream: true });
    expect(cursorProfile.parseReply({ ...run, stdout: "", exitCode: 1 }).error).toBe(
      "cursor-agent exited 1: ",
    );
  });
});
