import { describe, expect, test } from "bun:test";
import { buildAntigravityInvocation, normalizeAntigravityResult } from "./spawn-antigravity.ts";

describe("buildAntigravityInvocation", () => {
  const request = {
    prompt: "Check the repo",
    model: "gemini-4-neon",
    effort: "high",
    timeoutMs: 1_000,
    maxTurns: 1,
    cwd: "/tmp",
  };

  test("builds headless agy -p invocation with JSON output, model, and effort", () => {
    expect(buildAntigravityInvocation(request).argv).toEqual([
      "agy",
      "-p",
      "Check the repo",
      "--output-format",
      "json",
      "--model",
      "gemini-4-neon",
      "--effort",
      "high",
    ]);
  });

  test("adds --dangerously-skip-permissions when full-access is requested (ADR 0192)", () => {
    expect(buildAntigravityInvocation({ ...request, access: "full-access" }).argv).toEqual([
      "agy",
      "-p",
      "Check the repo",
      "--output-format",
      "json",
      "--dangerously-skip-permissions",
      "--model",
      "gemini-4-neon",
      "--effort",
      "high",
    ]);
  });

  test("rejects unsupported effort values before launch", () => {
    expect(() => buildAntigravityInvocation({ ...request, effort: "minimal" })).toThrow(
      /low, medium, high, xhigh, max/,
    );
  });

  test("refuses filesystemPolicy since Antigravity declares no path-scoped sandbox projection", () => {
    expect(() =>
      buildAntigravityInvocation({
        ...request,
        filesystemPolicy: { mode: "read-only" },
      }),
    ).toThrow(/sandbox|filesystem|antigravity/i);
  });
});

describe("normalizeAntigravityResult", () => {
  test("extracts response text and conversation_id from a SUCCESS JSON envelope", () => {
    const result = normalizeAntigravityResult({
      stdout: JSON.stringify({
        conversation_id: "conv-abc",
        status: "SUCCESS",
        response: "All green.",
        duration_seconds: 1.4,
        num_turns: 1,
      }),
      stderr: "",
      exitCode: 0,
      timedOut: false,
      durationMs: 1400,
    });
    expect(result).toEqual({
      ok: true,
      text: "All green.",
      sessionId: "conv-abc",
      durationMs: 1400,
    });
  });

  test("surfaces envelope errors and classifies upstream rate limits", () => {
    const result = normalizeAntigravityResult({
      stdout: JSON.stringify({
        conversation_id: "conv-err",
        status: "ERROR",
        error: "429 rate limit exceeded",
        response: "",
      }),
      stderr: "",
      exitCode: 0,
      timedOut: false,
      durationMs: 250,
    });
    expect(result.ok).toBe(false);
    expect(result.sessionId).toBe("conv-err");
    expect(result.error).toContain("429 rate limit exceeded");
    expect(result.class).toBe("upstream");
  });

  test("classifies ENOENT as an environment error naming agy", () => {
    const result = normalizeAntigravityResult({
      stdout: "",
      stderr: "",
      exitCode: -1,
      spawnErrno: "ENOENT",
      timedOut: false,
      durationMs: 5,
    });
    expect(result.ok).toBe(false);
    expect(result.class).toBe("environment");
    expect(result.error).toContain("agy");
  });

  test("reports timeouts and non-JSON envelopes cleanly", () => {
    const timedOut = normalizeAntigravityResult({
      stdout: "",
      stderr: "",
      exitCode: -1,
      timedOut: true,
      durationMs: 5000,
    });
    expect(timedOut.ok).toBe(false);
    expect(timedOut.error).toContain("timed out");

    const badJson = normalizeAntigravityResult({
      stdout: "plain text failure",
      stderr: "",
      exitCode: 0,
      timedOut: false,
      durationMs: 100,
    });
    expect(badJson.ok).toBe(false);
    expect(badJson.error).toContain("result envelope was not JSON");
  });
});
