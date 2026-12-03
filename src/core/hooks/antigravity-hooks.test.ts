import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { removeDir } from "../../../tests/helpers/remove-dir.ts";
import { resolveOwnerBySessionEnvDetailed } from "../agents/coord-client.ts";
import { recordLiveTaskChangeV3 } from "../agents/live-authority-v3.ts";
import { sha256V3 } from "../events/v3/canonical.ts";
import { eventV3Paths, initializeEventLedgerV3 } from "../events/v3/index.ts";
import { readHookProducerStateV3 } from "../events/v3/producers/recorder.ts";
import { readLedgerV3 } from "../events/v3/reader.ts";

const HARNERY_DIR = resolve(import.meta.dir, "../../..");
const AGENT_HOOK = join(HARNERY_DIR, "bin", "agent-hook");
const AGENT_HOOK_TS = join(HARNERY_DIR, "src", "core", "hooks", "cli.ts");
const roots: string[] = [];

setDefaultTimeout(process.platform === "win32" ? 90_000 : 20_000);

afterEach(() => {
  for (const root of roots.splice(0)) removeDir(root, 30_000);
});

function fixtureRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "harnery-antigravity-hooks-"));
  roots.push(root);
  mkdirSync(join(root, ".harnery"), { recursive: true });
  mkdirSync(join(root, ".agents"), { recursive: true });
  writeFileSync(join(root, ".harnery", "config.jsonc"), '{ "binName": "acme" }\n', "utf8");
  initializeEventLedgerV3({
    coordRoot: root,
    harneryBuild: "test-harnery",
    hostBuild: "test-host",
    configDigest: sha256V3("{}"),
    approvalRecordId: "test-approval",
  });
  return root;
}

function runAntigravityHook(
  subcommand: string,
  payload: Record<string, unknown>,
  cwd: string,
  extraEnv: Record<string, string> = {},
): { stdout: string; stderr: string; status: number | null; json: Record<string, unknown> } {
  const env = { ...process.env };
  for (const key of [
    "HARNERY_AGENT_COORD_SESSION_ID",
    "CLAUDE_CODE_SESSION_ID",
    "CURSOR_SESSION_ID",
    "CURSOR_CONVERSATION_ID",
    "CODEX_SESSION_ID",
    "CODEX_THREAD_ID",
    "ANTIGRAVITY_CONVERSATION_ID",
    "HARNERY_AGENT_COORD_OWNER",
    "HARNERY_AGENT_COORD_BRIDGE",
    "HARNERY_ADMISSION_SKIP",
    "HARNERY_ADMISSION_HELD",
    "HARNERY_COORD_ROOT_OVERRIDE",
    "T3CODE_THREAD_ID",
  ]) {
    delete env[key];
  }
  const native = process.platform === "win32";
  const result = spawnSync(
    native ? process.execPath : "bash",
    [native ? AGENT_HOOK_TS : AGENT_HOOK, subcommand, "--adapter", "antigravity"],
    {
      input: JSON.stringify(payload),
      cwd,
      encoding: "utf8",
      env: { ...env, HARNERY_PRESENCE: "0", ...extraEnv },
    },
  );
  const stdout = result.stdout ?? "";
  const parsed = JSON.parse(stdout.trim()) as Record<string, unknown>;
  return { stdout, stderr: result.stderr ?? "", status: result.status, json: parsed };
}

describe("agent-hook --adapter antigravity end-to-end", () => {
  test("resolves project root from .agents/, gates mid-turn PreInvocation, records tool failures, and emits valid JSON on every hook", () => {
    const root = fixtureRoot();
    const agentsDir = join(root, ".agents");
    const convId = "ag-conv-lifecycle-1";
    const common = {
      conversationId: convId,
      workspacePaths: [root],
      cwd: root,
      modelName: "gemini-4-neon",
    };

    const start = runAntigravityHook(
      "session-start",
      { ...common, hookEventName: "SessionStart" },
      agentsDir,
    );
    expect(start.status).toBe(0);
    // SessionStart either injects systemMessage steps or returns `{}`.
    if ("injectSteps" in start.json) {
      expect(Array.isArray(start.json.injectSteps)).toBe(true);
    } else {
      expect(start.json).toEqual({});
    }

    // First PreInvocation of Turn 1: proto3 omits default value 0 on the wire.
    const firstPreInv = runAntigravityHook(
      "user-prompt-submit",
      {
        ...common,
        hookEventName: "PreInvocation",
        lastUserInput: "Run the unit tests",
      },
      agentsDir,
    );
    expect(firstPreInv.status).toBe(0);

    // Mid-turn PreInvocation calls (0-based: invocationNum 1 for the 2nd model
    // call, 2 for the 3rd) must be skipped cleanly while Turn 1 is still open.
    for (const invNum of [1, 2]) {
      const midTurnPreInv = runAntigravityHook(
        "user-prompt-submit",
        {
          ...common,
          hookEventName: "PreInvocation",
          invocationNum: invNum,
          lastUserInput: "Run the unit tests",
        },
        agentsDir,
      );
      expect(midTurnPreInv.status).toBe(0);
      expect(midTurnPreInv.json).toEqual({});
    }

    // Session-env owner resolution must match the live Antigravity V3 producer
    // when ANTIGRAVITY_CONVERSATION_ID is exported into a run_command shell.
    const savedEnv = new Map<string, string | undefined>();
    for (const key of [
      "HARNERY_AGENT_COORD_SESSION_ID",
      "HARNERY_AGENT_COORD_PLATFORM",
      "CLAUDE_CODE_SESSION_ID",
      "CURSOR_SESSION_ID",
      "CURSOR_CONVERSATION_ID",
      "CODEX_SESSION_ID",
      "CODEX_THREAD_ID",
      "OPENCODE_SESSION_ID",
      "ANTIGRAVITY_CONVERSATION_ID",
    ]) {
      savedEnv.set(key, process.env[key]);
      delete process.env[key];
    }
    try {
      process.env.ANTIGRAVITY_CONVERSATION_ID = convId;
      expect(resolveOwnerBySessionEnvDetailed(root)).toEqual({
        owner: convId,
        adapters: ["antigravity"],
      });
    } finally {
      for (const [key, val] of savedEnv) {
        if (val === undefined) delete process.env[key];
        else process.env[key] = val;
      }
    }

    const preTool = runAntigravityHook(
      "pre-tool-use",
      {
        ...common,
        hookEventName: "PreToolUse",
        stepIdx: 2,
        toolCall: { id: "tc-1", name: "run_command", args: { CommandLine: "echo ok" } },
      },
      agentsDir,
    );
    expect(preTool.status).toBe(0);
    expect(preTool.json).toEqual({ decision: "allow" });

    const postToolFail = runAntigravityHook(
      "post-tool-use",
      {
        ...common,
        hookEventName: "PostToolUse",
        stepIdx: 2,
        toolCall: { id: "tc-1", name: "run_command", args: { CommandLine: "echo ok" } },
        error: "exit status 1",
      },
      agentsDir,
    );
    expect(postToolFail.status).toBe(0);
    expect(postToolFail.json).toEqual({});

    // Without a declared task, Stop enforces rule_3_3 via Antigravity's native
    // `{ decision: "continue", reason }` channel.
    const stop = runAntigravityHook(
      "stop",
      {
        ...common,
        hookEventName: "Stop",
        executionNum: 0,
        terminationReason: "NO_TOOL_CALL",
        fullyIdle: true,
        continuationActive: false,
      },
      agentsDir,
    );
    expect(stop.status).toBe(0);
    expect(stop.json.decision).toBe("continue");
    expect(String(stop.json.reason ?? "")).toContain("rule=stop-hook.rule_3_3");

    // Once a task is declared, a Stop while background tasks are still running
    // (fullyIdle: false) defers status/box/Git checks so the agent can yield
    // and wait for completion notifications instead of bouncing.
    recordLiveTaskChangeV3({
      coordRoot: root,
      owner: convId,
      nativeSessionId: convId,
      adapter: "antigravity",
      task: "Run the unit tests",
    });
    const stopDeferred = runAntigravityHook(
      "stop",
      {
        ...common,
        hookEventName: "Stop",
        executionNum: 1,
        terminationReason: "NO_TOOL_CALL",
        fullyIdle: false,
        continuationActive: true,
      },
      agentsDir,
    );
    expect(stopDeferred.status).toBe(0);
    expect(stopDeferred.json).toEqual({ decision: "allow" });

    // Next turn's PreInvocation (omitted/0 invocationNum) opens Turn 2 after Stop closed Turn 1.
    const secondTurnPreInv = runAntigravityHook(
      "user-prompt-submit",
      {
        ...common,
        hookEventName: "PreInvocation",
        invocationNum: 0,
        lastUserInput: "Now check status",
      },
      agentsDir,
    );
    expect(secondTurnPreInv.status).toBe(0);

    // A fresh user prompt after an interrupted turn (no Stop fired; invocationNum
    // resets to 0/omitted) still opens a new turn cleanly.
    const interruptedNextTurn = runAntigravityHook(
      "user-prompt-submit",
      {
        ...common,
        hookEventName: "PreInvocation",
        lastUserInput: "Actually do something else",
      },
      agentsDir,
    );
    expect(interruptedNextTurn.status).toBe(0);

    const producerState = readHookProducerStateV3(root, "antigravity", convId);
    expect(producerState?.adapter).toBe("antigravity");
    expect(producerState?.current_turn_id).toBeDefined();

    const events = readLedgerV3(root).events.map((row) => row.event);
    const types = events.map((e) => e.event_type);
    expect(types.filter((t) => t === "session.started")).toHaveLength(1);
    // Exactly three turns started (mid-turn PreInvocation #1 and #2 did not open duplicate turns).
    expect(types.filter((t) => t === "turn.started")).toHaveLength(3);
    expect(types.filter((t) => t === "turn.completed")).toHaveLength(1);
    expect(types.filter((t) => t === "tool.requested")).toHaveLength(1);
    const toolDone = events.find((e) => e.event_type === "tool.completed");
    expect(toolDone).toBeDefined();
    expect((toolDone?.payload as { outcome?: string })?.outcome).toBe("failed");
  });

  test("records per-turn usage and context fill from transcript.jsonl PLANNER_RESPONSE rows without leaking paths or text", () => {
    const root = fixtureRoot();
    const agentsDir = join(root, ".agents");
    const convId = "ag-conv-telemetry-1";
    const transcript = join(root, "ag-transcript.jsonl");
    const common = {
      conversationId: convId,
      workspacePaths: [root],
      cwd: root,
      modelName: "gemini-4-neon-high",
      transcriptPath: transcript,
    };

    expect(
      runAntigravityHook("session-start", { ...common, hookEventName: "SessionStart" }, agentsDir)
        .status,
    ).toBe(0);
    expect(
      runAntigravityHook(
        "user-prompt-submit",
        { ...common, hookEventName: "PreInvocation", lastUserInput: "Check telemetry" },
        agentsDir,
      ).status,
    ).toBe(0);

    const nowSec = new Date(Math.floor(Date.now() / 1000) * 1000)
      .toISOString()
      .replace(".000Z", "Z");
    writeFileSync(
      transcript,
      `${[
        {
          step_index: 0,
          source: "USER_EXPLICIT",
          type: "USER_INPUT",
          status: "DONE",
          created_at: nowSec,
          content: "PRIVATE_PROMPT_BODY",
        },
        {
          step_index: 1,
          source: "MODEL",
          type: "PLANNER_RESPONSE",
          status: "DONE",
          created_at: nowSec,
          model: "gemini-4-neon-high",
          input_tokens: 10_000,
          cache_read_tokens: 20_000,
          output_tokens: 300,
          thinking: "PRIVATE_THINKING_BODY",
        },
        {
          step_index: 3,
          source: "MODEL",
          type: "PLANNER_RESPONSE",
          status: "DONE",
          created_at: nowSec,
          model: "gemini-4-neon-high",
          input_tokens: 2_500,
          cache_read_tokens: 30_000,
          output_tokens: 450,
          content: "PRIVATE_REPLY_BODY",
        },
      ]
        .map((row) => JSON.stringify(row))
        .join("\n")}\n`,
      "utf8",
    );

    const stop = runAntigravityHook(
      "stop",
      {
        ...common,
        hookEventName: "Stop",
        executionNum: 0,
        terminationReason: "NO_TOOL_CALL",
        fullyIdle: true,
        continuationActive: false,
      },
      agentsDir,
    );
    expect(stop.status).toBe(0);
    expect(stop.json).toEqual({ decision: "allow" });

    const events = readLedgerV3(root).events.map((row) => row.event);
    const turnDone = events.find((e) => e.event_type === "turn.completed");
    expect(turnDone?.event_type === "turn.completed" && turnDone.payload.usage).toEqual({
      state: "observed",
      value: {
        input_tokens: 12_500,
        cache_read_tokens: 50_000,
        output_tokens: 750,
        method: "antigravity_transcript_planner_response",
      },
      attestation: "derived",
      confidence: "exact",
    });

    const ctxObs = events.find((e) => e.event_type === "context.observed");
    expect(ctxObs?.event_type === "context.observed" && ctxObs.payload.measurement).toEqual({
      state: "observed",
      value: {
        used_tokens: 32_500,
        limit_tokens: 1_048_576,
        remaining_tokens: 1_016_076,
        measured_at: new Date(nowSec).toISOString(),
        method: "antigravity_transcript_usage_model_capability",
      },
      attestation: "inferred",
      confidence: "high",
    });

    const ledgerText = readFileSync(eventV3Paths(root).active, "utf8");
    expect(ledgerText).not.toContain(transcript);
    expect(ledgerText).not.toContain("PRIVATE_PROMPT_BODY");
    expect(ledgerText).not.toContain("PRIVATE_THINKING_BODY");
    expect(ledgerText).not.toContain("PRIVATE_REPLY_BODY");
  });

  test("recovers mid-flight when SessionStart was missed and still skips non-zero mid-turn PreInvocation", () => {
    const root = fixtureRoot();
    const agentsDir = join(root, ".agents");
    const convId = "ag-conv-recovery-1";
    const common = {
      conversationId: convId,
      workspacePaths: [root],
      cwd: root,
      modelName: "gemini-4-neon-high",
    };

    // Even with no prior SessionStart or open turn state, a mid-turn
    // PreInvocation (invocationNum > 0) must be skipped cleanly without
    // injecting context.
    const skippedMidTurn = runAntigravityHook(
      "user-prompt-submit",
      {
        ...common,
        hookEventName: "PreInvocation",
        invocationNum: 1,
        lastUserInput: "Mid-turn continuation",
      },
      agentsDir,
    );
    expect(skippedMidTurn.status).toBe(0);
    expect(skippedMidTurn.json).toEqual({});

    // A fresh turn-start PreInvocation (invocationNum omitted / 0) recovers
    // the session mid-flight via turnRecovery without dropping into
    // missing_session_start.
    const recovered = runAntigravityHook(
      "user-prompt-submit",
      {
        ...common,
        hookEventName: "PreInvocation",
        lastUserInput: "Recover this session",
      },
      agentsDir,
    );
    expect(recovered.status).toBe(0);

    const producerState = readHookProducerStateV3(root, "antigravity", convId);
    expect(producerState?.adapter).toBe("antigravity");
    expect(producerState?.current_turn_id).toBeDefined();

    const events = readLedgerV3(root).events.map((row) => row.event);
    expect(events.filter((e) => e.event_type === "session.started")).toHaveLength(1);
    expect(events.filter((e) => e.event_type === "turn.started")).toHaveLength(1);
  });
});
