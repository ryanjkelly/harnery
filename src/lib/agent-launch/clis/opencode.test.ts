import { describe, expect, test } from "bun:test";
import type { LaunchRequest } from "../types.ts";
import { opencodeProfile, parseOpenCodeStream } from "./opencode.ts";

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

describe("opencode observed step cost", () => {
  const step = (cost: unknown, messageID?: string, sessionID = "ses") =>
    JSON.stringify({
      type: "step_finish",
      sessionID,
      part: { type: "step-finish", id: "prt_x", ...(messageID ? { messageID } : {}), cost },
    });
  const costOf = (...lines: string[]) => parseOpenCodeStream(lines.join("\n")).costUsd;
  const run = (stdout: string, extra = {}) =>
    opencodeProfile.parseReply({
      stdout,
      stderr: "",
      exitCode: 0,
      timedOut: false,
      durationMs: 5,
      ...extra,
    });

  test("adds the steps and returns the sum on the reply", () => {
    expect(costOf(step(0.01, "m1"), step(0.02, "m2"))).toBeCloseTo(0.03, 10);
    expect(run(step(0.25, "m1"))).toEqual({ ok: true, text: "", sessionId: "ses", costUsd: 0.25 });
  });

  test("counts a step printed twice once, and a later 0 does not erase it", () => {
    expect(costOf(step(0.5, "m1"), step(0.5, "m1"), step(0, "m1"))).toBe(0.5);
    expect(costOf(step(0.5, "m1", "a"), step(0.5, "m1", "b"))).toBe(1);
  });

  test("steps without a message id fall back to the part id", () => {
    expect(costOf(step(0.5), step(0.5))).toBe(0.5);
  });

  test("zero on every step is unknown; zero beside a real cost adds nothing", () => {
    expect(costOf(step(0, "m1"), step(0, "m2"))).toBeUndefined();
    expect(costOf(step(0, "m1"), step(0.5, "m2"))).toBe(0.5);
    expect("costUsd" in run(step(0, "m1"))).toBe(false);
  });

  test("missing, invalid and malformed costs are skipped", () => {
    expect(costOf(step(undefined, "m1"))).toBeUndefined();
    expect(costOf(step(-1, "m1"), step("0.5", "m2"), step(null, "m3"))).toBeUndefined();
    expect(costOf('{"type":"step_finish","part":{"messageID":"m0","cost":1e999}}')).toBeUndefined();
    expect(
      costOf(
        "null",
        "not json",
        '{"type":"step_finish"}',
        step(0.5, "m1").slice(0, -4),
        step(0.1, "m2"),
      ),
    ).toBe(0.1);
  });

  test("a failed or timed-out run keeps what its finished steps cost", () => {
    const partial = `${step(0.5, "m1")}\n{"type":"step_start","sessionID":"ses","part":{"messageID":"m2"}}`;
    expect(run(partial, { exitCode: 1, stderr: "boom" })).toMatchObject({
      ok: false,
      costUsd: 0.5,
    });
    expect(run(partial, { exitCode: null, timedOut: true })).toMatchObject({
      ok: false,
      costUsd: 0.5,
    });
    expect("costUsd" in run("", { exitCode: 1, stderr: "boom" })).toBe(false);
  });
});
