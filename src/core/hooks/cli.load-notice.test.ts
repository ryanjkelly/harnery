import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { removeDir } from "../../../tests/helpers/remove-dir.ts";
import { initializeEventLedgerV3 } from "../events/v3/bootstrap.ts";
import { sha256V3 } from "../events/v3/canonical.ts";
import { AGENT_LOAD_SCHEMA_VERSION } from "../resources/agent-load.ts";
import { writePrivateJsonAtomic } from "../storage/atomic-json.ts";
import { agentLoadPath } from "./load-notice.ts";

const HOOK = resolve(import.meta.dir, "cli.ts");
const SESSION = "11111111-2222-4333-8444-555555555555";
const TEXT = "Processor load: you have 2 heavy jobs running.";
const roots: string[] = [];

setDefaultTimeout(120_000);
afterEach(() => {
  for (const root of roots.splice(0)) removeDir(root, 30_000);
});

function project() {
  const root = mkdtempSync(join(tmpdir(), "harn-hook-load-"));
  roots.push(root);
  mkdirSync(join(root, ".harnery", "active"), { recursive: true });
  mkdirSync(join(root, ".harnery", "pid-map"), { recursive: true });
  writeFileSync(join(root, ".harnery", ".lock"), "");
  spawnSync("git", ["init", "-q"], { cwd: root, stdio: "ignore" });
  initializeEventLedgerV3({
    coordRoot: root,
    harneryBuild: "fixture",
    hostBuild: "fixture-host",
    configDigest: sha256V3("config"),
    approvalRecordId: "fixture-initial",
  });
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (!/^(CLAUDE|CURSOR|CODEX|ANTIGRAVITY|OPENCODE|T3CODE|HARNERY)_/.test(key)) env[key] = value;
  }
  env.HARNERY_COORD_ROOT_OVERRIDE = root;
  const publish = (id: string) =>
    writePrivateJsonAtomic(agentLoadPath(root), {
      schema_version: AGENT_LOAD_SCHEMA_VERSION,
      published_at: new Date().toISOString(),
      processors: null,
      sessions: [
        {
          instance_id: SESSION,
          name: "Builder",
          heavy_jobs: [],
          notice: {
            id,
            kind: "notice",
            issued_at: new Date().toISOString(),
            text: TEXT,
            subagent_text: TEXT,
          },
          episode: null,
        },
      ],
      seen_receipts: [],
    });
  const hook = (adapter: string, event: string, payload: Record<string, unknown>) => {
    // The record is fresh for each call, as it is beside a running observer.
    const result = spawnSync(process.execPath, [HOOK, event, "--adapter", adapter], {
      input: JSON.stringify({
        session_id: SESSION,
        conversation_id: SESSION,
        conversationId: SESSION,
        workspacePaths: [root],
        cwd: root,
        ...payload,
      }),
      cwd: root,
      encoding: "utf8",
      env,
    });
    expect({ status: result.status, stderr: result.status ? result.stderr : "" }).toEqual({
      status: 0,
      stderr: "",
    });
    return result.stdout;
  };
  return { publish, hook };
}

const TOOL = {
  tool_name: "Bash",
  tool_use_id: "call-1",
  tool_input: { command: "ls" },
  tool_response: { stdout: "" },
};

for (const [adapter, read] of [
  ["claude-code", (out: string) => JSON.parse(out).hookSpecificOutput.additionalContext],
  ["codex", (out: string) => JSON.parse(out).hookSpecificOutput.additionalContext],
  ["opencode", (out: string) => JSON.parse(out).hookSpecificOutput.additionalContext],
  ["cursor", (out: string) => JSON.parse(out).additional_context],
] as const) {
  test(`${adapter} gets the notice with a tool result, once`, () => {
    const { publish, hook } = project();
    hook(adapter, "session-start", {});
    publish("notice-1");
    const first = hook(adapter, "post-tool-use", TOOL);
    expect(read(first)).toBe(TEXT);
    publish("notice-1");
    expect(hook(adapter, "post-tool-use", TOOL)).not.toContain(TEXT);
  });
}

test("antigravity gets the notice before its next model call, not with a tool result", () => {
  const { publish, hook } = project();
  hook("antigravity", "session-start", { hookEventName: "SessionStart" });
  publish("notice-1");
  const tool = hook("antigravity", "post-tool-use", {
    hookEventName: "PostToolUse",
    toolCall: { name: "run_command", args: { CommandLine: "ls" } },
  });
  expect(tool).not.toContain(TEXT);
  publish("notice-1");
  const next = { hookEventName: "PreInvocation", invocationNum: 2, lastUserInput: "go" };
  expect(
    JSON.parse(hook("antigravity", "user-prompt-submit", next)).injectSteps[0].systemMessage
      .systemMessage,
  ).toBe(TEXT);
  publish("notice-1");
  expect(hook("antigravity", "user-prompt-submit", next)).not.toContain(TEXT);
});
