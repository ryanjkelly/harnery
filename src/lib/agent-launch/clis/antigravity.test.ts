import { describe, expect, test } from "bun:test";
import type { LaunchRequest, RawRun } from "../types.ts";
import { ANTIGRAVITY_READ_ONLY_SETTINGS, antigravityProfile } from "./antigravity.ts";

const base: LaunchRequest = { cli: "antigravity", prompt: "P", cwd: "/w", timeoutMs: 1000 };
const raw = (over: Partial<RawRun>): RawRun => ({
  stdout: "",
  stderr: "",
  exitCode: 0,
  timedOut: false,
  durationMs: 5,
  ...over,
});

describe("antigravity effort rule", () => {
  const argv = (model: string | undefined, effort: string | undefined) =>
    antigravityProfile.buildArgv({
      ...base,
      ...(model ? { model } : {}),
      ...(effort ? { effort } : {}),
    });

  test("a base model takes --effort", () => {
    expect(argv("gemini-4-neon", "high")).toEqual([
      "agy",
      "-p",
      "P",
      "--output-format",
      "json",
      "--model",
      "gemini-4-neon",
      "--effort",
      "high",
    ]);
  });

  test("an id that ends in the effort drops the flag", () => {
    expect(argv("gemini-4-neon-xhigh", "xhigh")).not.toContain("--effort");
    expect(argv("gemini-4-neon-xhigh", undefined)).not.toContain("--effort");
    // -xhigh is not -high.
    expect(argv("gemini-4-neon-xhigh", undefined)).toEqual([
      "agy",
      "-p",
      "P",
      "--output-format",
      "json",
      "--model",
      "gemini-4-neon-xhigh",
    ]);
  });

  test("a conflicting pair is refused before launch", () => {
    expect(() => argv("gemini-4-neon-xhigh", "low")).toThrow(/already carries effort "xhigh"/);
  });
});

describe("antigravity argv modes", () => {
  test("read-only adds the sandbox and the settings layer; lean and schema", () => {
    const argv = antigravityProfile.buildArgv({
      ...base,
      readOnly: true,
      lean: true,
      jsonSchema: { type: "object" },
    });
    expect(argv).toEqual([
      "agy",
      "-p",
      "P",
      "--output-format",
      "json",
      "--json-schema",
      '{"type":"object"}',
      "--sandbox",
      "--settings",
      JSON.stringify(ANTIGRAVITY_READ_ONLY_SETTINGS),
      "--disable-slash-commands",
    ]);
    expect(antigravityProfile.facts.readOnly).toBe("tool-restricted");
  });
});

describe("antigravity reply", () => {
  test("a notice line before the JSON envelope still parses", () => {
    const stdout = `error: model list refreshed\n${JSON.stringify({
      conversation_id: "c1",
      status: "SUCCESS",
      response: "All green.",
    })}\n`;
    expect(antigravityProfile.parseReply(raw({ stdout }))).toEqual({
      ok: true,
      text: "All green.",
      sessionId: "c1",
    });
  });

  test("a pretty-printed envelope after a notice parses", () => {
    const stdout = `notice\n${JSON.stringify({ status: "SUCCESS", response: "ok" }, null, 2)}`;
    expect(antigravityProfile.parseReply(raw({ stdout }))).toMatchObject({ ok: true, text: "ok" });
  });

  test("the envelope on stderr is read when stdout has none", () => {
    const stderr = `warn\n${JSON.stringify({ status: "SUCCESS", response: "from stderr" })}`;
    expect(antigravityProfile.parseReply(raw({ stderr }))).toMatchObject({ text: "from stderr" });
  });

  test("denied_actions are read; an empty reply on a refusal fails", () => {
    const denied = [{ action: "write_file" }, { action: "command" }];
    const failed = antigravityProfile.parseReply(
      raw({ stdout: JSON.stringify({ status: "SUCCESS", response: "", denied_actions: denied }) }),
    );
    expect(failed).toMatchObject({ ok: false, deniedActions: ["write_file", "command"] });
    expect(failed.error).toBe("agy stopped on a refused tool (write_file, command)");
    const answered = antigravityProfile.parseReply(
      raw({
        stdout: JSON.stringify({ status: "SUCCESS", response: "read it", denied_actions: denied }),
      }),
    );
    expect(answered).toMatchObject({
      ok: true,
      text: "read it",
      deniedActions: ["write_file", "command"],
    });
  });

  test("an error envelope keeps the spawner wording and upstream class", () => {
    const reply = antigravityProfile.parseReply(
      raw({
        stdout: JSON.stringify({
          conversation_id: "e",
          status: "ERROR",
          error: "429 rate limit exceeded",
        }),
      }),
    );
    expect(reply).toMatchObject({
      ok: false,
      sessionId: "e",
      error: "adapter error (ERROR): 429 rate limit exceeded",
      upstream: true,
    });
    expect(antigravityProfile.parseReply(raw({ stdout: "plain text failure" })).error).toMatch(
      /^result envelope was not JSON/,
    );
  });
});
