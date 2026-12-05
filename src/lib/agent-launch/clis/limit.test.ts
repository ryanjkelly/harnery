import { describe, expect, test } from "bun:test";
import type { RawRun } from "../types.ts";
import { claudeProfile } from "./claude.ts";
import { codexProfile } from "./codex.ts";
import { cursorProfile } from "./cursor.ts";

const raw = (over: Partial<RawRun>): RawRun => ({
  stdout: "",
  stderr: "",
  exitCode: 0,
  timedOut: false,
  durationMs: 5,
  ...over,
});

describe("usage-limit notices", () => {
  test("a failed reply carries the notice", () => {
    const reply = claudeProfile.parseReply(
      raw({ exitCode: 1, stderr: "You've hit your usage limit. Try again in 2 hours." }),
    );
    expect(reply.ok).toBe(false);
    expect(reply.limit).toMatchObject({ resetEstimated: false });
    expect(reply.limit?.resetsAt).toBeString();
  });

  test("an exit-0 notice from cursor-agent or codex is a failure, not an answer", () => {
    const cursor = cursorProfile.parseReply(raw({ stdout: "You've hit your usage limit" }));
    expect(cursor).toMatchObject({ ok: false, limit: { resetEstimated: true } });
    expect(cursor.error).toStartWith("cursor-agent hit a usage limit:");
    const codex = codexProfile.parseReply(
      raw({ outputFileText: "Quota exceeded for this account" }),
    );
    expect(codex.ok).toBe(false);
    expect(codex.limit).toBeDefined();
  });

  test("an ordinary answer has no limit", () => {
    const reply = cursorProfile.parseReply(raw({ stdout: '{"result":"fine"}' }));
    expect(reply).toEqual({ ok: true, text: "fine" });
  });
});
