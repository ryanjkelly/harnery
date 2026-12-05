import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CliReply, RawRun } from "../../lib/agent-launch/index.ts";
import {
  createSemanticAdapters,
  parseSemanticHarnessOutput,
  semanticReaderEnv,
  semanticReplyFailure,
} from "./adapters.ts";

const FIXTURES = join(import.meta.dir, "../../../tests/fixtures/semantic");

describe("semantic harness usage parsing", () => {
  test("reads Claude native usage and model attestation without treating estimated cost as native", () => {
    const parsed = parseSemanticHarnessOutput(
      "claude-code",
      readFileSync(join(FIXTURES, "claude-result.json"), "utf8"),
    );

    expect(JSON.parse(parsed.text)).toEqual({ schema_version: 2, fixture: true });
    expect(parsed.executedModelId).toBe("claude-haiku-4-5-20251001");
    expect(parsed.usage).toEqual({
      schema_version: 1,
      source: "native",
      scope: "harness-call",
      tokens: {
        input_tokens: { value: 41, provenance: "native" },
        cached_input_tokens: { value: 3400, provenance: "native" },
        cache_creation_input_tokens: { value: 1200, provenance: "native" },
        output_tokens: { value: 87, provenance: "native" },
      },
    });
    expect(JSON.stringify(parsed.usage)).not.toContain("cost");
  });

  test("reads Codex JSONL usage while retaining the structured final response", () => {
    const finalResponse = '{"schema_version":2,"fixture":"from-output-file"}';
    const parsed = parseSemanticHarnessOutput(
      "codex",
      readFileSync(join(FIXTURES, "codex-events.jsonl"), "utf8"),
      finalResponse,
    );

    expect(parsed.text).toBe(finalResponse);
    expect(parsed.executedModelId).toBeUndefined();
    expect(parsed.usage).toMatchObject({
      source: "native",
      tokens: {
        input_tokens: { value: 5100, provenance: "native" },
        cached_input_tokens: { value: 4096, provenance: "native" },
        cache_creation_input_tokens: { value: 512, provenance: "native" },
        output_tokens: { value: 233, provenance: "native" },
        reasoning_tokens: { value: 144, provenance: "native" },
      },
    });
  });

  test("reads Cursor terminal usage and the stream init model", () => {
    const parsed = parseSemanticHarnessOutput(
      "cursor",
      readFileSync(join(FIXTURES, "cursor-events.jsonl"), "utf8"),
    );

    expect(parsed.text).toBe('{"schema_version":2,"fixture":true}');
    expect(parsed.executedModelId).toBe("Composer 2.5");
    expect(parsed.usage).toMatchObject({
      source: "native",
      tokens: {
        input_tokens: { value: 73, provenance: "native" },
        cached_input_tokens: { value: 2048, provenance: "native" },
        cache_creation_input_tokens: { value: 1024, provenance: "native" },
        output_tokens: { value: 29, provenance: "native" },
      },
    });
  });

  test("reads Antigravity structured_output and native usage including thinking and cache_read tokens", () => {
    const parsed = parseSemanticHarnessOutput(
      "antigravity",
      readFileSync(join(FIXTURES, "antigravity-result.json"), "utf8"),
    );

    expect(JSON.parse(parsed.text)).toEqual({ schema_version: 2, fixture: true });
    expect(parsed.executedModelId).toBeUndefined();
    expect(parsed.usage).toMatchObject({
      source: "native",
      tokens: {
        input_tokens: { value: 10522, provenance: "native" },
        cached_input_tokens: { value: 8112, provenance: "native" },
        output_tokens: { value: 354, provenance: "native" },
        reasoning_tokens: { value: 329, provenance: "native" },
        total_tokens: { value: 10876, provenance: "native" },
      },
    });
  });
});

describe("semantic reader launch", () => {
  test("the reader environment carries no API key, secret or coordination identity", () => {
    const env = semanticReaderEnv({
      HOME: "/home/tester",
      PATH: "/usr/bin",
      ANTHROPIC_API_KEY: "k",
      OPENAI_API_KEY: "k",
      GEMINI_API_KEY: "k",
      CURSOR_API_KEY: "k",
      GITHUB_TOKEN: "t",
      HARNERY_AGENT_NAME: "agent-Parent",
      CLAUDECODE: "1",
      CODEX_THREAD_ID: "thread",
      ANTIGRAVITY_CONVERSATION_ID: "conv",
      CLAUDE_CONFIG_DIR: "/home/tester/.claude-second",
    });
    expect(env).toEqual({
      HOME: "/home/tester",
      PATH: "/usr/bin",
      CLAUDE_CONFIG_DIR: "/home/tester/.claude-second",
      ENABLE_CLAUDEAI_MCP_SERVERS: "false",
      HARNERY_WORKFLOW_CHILD: "1",
    });
  });

  const raw = (over: Partial<RawRun> = {}): RawRun => ({
    stdout: "",
    stderr: "",
    exitCode: 0,
    timedOut: false,
    durationMs: 1,
    ...over,
  });
  const limitReply: CliReply = {
    ok: false,
    text: "",
    error: "codex hit a usage limit: usage limit reached",
    limit: { summary: "usage limit reached", resetsAt: null, resetEstimated: true },
  };

  test("a clean exit whose JSON reply quotes limit wording is an answer", () => {
    const answer = '{"schema_version":2,"meaning":"the agent said usage limit reached"}';
    expect(
      semanticReplyFailure("codex", raw({ outputFileText: answer }), limitReply),
    ).toBeUndefined();
  });

  test("a clean exit whose reply is only a limit notice is a failure", () => {
    expect(
      semanticReplyFailure("codex", raw({ outputFileText: "usage limit reached" }), limitReply),
    ).toContain("usage limit");
  });

  test("a failed reply keeps the profile's error", () => {
    expect(
      semanticReplyFailure("claude-code", raw({ exitCode: 1 }), {
        ok: false,
        text: "",
        error: "claude exited 1: not logged in",
      }),
    ).toBe("claude exited 1: not logged in");
  });

  test("Antigravity's envelope parses after a notice line", () => {
    const parsed = parseSemanticHarnessOutput(
      "antigravity",
      'error: a notice ahead of the envelope\n{"status":"SUCCESS","structured_output":{"ok":true}}',
    );
    expect(JSON.parse(parsed.text)).toEqual({ ok: true });
  });
});

describe("semantic reader process", () => {
  let dir: string;
  let savedPath: string | undefined;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "semantic-adapter-"));
    savedPath = process.env.PATH;
    process.env.PATH = `${dir}:/usr/bin:/bin`;
  });

  afterEach(() => {
    process.env.PATH = savedPath;
    rmSync(dir, { recursive: true, force: true });
  });

  function fakeBin(name: string, body: string): void {
    writeFileSync(join(dir, name), `#!/bin/sh\n${body}\n`);
    chmodSync(join(dir, name), 0o755);
  }

  test("a timeout stops the reader and everything it started", async () => {
    const marker = join(dir, "grandchild-ran");
    fakeBin("claude", `(sleep 2; touch "${marker}") &\nsleep 30`);
    const started = Date.now();
    const result = await createSemanticAdapters()["claude-code"].invoke("p", 300);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason_code).toBe("model_unavailable");
    expect(Date.now() - started).toBeLessThan(10_000);
    await Bun.sleep(2_500);
    expect(() => readFileSync(marker)).toThrow();
  }, 20_000);

  test("Antigravity answers after a notice line on stdout", async () => {
    fakeBin(
      "agy",
      `echo "error: a notice ahead of the envelope"\necho '{"status":"SUCCESS","structured_output":{"schema_version":2}}'`,
    );
    const result = await createSemanticAdapters().antigravity.invoke("p", 5_000);
    expect(result.ok).toBe(true);
    if (result.ok) expect(JSON.parse(result.text)).toEqual({ schema_version: 2 });
  });

  test("a reader that reports a sign-in failure is authentication_unavailable", async () => {
    fakeBin("claude", `echo "Not logged in: please run /login" >&2\nexit 1`);
    const result = await createSemanticAdapters()["claude-code"].invoke("p", 5_000);
    expect(result).toMatchObject({ ok: false, reason_code: "authentication_unavailable" });
  });
});
