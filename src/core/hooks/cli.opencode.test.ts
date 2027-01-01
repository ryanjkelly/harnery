import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { removeDir } from "../../../tests/helpers/remove-dir.ts";
import { readLiveCoordinationRow } from "../agents/state/live-coordination-view.ts";
import { readOpenWork } from "../agents/state/open-work.ts";
import { readContextState } from "../context/index.ts";
import { initializeEventLedgerV3 } from "../events/v3/bootstrap.ts";
import { sha256V3 } from "../events/v3/canonical.ts";
import { readLedgerV3 } from "../events/v3/reader.ts";
import { STOP_CHECK_SCHEMA } from "./stop-check.ts";

const HARNERY_DIR = resolve(import.meta.dir, "../../..");
const ENTRY = {
  hook: join(HARNERY_DIR, "src", "core", "hooks", "cli.ts"),
  harn: join(HARNERY_DIR, "src", "cli.ts"),
};
const SESSION = "ses_opencode";
const roots: string[] = [];

// Each scenario starts several processes against a durable ledger.
setDefaultTimeout(120_000);

afterEach(() => {
  for (const root of roots.splice(0)) removeDir(root, 30_000);
});

/** One OpenCode session driven through the real hook and CLI entry points. */
function openCode() {
  const root = mkdtempSync(join(tmpdir(), "harn-hook-opencode-"));
  roots.push(root);
  mkdirSync(join(root, ".harnery", "active"), { recursive: true });
  mkdirSync(join(root, ".harnery", "pid-map"), { recursive: true });
  writeFileSync(join(root, ".harnery", ".lock"), "");
  symlinkSync(HARNERY_DIR, join(root, "harnery"));
  const git = (...args: string[]) => spawnSync("git", args, { cwd: root, stdio: "ignore" });
  git("init", "-q");
  git("config", "user.email", "test@example.com");
  git("config", "user.name", "Test");
  writeFileSync(join(root, "seed.txt"), "seed\n");
  git("add", "seed.txt");
  git("commit", "-qm", "seed");

  const epoch = {
    coordRoot: root,
    harneryBuild: "fixture",
    hostBuild: "fixture-host",
    configDigest: sha256V3("config"),
    approvalRecordId: "fixture-initial",
  };
  initializeEventLedgerV3(epoch);

  const env: NodeJS.ProcessEnv = { ...process.env, HARNERY_COORD_ROOT_OVERRIDE: root };
  for (const key of Object.keys(env)) {
    if (
      /^(CLAUDE|CURSOR|CODEX|ANTIGRAVITY|OPENCODE|T3CODE)_/.test(key) ||
      (/^HARNERY_/.test(key) && key !== "HARNERY_COORD_ROOT_OVERRIDE")
    ) {
      delete env[key];
    }
  }
  const spawn = (entry: string, args: string[], input: string, extra: NodeJS.ProcessEnv = {}) => {
    const result = spawnSync(process.execPath, [entry, ...args], {
      input,
      cwd: root,
      encoding: "utf8",
      env: { ...env, ...extra },
    });
    expect({ args, status: result.status, stderr: result.status ? result.stderr : "" }).toEqual({
      args,
      status: 0,
      stderr: "",
    });
    return result.stdout;
  };
  const hook = (
    event: string,
    payload: Record<string, unknown> = {},
    extra: NodeJS.ProcessEnv = {},
  ) =>
    spawn(
      ENTRY.hook,
      [event, "--adapter", "opencode"],
      JSON.stringify({ session_id: SESSION, cwd: root, ...payload }),
      extra,
    );
  return {
    root,
    hook,
    /** A command the agent runs in its own shell. */
    harn: (...args: string[]) =>
      spawn(ENTRY.harn, args, "", { HARNERY_AGENT_COORD_SESSION_ID: SESSION }),
    /** Replace the epoch and carry nothing over, as a runtime refresh does. */
    replace: () =>
      expect(
        initializeEventLedgerV3({
          ...epoch,
          approvalRecordId: "fixture-replacement",
          replacement: { kind: "approved", command: "initialize_force_new_epoch" },
        }).archived_epoch,
      ).toBeDefined(),
    row: () => readLiveCoordinationRow(root, SESSION),
    types: (pattern: RegExp) =>
      readLedgerV3(root)
        .events.map(({ event }) => event.event_type)
        .filter((type) => pattern.test(type)),
  };
}

describe("OpenCode across an epoch replacement", () => {
  test("task, claims and lifecycle survive, and the agent's own commands keep working", () => {
    const s = openCode();
    s.hook("session-start", { source: "startup" });
    s.hook("user-prompt-submit", { prompt: "go", turn_id: "msg-1" });
    s.harn("agents", "set-task", "Repair the importer");
    const edit = {
      tool_name: "Edit",
      tool_use_id: "call-1",
      tool_input: { file_path: join(s.root, "seed.txt"), old_string: "seed", new_string: "grown" },
    };
    s.hook("pre-tool-use", edit);
    s.harn("agents", "lifecycle", "blocked", "--reason", "waiting for a fixture");
    const before = s.row();
    expect(before).toMatchObject({ task: "Repair the importer", task_state: "blocked" });
    expect(before?.files_touched).toHaveLength(1);

    s.replace();
    // The tool that was running when the epoch changed reports its result.
    s.hook("post-tool-use", { ...edit, tool_response: "ok" });
    const after = s.row();
    expect(after).toMatchObject({
      name: before?.name,
      task: "Repair the importer",
      task_state: "blocked",
      files_touched: before?.files_touched,
    });
    expect(after?.v3_generation_id).not.toBe(before?.v3_generation_id);

    s.harn("agents", "set-task", "Check the importer");
    expect(s.row()?.task).toBe("Check the importer");
    expect(s.harn("agents", "status")).toContain("Check the importer");
    s.hook("stop", { last_assistant_message: "Done." });
    expect(s.types(/^(session\.started|turn\..*)$/)).toEqual([
      "session.started",
      "turn.started",
      "turn.completed",
    ]);
  });

  test("the command that first runs after the change can declare its own task", () => {
    const s = openCode();
    s.hook("session-start", { source: "startup" });
    s.hook("user-prompt-submit", { prompt: "go", turn_id: "msg-1" });
    s.replace();
    const shell = { tool_name: "Shell", tool_use_id: "call-1" };
    s.hook("pre-tool-use", { ...shell, tool_input: { command: "harn agents set-task" } });
    s.harn("agents", "set-task", "First after the change");
    expect(s.harn("agents", "status")).toContain("First after the change");
    s.hook("post-tool-use", { ...shell, tool_response: "ok" });
    s.hook("stop", { last_assistant_message: "Done." });
    expect(s.types(/^session\.started$/)).toEqual(["session.started"]);
    expect(s.row()?.task).toBe("First after the change");
  });
});

describe("OpenCode prompts that waited in the inbox", () => {
  test("delivery opens the queued prompt's turn without repeating its prompt effects", () => {
    const s = openCode();
    s.hook("session-start", { source: "startup" });
    s.hook("user-prompt-submit", { prompt: "first", turn_id: "msg-1" });
    s.hook("user-prompt-submit", { prompt: "second", turn_id: "msg-2" });
    s.hook("stop", { last_assistant_message: "First answer." });
    expect(readOpenWork(s.root, SESSION)).toBeNull();

    expect(s.hook("prompt-delivered", { prompt: "second", turn_id: "msg-2" })).toBe("");
    s.hook("stop", { last_assistant_message: "Second answer." });
    expect(s.types(/^turn\./)).toEqual([
      "turn.started",
      "turn.completed",
      "turn.started",
      "turn.completed",
    ]);

    // A report that arrives after the turn ended must not mark it as running.
    expect(s.hook("prompt-delivered", { prompt: "second", turn_id: "msg-2" })).toBe("");
    expect(readOpenWork(s.root, SESSION)).toBeNull();
    expect(s.types(/^turn\./)).toHaveLength(4);
  });
});

describe("OpenCode compaction", () => {
  const WINDOW = { used_tokens: 150_000, context_window_size: 200_000 };

  function compacting() {
    const s = openCode();
    s.hook("session-start", { source: "startup" });
    s.hook("user-prompt-submit", { prompt: "go", turn_id: "msg-1" });
    s.harn("agents", "set-task", "Repair the importer");
    const compact = (event: "pre-compact" | "post-compact", id: string) => {
      const stdout = s.hook(event, {
        trigger: "auto",
        compaction_id: id,
        ...(event === "pre-compact" ? { context_window: WINDOW } : {}),
      });
      return stdout ? JSON.parse(stdout).hookSpecificOutput : undefined;
    };
    return { ...s, compact, context: () => readContextState(s.root, SESSION) };
  }

  test("the briefing arrives inside the turn and completes only with its receipt", () => {
    const s = compacting();
    expect(s.compact("pre-compact", "cmp-1")).toBeUndefined();
    const briefing = s.compact("post-compact", "cmp-1");
    expect(briefing.additionalContext).toContain("Task: Repair the importer");
    expect(briefing.contextRecovery).toMatchObject({ session_id: SESSION, generation: 1 });
    expect(s.context()?.phase).toBe("checkpointed");
    // A repeated report offers the same briefing again until it is confirmed.
    expect(s.compact("post-compact", "cmp-1")).toEqual(briefing);

    const receipt = { context_recovery: briefing.contextRecovery };
    expect(s.hook("context-recovered", receipt)).toBe("");
    expect(s.context()?.phase).toBe("recovered");
    expect(s.compact("post-compact", "cmp-1")).toBeUndefined();
    expect(s.hook("user-prompt-submit", { prompt: "next", turn_id: "msg-2" })).not.toContain(
      "context continuity",
    );
    const started = readLedgerV3(s.root).events.find(
      ({ event }) => event.event_type === "context.compaction_started",
    );
    expect(started?.event.payload).toMatchObject({
      before: { state: "observed", value: { used_tokens: 150_000 }, attestation: "derived" },
    });
    expect(s.types(/^context\.compaction_completed$/).length).toBeGreaterThan(0);
    expect(s.types(/^turn\./)).toEqual(["turn.started"]);
  });

  test("an unconfirmed briefing returns at the next prompt, and an old receipt is refused", () => {
    const s = compacting();
    s.compact("pre-compact", "cmp-1");
    const first = s.compact("post-compact", "cmp-1");
    // The second compaction failed, and the third one finished.
    s.compact("pre-compact", "cmp-2");
    s.hook("context-recovered", { context_recovery: first.contextRecovery });
    expect(s.context()?.phase).toBe("checkpointed");
    s.harn("agents", "set-task", "Check the importer");
    s.compact("pre-compact", "cmp-3");
    const third = s.compact("post-compact", "cmp-3");
    expect(third.additionalContext).toContain("Task: Check the importer");
    for (const context_recovery of [undefined, "text", {}, first.contextRecovery]) {
      s.hook("context-recovered", { context_recovery });
    }
    expect(s.context()?.phase).toBe("checkpointed");
    expect(s.hook("user-prompt-submit", { prompt: "next", turn_id: "msg-2" })).toContain(
      "Task: Check the importer",
    );
    expect(s.context()?.phase).toBe("recovered");
  });

  test("context use reaches the turn's record, with a reason when the limit is unknown", () => {
    const s = compacting();
    s.hook("stop", { last_assistant_message: "Done.", context_window: WINDOW });
    s.hook("user-prompt-submit", { prompt: "next", turn_id: "msg-2" });
    s.hook("stop", { last_assistant_message: "Done.", context_window: { used_tokens: 9_000 } });
    const observed = readLedgerV3(s.root).events.flatMap(({ event }) =>
      event.event_type === "context.observed" ? [event] : [],
    );
    expect(observed[0]?.provenance).toMatchObject({ attestation: "derived", confidence: "high" });
    expect(observed.map((event) => event.payload.measurement)).toMatchObject([
      {
        state: "observed",
        value: { used_tokens: 150_000, limit_tokens: 200_000 },
        attestation: "derived",
      },
      { state: "expected_but_missing", reason: "context_limit_tokens_not_reported" },
    ]);
    expect(s.context()?.latest_context).toMatchObject({ used_tokens: 9_000 });
  });
});

describe("agent-hook stop-check", () => {
  const check = (stdout: string) => {
    expect(stdout.trim().split("\n")).toHaveLength(1);
    const result = JSON.parse(stdout);
    expect(result.schema).toBe(STOP_CHECK_SCHEMA);
    return result;
  };
  /** Every file under .harnery with its bytes and modification time. */
  const snapshot = (dir: string): string[] =>
    readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) return snapshot(path);
      const text = entry.isFile() ? readFileSync(path, "base64") : "";
      return [`${path} ${lstatSync(path).mtimeMs} ${text}`];
    });
  const shell = { tool_name: "Shell", tool_use_id: "call-1" };

  test("names the missing steps before the turn ends, and writes nothing", () => {
    const s = openCode();
    s.hook("session-start", { source: "startup" });
    s.hook("user-prompt-submit", { prompt: "go", turn_id: "msg-1" });
    const reply = { last_assistant_message: "Done.", assistant_opening_blocks: [] };
    expect(check(s.hook("stop-check", reply))).toMatchObject({
      state: "evaluated",
      allow: true,
      rule: "stop-hook.pure_prose_pass",
      missed: [],
    });

    s.hook("pre-tool-use", { ...shell, tool_input: { command: "ls" } });
    s.hook("post-tool-use", { ...shell, tool_response: "ok" });
    const before = snapshot(join(s.root, ".harnery"));
    const missing = check(s.hook("stop-check", reply));
    expect(snapshot(join(s.root, ".harnery"))).toEqual(before);
    expect(missing).toMatchObject({ state: "evaluated", allow: false });
    expect(missing.missed).toEqual([
      "stop-hook.rule_1_3",
      "stop-hook.rule_2_3",
      "stop-hook.rule_3_3",
    ]);
    expect(missing.reason).toContain("agents set-task");

    s.harn("agents", "set-task", "Repair the importer");
    const box = s.harn("agents", "status", "--end-turn").trim();
    const name = s.row()?.suggested_session_name;
    const done = {
      last_assistant_message: `Done.\n\n\`\`\`\n${box}\n\`\`\``,
      assistant_opening_blocks: [`\`\`\`\n${name}\n\`\`\``],
    };
    expect(check(s.hook("stop-check", { ...done, assistant_opening_blocks: [] })).missed).toEqual([
      "stop-hook.session_name",
    ]);
    expect(check(s.hook("stop-check", done))).toMatchObject({ allow: true, missed: [] });
    expect(s.types(/^turn\./)).toEqual(["turn.started"]);

    // The real Stop still records the turn and agrees with the check.
    s.hook("stop", done);
    expect(s.types(/^turn\./)).toEqual(["turn.started", "turn.completed"]);
  });

  test("allows the turn to end whenever it cannot tell", () => {
    const s = openCode();
    const unavailable = { state: "unavailable", allow: true, missed: [] };
    expect(check(s.hook("stop-check", { last_assistant_message: "Done." }))).toMatchObject(
      unavailable,
    );
    s.hook("session-start", { source: "startup" });
    expect(check(s.hook("stop-check", { last_assistant_message: "Done." }))).toMatchObject({
      ...unavailable,
      reason: "no turn is open",
    });
    s.hook("user-prompt-submit", { prompt: "go", turn_id: "msg-1" });
    s.hook("pre-tool-use", { ...shell, tool_input: { command: "ls" } });
    expect(check(s.hook("stop-check"))).toMatchObject({
      ...unavailable,
      reason: "the closing reply was not reported",
    });
    expect(
      check(
        s.hook("stop-check", { last_assistant_message: "Done." }, { HARNERY_WORKFLOW_CHILD: "1" }),
      ),
    ).toMatchObject({ state: "evaluated", allow: true, rule: "stop-hook.workflow_child" });
    expect(
      s.hook("stop-check", { last_assistant_message: "Done." }, { HARNERY_AGENT_COORD_OFF: "1" }),
    ).toBe("");
  });
});
