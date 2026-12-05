import { describe, expect, test } from "bun:test";
import type { LaunchRequest } from "../types.ts";
import { opencodeProfile } from "./opencode.ts";

const base: LaunchRequest = { cli: "opencode", prompt: "P", cwd: "/w", timeoutMs: 1000 };

describe("opencode profile", () => {
  test("argv puts the prompt last; read-only and full access refuse", () => {
    expect(opencodeProfile.buildArgv({ ...base, model: "p/m" })).toEqual([
      "opencode",
      "run",
      "--format",
      "json",
      "--auto",
      "--model",
      "p/m",
      "P",
    ]);
    expect(() => opencodeProfile.buildArgv({ ...base, readOnly: true })).toThrow(
      /no read-only mode/,
    );
    expect(() => opencodeProfile.buildArgv({ ...base, fullAccess: true })).toThrow(
      /no full-access/,
    );
  });

  test("reply joins text parts", () => {
    const stdout = [
      '{"sessionID":"ses","type":"step"}',
      "stray log",
      '{"sessionID":"ses","type":"text","part":{"text":"a"}}',
      '{"type":"text","part":{"text":"b"}}',
    ].join("\n");
    expect(
      opencodeProfile.parseReply({
        stdout,
        stderr: "",
        exitCode: 0,
        timedOut: false,
        durationMs: 1,
      }),
    ).toEqual({ ok: true, text: "ab", sessionId: "ses" });
  });
});
