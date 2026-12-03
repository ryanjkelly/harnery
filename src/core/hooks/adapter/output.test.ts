/**
 * Locks the per-adapter Stop-block enforcement channel. Claude Code blocks via
 * exit-2 + a stderr reason; Cursor continues through `followup_message`; Codex
 * is observe-only because a continuation can replace the completed answer;
 * OpenCode is observe-only because its plugin sees the turn after it ended.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeDir } from "../../../../tests/helpers/remove-dir.ts";
import { STOP_REMEDIATION_MARKER } from "../../agents/rules/stop-hook.ts";
import { emitContext, emitDeny, emitStopBlock } from "./output.ts";

let outChunks: string[] = [];
let errChunks: string[] = [];
const realOut = process.stdout.write.bind(process.stdout);
const realErr = process.stderr.write.bind(process.stderr);

function capture(): void {
  outChunks = [];
  errChunks = [];
  process.stdout.write = (s: string | Uint8Array) => {
    outChunks.push(String(s));
    return true;
  };
  process.stderr.write = (s: string | Uint8Array) => {
    errChunks.push(String(s));
    return true;
  };
}

afterEach(() => {
  process.stdout.write = realOut;
  process.stderr.write = realErr;
});

const verdict = {
  reason: "Run `harn agents status` as your last tool call.",
  rule: "stop-hook.rule_1_3",
};

describe("emitContext PostToolUse", () => {
  test("uses the documented model-context shape for all three adapters", () => {
    for (const adapter of ["claude-code", "codex", "cursor"] as const) {
      capture();
      emitContext(adapter, "PostToolUse", "display the session name now");
      process.stdout.write = realOut;
      process.stderr.write = realErr;
      const payload = JSON.parse(outChunks.join("").trim()) as Record<string, unknown>;
      if (adapter === "cursor") {
        expect(payload).toEqual({ additional_context: "display the session name now" });
      } else {
        expect(payload).toEqual({
          hookSpecificOutput: {
            hookEventName: "PostToolUse",
            additionalContext: "display the session name now",
          },
        });
      }
    }
  });

  test("injects Cursor UserPromptSubmit context through beforeSubmitPrompt", () => {
    capture();
    const delivered = emitContext("cursor", "UserPromptSubmit", "fresh reminder");
    process.stdout.write = realOut;
    process.stderr.write = realErr;
    expect(JSON.parse(outChunks.join("").trim())).toEqual({
      additional_context: "fresh reminder",
    });
    expect(errChunks.join("")).toBe("");
    expect(delivered).toBe(true);
  });

  test("emits Cursor SessionStart context in the same flat shape", () => {
    capture();
    const delivered = emitContext("cursor", "SessionStart", "existing session context");
    process.stdout.write = realOut;
    process.stderr.write = realErr;

    expect(outChunks).toHaveLength(1);
    expect(delivered).toBe(true);
    expect(JSON.parse(outChunks[0]!.trim())).toEqual({
      additional_context: "existing session context",
    });
  });

  test("emits Antigravity injectSteps on SessionStart and UserPromptSubmit, but skips PostToolUse", () => {
    for (const event of ["SessionStart", "UserPromptSubmit"] as const) {
      capture();
      const delivered = emitContext("antigravity", event, "peer context");
      process.stdout.write = realOut;
      process.stderr.write = realErr;
      expect(delivered).toBe(true);
      expect(JSON.parse(outChunks.join("").trim())).toEqual({
        injectSteps: [{ systemMessage: { systemMessage: "peer context" } }],
      });
    }

    capture();
    const skipped = emitContext("antigravity", "PostToolUse", "not allowed on PostToolUse");
    process.stdout.write = realOut;
    process.stderr.write = realErr;
    expect(skipped).toBe(false);
    expect(outChunks.join("")).toBe("");
  });

  test("emits Antigravity PreToolUse deny JSON", () => {
    capture();
    emitDeny("antigravity", "blocked by claim guard");
    process.stdout.write = realOut;
    process.stderr.write = realErr;
    expect(JSON.parse(outChunks.join("").trim())).toEqual({
      decision: "deny",
      reason: "blocked by claim guard",
    });
  });
});

describe("emitStopBlock", () => {
  test("cursor → followup_message on stdout, exit 0, nothing on stderr", () => {
    capture();
    const code = emitStopBlock("cursor", verdict);
    process.stdout.write = realOut;
    process.stderr.write = realErr;

    expect(code).toBe(0);
    expect(errChunks.join("")).toBe("");
    const payload = JSON.parse(outChunks.join("").trim()) as { followup_message?: string };
    expect(typeof payload.followup_message).toBe("string");
    expect(payload.followup_message).toContain("harn agents status");
    expect(payload.followup_message).toContain("rule=stop-hook.rule_1_3");
  });

  test("claude-code → stderr reason, exit 2, nothing on stdout", () => {
    capture();
    const code = emitStopBlock("claude-code", verdict);
    process.stdout.write = realOut;
    process.stderr.write = realErr;

    expect(code).toBe(2);
    expect(outChunks.join("")).toBe("");
    expect(errChunks.join("")).toContain("harn agents status");
    // One plain reason, then the rule id alone on the last line for telemetry.
    expect(errChunks.join("")).toBe(
      "Run `harn agents status` as your last tool call.\n[agent-hook stop]: rule=stop-hook.rule_1_3\n",
    );
  });

  test("codex suppresses the block without writing hook output", () => {
    capture();
    const code = emitStopBlock("codex", verdict);
    process.stdout.write = realOut;
    process.stderr.write = realErr;

    expect(code).toBe(0);
    expect(outChunks.join("")).toBe("");
    expect(errChunks.join("")).toBe("");
  });

  test("opencode suppresses the block without writing hook output", () => {
    capture();
    const code = emitStopBlock("opencode", verdict);
    process.stdout.write = realOut;
    process.stderr.write = realErr;

    expect(code).toBe(0);
    expect(outChunks.join("")).toBe("");
    expect(errChunks.join("")).toBe("");
  });

  test("antigravity emits continue decision JSON on stdout, exit 0, nothing on stderr", () => {
    capture();
    const code = emitStopBlock("antigravity", verdict);
    process.stdout.write = realOut;
    process.stderr.write = realErr;

    expect(code).toBe(0);
    expect(errChunks.join("")).toBe("");
    const payload = JSON.parse(outChunks.join("").trim()) as {
      decision?: string;
      reason?: string;
    };
    expect(payload.decision).toBe("continue");
    expect(payload.reason).toContain("Run `harn agents status` as your last tool call.");
    expect(payload.reason).toContain("[agent-hook stop]: rule=stop-hook.rule_1_3");
  });

  test("cursor message leads with the remediation marker so the Stop verdict can see its own turn", () => {
    capture();
    emitStopBlock("cursor", verdict);
    process.stdout.write = realOut;
    process.stderr.write = realErr;

    const payload = JSON.parse(outChunks.join("").trim()) as { followup_message?: string };
    const message = payload.followup_message ?? "";
    // Leading, not trailing: prompt_text is clamped when recorded, so a marker
    // at the end could be truncated off a long reason.
    expect(message.startsWith(STOP_REMEDIATION_MARKER)).toBe(true);
    // Both commands named: Cursor opens a NEW turn per followup, so a message
    // that repairs the whole ritual ends the chain in one pass.
    expect(message).toContain("agents set-task");
    expect(message).toContain("agents status");
    // The rule id is not in the lines a person reads, only on the last line.
    const lines = message.split("\n");
    expect(lines[0]).toBe(`${STOP_REMEDIATION_MARKER}]`);
    expect(lines.slice(0, -1).join("\n")).not.toContain("stop-hook.");
    expect(lines.at(-1)).toBe(`[agent-hook stop]: rule=${verdict.rule}`);
  });

  test("cursor remediation adds --end-turn only for an opted-in host", () => {
    const root = mkdtempSync(join(tmpdir(), "harnery-stop-output-"));
    mkdirSync(join(root, ".harnery"), { recursive: true });
    try {
      capture();
      writeFileSync(
        join(root, ".harnery", "config.jsonc"),
        `{ "binName": "acme", "agents": { "requireGitFinalization": false } }`,
      );
      emitStopBlock("cursor", verdict, root);
      const ordinary = JSON.parse(outChunks.join("").trim()) as { followup_message?: string };
      expect(ordinary.followup_message).toContain("acme agents status");
      expect(ordinary.followup_message).not.toContain("status --end-turn");

      capture();
      writeFileSync(
        join(root, ".harnery", "config.jsonc"),
        `{ "binName": "acme", "agents": { "requireGitFinalization": true } }`,
      );
      emitStopBlock("cursor", verdict, root);
      const guarded = JSON.parse(outChunks.join("").trim()) as { followup_message?: string };
      expect(guarded.followup_message).toContain("acme agents status --end-turn");
    } finally {
      process.stdout.write = realOut;
      process.stderr.write = realErr;
      removeDir(root);
    }
  });

  test("claude-code message carries no remediation marker (exit 2 continues the same turn)", () => {
    capture();
    emitStopBlock("claude-code", verdict);
    process.stdout.write = realOut;
    process.stderr.write = realErr;

    expect(errChunks.join("")).not.toContain(STOP_REMEDIATION_MARKER);
  });

  test("cursor falls back to a generic message when reason is absent", () => {
    capture();
    const code = emitStopBlock("cursor", { rule: "stop-hook.rule_3_3" });
    process.stdout.write = realOut;
    process.stderr.write = realErr;

    expect(code).toBe(0);
    const payload = JSON.parse(outChunks.join("").trim()) as { followup_message?: string };
    expect((payload.followup_message ?? "").length).toBeGreaterThan(0);
  });
});

describe("emitStopCapNotice", () => {
  test("Claude Code gets a systemMessage JSON line; other adapters print nothing", async () => {
    const { emitStopCapNotice } = await import("./output.ts");
    const writes: string[] = [];
    const original = process.stdout.write.bind(process.stdout);
    process.stdout.write = ((s: string | Uint8Array) => {
      writes.push(String(s));
      return true;
    }) as typeof process.stdout.write;
    try {
      expect(emitStopCapNotice("claude-code", "turn ended unfinished")).toBe(0);
      expect(emitStopCapNotice("cursor", "x")).toBe(0);
      expect(emitStopCapNotice("codex", "x")).toBe(0);
    } finally {
      process.stdout.write = original;
    }
    expect(writes).toEqual([`${JSON.stringify({ systemMessage: "turn ended unfinished" })}\n`]);
  });
});
