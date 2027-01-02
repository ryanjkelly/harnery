import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { removeDir } from "../../../tests/helpers/remove-dir.ts";
import {
  listSessionFinalizationRequestsV3,
  requestSessionEndExplicitV3,
} from "../agents/session-finalizer-v3.ts";
import { t3OpenCodeServerName } from "../agents/session-title/surfaces/t3-code.ts";
import {
  readLiveCoordinationRow,
  readLiveCoordinationRows,
} from "../agents/state/live-coordination-view.ts";
import { readOpenWork } from "../agents/state/open-work.ts";
import { canonicalJsonV3, sha256V3 } from "../events/v3/canonical.ts";
import { adapterCapabilityProfileDigestV3 } from "../events/v3/capabilities.ts";
import {
  buildCandidateGenesisManifestV3,
  EVENT_V3_GENESIS_MANIFEST,
} from "../events/v3/control.ts";
import { repairEventV3ControlPair } from "../events/v3/control-writer.ts";
import { loadOrCreateFingerprintKeyStoreV3 } from "../events/v3/fingerprint-keys.ts";
import { EVENT_V3_SCHEMA_DIGEST } from "../events/v3/generated.ts";
import {
  recordLiveHookSignalV3,
  resolveLiveEventLedgerRouteV3,
} from "../events/v3/live-routing.ts";
import { readHookProducerStateV3 } from "../events/v3/producers/recorder.ts";
import { readLedgerV3 } from "../events/v3/reader.ts";
import { peerInbox } from "../inbox/peer-messages.ts";
import { relayDaemonStatus } from "../presence/index.ts";
import { clearRemediationCount, DEFAULT_STOP_REMEDIATION_CAP } from "./remediation-cap.ts";

const HARNERY_DIR = resolve(import.meta.dir, "../../..");
const AGENT_HOOK = join(HARNERY_DIR, "bin", "agent-hook");
const HARN = join(HARNERY_DIR, "bin", "harn");
const ENTRY: Record<string, string> = {
  [AGENT_HOOK]: join(HARNERY_DIR, "src", "core", "hooks", "cli.ts"),
  [HARN]: join(HARNERY_DIR, "src", "cli.ts"),
};
const roots: string[] = [];

// Each CLI scenario includes several processes and durable ledger transactions.
// Use one integration hang guard, including the Stop remediation scenarios.
// Windows process startup is several times slower, so its guards are wider.
function windowsSlack(ms: number): number {
  return process.platform === "win32" ? Math.max(ms * 4, 90_000) : ms;
}
setDefaultTimeout(windowsSlack(15_000));

afterEach(() => {
  // On Windows a detached maintenance worker still running with the root as
  // its cwd blocks deletion (EBUSY) until it exits, so allow up to 30s.
  for (const root of roots.splice(0)) removeDir(root, 30_000);
});

describe("agent-hook V3 hard cut", () => {
  test("queues heavy shell checks when the project configures an admission guard", () => {
    const windows = process.platform === "win32";
    for (const adapter of ["claude-code", "codex"] as const) {
      const root = candidateRoot(adapter);
      const session = `admission-${adapter}`;
      const hook = (tool: string, input: Record<string, unknown>, id: string) =>
        run(
          AGENT_HOOK,
          ["pre-tool-use", "--adapter", adapter],
          {
            session_id: session,
            conversation_id: session,
            thread_id: session,
            cwd: root,
            tool_name: tool,
            tool_input: input,
            tool_use_id: id,
          },
          root,
          // On Windows the guard first looks for the bin where Git Bash would.
          { HARNERY_BIN: "acme", PATH: `${root}${delimiter}${process.env.PATH}` },
        );
      writeFileSync(join(root, "acme"), "");
      const unconfigured = hook("Bash", { command: "npx tsc --noEmit" }, `${adapter}-off`);
      expect(unconfigured.stdout).not.toContain("updatedInput");
      writeFileSync(
        join(root, ".harnery", "config.jsonc"),
        '{ "admission": { "guard": { "resource": "build" } } }',
      );
      // Codex on Windows may be running PowerShell, so there only a named bash is rewritten.
      const named = windows && adapter === "codex";
      const check = "npx tsc --noEmit";
      const queued = hook(
        named ? "shell" : "Bash",
        { command: named ? ["bash", "-c", check] : check },
        `${adapter}-on`,
      );
      expect(queued.status).toBe(0);
      const output = JSON.parse(queued.stdout).hookSpecificOutput;
      const rewritten = named ? output.updatedInput.command[2] : output.updatedInput.command;
      expect(rewritten).toBe(
        `acme admission run --resource build --project-root ${windows ? `'${root}'` : root} ` +
          `--label 'agent: ${check}' -- ${windows ? `"$BASH" -c '"$@"; exit $?' bash ` : ""}${check}`,
      );
      expect(output.permissionDecision).toBe(adapter === "codex" ? "allow" : undefined);
      const light = hook("Bash", { command: "ls" }, `${adapter}-light`);
      expect(light.stdout).not.toContain("updatedInput");
      const plumbing = hook("Bash", { command: "git commit-tree $t -m x" }, `${adapter}-plumb`);
      expect(JSON.parse(plumbing.stdout).hookSpecificOutput.permissionDecision).toBe("deny");
      expect(plumbing.stdout).toContain("acme admission status");
    }
  }, 30_000);

  test("refuses worktree-creating tools only when the project denies worktrees", () => {
    for (const adapter of ["claude-code", "codex", "cursor"] as const) {
      const root = candidateRoot(adapter);
      const session = `worktree-${adapter}`;
      const delegate = (id: string) =>
        run(
          AGENT_HOOK,
          ["pre-tool-use", "--adapter", adapter],
          {
            session_id: session,
            conversation_id: session,
            thread_id: session,
            cwd: root,
            tool_name: "mcp__t3-code__delegate_task",
            tool_input: { task: "build", isolation: "worktree" },
            tool_use_id: id,
          },
          root,
          { HARNERY_BIN: "acme", HARNERY_AGENTS_WORKTREES: "" },
        );
      expect(delegate(`${adapter}-off`).stdout).not.toContain("Git worktree blocked");
      writeFileSync(
        join(root, ".harnery", "config.jsonc"),
        '{ "agents": { "worktrees": "deny" } }',
      );
      const refused = delegate(`${adapter}-on`);
      expect(refused.status).toBe(0);
      expect(refused.stdout).toContain("Git worktree blocked");
      expect(refused.stdout).toContain("deny");
    }
  });

  test("denies inline waiters through each shell adapter and permits immediate reads", () => {
    for (const adapter of ["claude-code", "cursor", "codex"] as const) {
      const root = candidateRoot(adapter);
      const session = `waiter-${adapter}`;
      for (const [tool, input] of [
        ["Bash", { command: "until grep -q PASS /tmp/job.log; do sleep 45; done" }],
        ["Shell", { command: "sleep 45; tail -40 /tmp/job.log" }],
        ["functions.exec_command", { cmd: "while pgrep -f image-builder; do sleep 1; done" }],
      ] as const) {
        const result = run(
          AGENT_HOOK,
          ["pre-tool-use", "--adapter", adapter],
          {
            session_id: session,
            conversation_id: session,
            thread_id: session,
            cwd: root,
            tool_name: tool,
            tool_input: input,
            tool_use_id: `${adapter}-${tool}`,
          },
          root,
        );
        expect(result.status).toBe(0);
        const output = JSON.parse(result.stdout);
        expect(
          adapter === "cursor" ? output.permission : output.hookSpecificOutput.permissionDecision,
        ).toBe("deny");
        expect(result.stdout).toContain("Inline shell waiter blocked");
      }
      const allowed = run(
        AGENT_HOOK,
        ["pre-tool-use", "--adapter", adapter],
        {
          session_id: session,
          conversation_id: session,
          thread_id: session,
          cwd: root,
          tool_name: "Bash",
          tool_input: { command: "tail -40 /tmp/job.log" },
          tool_use_id: `${adapter}-read`,
        },
        root,
      );
      expect(allowed.status).toBe(0);
      expect(allowed.stdout).not.toContain("Inline shell waiter blocked");
      expect(allowed.stdout).not.toContain('"deny"');
    }
  });

  test(
    "session start returns before storage maintenance, which a worker still runs",
    async () => {
      const root = candidateRoot();
      const binDir = join(root, "probe-bin");
      const probe = join(root, "janitor.log");
      mkdirSync(binDir, { recursive: true });
      writeFakeCoordBin(
        binDir,
        "harn",
        '#!/bin/sh\ncase "$*" in *janitor*) sleep 4; printf "%s\\n" "$*" >> "$HARNERY_JANITOR_PROBE";; esac\n',
        'const args = process.argv.slice(2).join(" ");\nif (args.includes("janitor")) setTimeout(() => appendFileSync(process.env.HARNERY_JANITOR_PROBE, args + "\\n"), 4000);\n',
      );
      const result = run(
        AGENT_HOOK,
        ["session-start", "--adapter", "claude-code"],
        { session_id: "maintenance-detach-owner", cwd: root, source: "startup" },
        root,
        { HARNERY_BIN_DIR: binDir, HARNERY_JANITOR_PROBE: probe },
      );
      expect(result.status).toBe(0);
      // A synchronous janitor would have written the probe before the hook exited.
      expect(existsSync(probe)).toBeFalse();
      const deadline = Date.now() + 20_000;
      while (!existsSync(probe) && Date.now() < deadline) await Bun.sleep(100);
      expect(readFileSync(probe, "utf8")).toContain("journal janitor --quiet");
    },
    windowsSlack(40_000),
  );

  test("runs coordination effects in-process without spawning agent-coord", () => {
    const root = candidateRoot();
    const owner = "in-process-hook-owner";
    const binDir = join(root, "probe-bin");
    const probe = join(root, "agent-coord-spawns.log");
    mkdirSync(binDir, { recursive: true });
    writeFakeCoordBin(
      binDir,
      "agent-coord",
      '#!/bin/sh\nprintf "%s\\n" "$*" >> "$HARNERY_FANOUT_PROBE"\n',
      'appendFileSync(process.env.HARNERY_FANOUT_PROBE, process.argv.slice(2).join(" ") + "\\n");\n',
    );
    const env = {
      HARNERY_BIN_DIR: binDir,
      HARNERY_FANOUT_PROBE: probe,
      HARNERY_AGENT_COORD_BYPASS_STOP: "1",
    };

    expect(
      run(
        AGENT_HOOK,
        ["session-start", "--adapter", "claude-code"],
        { session_id: owner, cwd: root, source: "startup" },
        root,
        env,
      ).status,
    ).toBe(0);
    expect(
      run(
        AGENT_HOOK,
        ["pre-tool-use", "--adapter", "claude-code"],
        {
          session_id: owner,
          cwd: root,
          tool_name: "Edit",
          tool_use_id: "fanout-probe-edit",
          tool_input: { file_path: join(root, "fanout-probe.ts") },
          hook_event_name: "PreToolUse",
        },
        root,
        env,
      ).status,
    ).toBe(0);
    expect(existsSync(probe)).toBeFalse();
  });

  test("tracks open work across a turn and its background command", () => {
    const root = candidateRoot();
    const owner = "open-work-owner";
    const hook = (event: string, payload: Record<string, unknown> = {}) =>
      expect(
        run(
          AGENT_HOOK,
          [event, "--adapter", "claude-code"],
          { session_id: owner, cwd: root, pid: process.pid, ...payload },
          root,
          { HARNERY_AGENT_COORD_BYPASS_STOP: "1" },
        ).status,
      ).toBe(0);
    hook("session-start", { source: "startup" });
    expect(readOpenWork(root, owner)).toBeNull();
    hook("user-prompt-submit", { prompt: "go" });
    expect(readOpenWork(root, owner)).toMatchObject({ kind: "turn", pid: process.pid });
    hook("stop", { background_tasks: [{ id: "b1", type: "shell", status: "running" }] });
    expect(readOpenWork(root, owner)?.kind).toBe("background");
    hook("user-prompt-submit", { prompt: "finished" });
    hook("stop", { background_tasks: [] });
    expect(readOpenWork(root, owner)).toBeNull();
  });

  test("an OpenCode permission already decided is not a wait for a person", () => {
    const root = candidateRoot("opencode");
    const hook = (event: string, payload: Record<string, unknown>) =>
      expect(
        run(
          AGENT_HOOK,
          [event, "--adapter", "opencode"],
          { session_id: "ses_permission", cwd: root, ...payload },
          root,
        ).status,
      ).toBe(0);
    const waits = () =>
      readLedgerV3(root).events.filter(({ event }) => event.event_type === "wait.started").length;
    const ask = (effect: string) => ({ tool_name: "Shell", tool_input: { resources: [], effect } });
    hook("session-start", { source: "startup" });
    hook("user-prompt-submit", { prompt: "go" });
    hook("permission-request", ask("allow"));
    hook("permission-request", ask("deny"));
    expect(waits()).toBe(0);
    hook("permission-request", ask("ask"));
    expect(waits()).toBe(1);
  });

  describe("OpenCode", () => {
    const SESSION = "ses_opencode";
    const NAME = "Agent Maya - Auth refactor";
    const BLOCK = `\`\`\`\n${NAME}\n\`\`\``;
    const BOX = "```\n┌─ agent-Maya ─┐\n│ task  Auth   │\n└──────────────┘\n```";

    function openCodeSession() {
      const root = candidateRoot("opencode");
      const hook = (event: string, payload: Record<string, unknown> = {}) => {
        const result = run(
          AGENT_HOOK,
          [event, "--adapter", "opencode"],
          { session_id: SESSION, cwd: root, ...payload },
          root,
        );
        expect(result.status).toBe(0);
        return result;
      };
      hook("session-start", { source: "startup" });
      const instanceId = readLiveCoordinationRows(root)[0]?.instance_id;
      if (!instanceId) throw new Error("session owner was not projected");
      const row = () => readLiveCoordinationRow(root, instanceId);
      const seed = (extra: Record<string, unknown>) =>
        writeFileSync(
          join(root, ".harnery", "active", `${instanceId}.json`),
          JSON.stringify({
            ...row(),
            instance_id: instanceId,
            suggested_session_name: NAME,
            ...extra,
          }),
          "utf8",
        );
      const toolTurn = (id: string) => {
        hook("user-prompt-submit", { prompt: "go", turn_id: id });
        const call = { tool_name: "Shell", tool_use_id: id, tool_input: { command: "ls" } };
        hook("pre-tool-use", call);
        hook("post-tool-use", { ...call, tool_response: "ok" });
      };
      const rituals = () =>
        readLedgerV3(root).events.flatMap(({ event }) =>
          event.event_type === "turn.completed" ? [event.payload.ritual] : [],
        );
      const minted = JSON.stringify({ suggested_session_name: NAME, first_of_session: true });
      return { root, hook, row, seed, toolTurn, rituals, minted };
    }

    test("Stop closes the name block that one of the turn's texts opened with", () => {
      const s = openCodeSession();
      s.seed({ session_title_surface: "name-block" });
      s.toolTurn("t1");
      const stop = { last_assistant_message: "Answer." };
      s.hook("stop", { ...stop, assistant_opening_blocks: ["```\nsomething else\n```"] });
      expect(s.row()?.session_name_seen_for).toBeUndefined();

      s.toolTurn("t2");
      s.hook("stop", { ...stop, assistant_opening_blocks: [BLOCK] });
      expect(s.row()?.session_name_seen_for).toBe(NAME);
      const next = s.hook("user-prompt-submit", { prompt: "next", turn_id: "t3" });
      expect(next.stdout).not.toContain("pending display");
      expect(s.rituals().at(-1)?.session_name).toMatchObject({
        state: "observed",
        value: { required: true, present: true },
      });
    });

    // Each hook call starts a fresh process that flushes to disk, and these two
    // tests make many of them in a row. A loaded machine can need more than the
    // file's default, so they get a longer hang guard, not a latency assertion.
    test(
      "a reply that could not be read leaves the status box unknown, not missing",
      () => {
        const s = openCodeSession();
        const box = () => s.rituals().at(-1)?.status_box_present_strict;
        s.toolTurn("t1");
        s.hook("stop", { last_assistant_message: `Done.\n\n${BOX}`, assistant_opening_blocks: [] });
        expect(box()).toMatchObject({ state: "observed", value: true });
        s.toolTurn("t2");
        s.hook("stop", { last_assistant_message: "", assistant_opening_blocks: [] });
        expect(box()).toMatchObject({ state: "observed", value: false });
        s.toolTurn("t3");
        s.hook("stop");
        expect(s.rituals()).toHaveLength(3);
        expect(s.rituals().at(-1)).toBeUndefined();
        const next = s.hook("user-prompt-submit", { prompt: "next", turn_id: "t4" });
        expect(next.stdout).not.toContain("closing step missing");
      },
      windowsSlack(45_000),
    );

    test(
      "the next prompt names the closing steps the last turn missed",
      () => {
        const s = openCodeSession();
        s.toolTurn("t1");
        const stop = s.hook("stop", {
          last_assistant_message: "Done.",
          assistant_opening_blocks: [],
        });
        // Observe only: nothing asks OpenCode to continue the turn.
        expect(stop.stdout).toBe("");
        const next = s.hook("user-prompt-submit", { prompt: "next", turn_id: "t2" });
        expect(next.stdout).toContain("closing step missing: ");
        expect(next.stdout).toContain("the final reply did not show the status output");
        expect(next.stdout).toContain("the turn never ran `set-task`");
      },
      windowsSlack(45_000),
    );

    test("a second start of a running session continues it", () => {
      const s = openCodeSession();
      s.toolTurn("t1");
      const before = s.row();
      s.hook("session-start", { source: "resume" });
      const starts = readLedgerV3(s.root).events.filter(
        ({ event }) => event.event_type === "session.started",
      );
      expect(starts).toHaveLength(1);
      expect(s.row()).toMatchObject({
        name: before?.name,
        v3_generation_id: before?.v3_generation_id,
      });
      s.hook("stop", { last_assistant_message: "Done." });
      expect(s.rituals()).toHaveLength(1);
    });

    test("a T3 thread is asked for its title and a rename on its own server confirms it", () => {
      const s = openCodeSession();
      const thread = "thread-1";
      const server = t3OpenCodeServerName(thread);
      s.seed({ session_title_surface: "t3-code", session_title_client_thread: thread });
      const mint = s.hook("post-tool-use", {
        tool_name: "Shell",
        tool_use_id: "set-task",
        tool_input: { command: "harn agents set-task Auth" },
        tool_response: s.minted,
      });
      const request = JSON.parse(mint.stdout).hookSpecificOutput;
      expect(request.hookEventName).toBe("PostToolUse");
      expect(request.additionalContext).toContain("`execute` tool");
      expect(request.additionalContext).toContain(server);
      expect(request.additionalContext).toContain(NAME);

      // OpenCode runs the rename inside `execute` and fires hooks for both calls.
      const rename = {
        tool_name: `T3-${server.slice(3)}_t3_thread_update`,
        tool_use_id: "call_inner",
        tool_input: { action: "rename", title: NAME },
      };
      const pre = s.hook("pre-tool-use", rename);
      expect(pre.stdout).not.toContain('"permissionDecision":"deny"');
      s.hook("post-tool-use", {
        ...rename,
        tool_response: JSON.stringify({ threadId: thread, action: "rename", title: NAME }),
      });
      expect(s.row()?.session_title_applied_for).toBe(NAME);
      expect(s.row()?.session_name_seen_for).toBe(NAME);
    });
  });

  test("claims and fingerprints the full input of a large write", () => {
    // The guard once parsed a truncated 8,000-character copy, so a large
    // Write claimed nothing and skipped the peer-conflict check.
    const root = candidateRoot();
    const owner = "large-write-claim";
    expect(
      run(
        AGENT_HOOK,
        ["session-start", "--adapter", "claude-code"],
        { session_id: owner, cwd: root, source: "startup" },
        root,
      ).status,
    ).toBe(0);
    const write = (name: string, size: number) =>
      run(
        AGENT_HOOK,
        ["pre-tool-use", "--adapter", "claude-code"],
        {
          session_id: owner,
          cwd: root,
          tool_name: "Write",
          tool_use_id: `write-${name}`,
          tool_input: { file_path: join(root, name), content: "x".repeat(size) },
          hook_event_name: "PreToolUse",
        },
        root,
      );
    expect(write("small.ts", 100).status).toBe(0);
    const large = write("large.ts", 20_000);
    expect(large.status).toBe(0);
    expect(large.stdout).not.toContain('"permissionDecision":"deny"');
    expect(readLiveCoordinationRow(root, owner)?.files_touched).toEqual(["large.ts", "small.ts"]);
    const request = readLedgerV3(root)
      .events.map(({ event }) => event)
      .find((event) => event.event_type === "tool.requested" && event.payload.input.bytes > 20_000);
    if (request?.event_type !== "tool.requested") throw new Error("large write missing");
    expect(request.payload.exact_input.digest).toMatch(/^sha256:[a-f0-9]{64}$/);
    expect(request.payload.targets[0]?.display).toBe("large.ts");
    expect(JSON.stringify(request)).not.toContain("x".repeat(500));
  });

  test("session start publishes V3 presence and starts the configured relay daemon", async () => {
    const root = candidateRoot();
    const origin = join(root, "presence-origin.git");
    expect(spawnSync("git", ["init", "--bare", "-q", origin]).status).toBe(0);
    expect(spawnSync("git", ["-C", root, "remote", "add", "origin", origin]).status).toBe(0);
    writeFileSync(
      join(root, ".harnery", "config.jsonc"),
      JSON.stringify({ presence: { relay: "ws://127.0.0.1:1" } }),
      "utf8",
    );

    const machine = `hook-relay-${randomUUID().slice(0, 8)}`;
    const result = run(
      AGENT_HOOK,
      ["session-start", "--adapter", "claude-code"],
      { session_id: "presence-relay-owner", cwd: root, source: "startup" },
      root,
      { HARNERY_MACHINE: machine },
    );
    expect(result.status).toBe(0);

    let daemonPid: number | undefined;
    try {
      await waitFor(() => {
        const daemon = relayDaemonStatus(root);
        daemonPid = daemon.pid;
        const ref = spawnSync(
          "git",
          ["--git-dir", origin, "rev-parse", "--verify", `refs/harnery/presence/${machine}`],
          { encoding: "utf8" },
        );
        return daemon.running && ref.status === 0;
      });

      expect(relayDaemonStatus(root).running).toBeTrue();
      const message = spawnSync(
        "git",
        ["--git-dir", origin, "show", "-s", "--format=%B", `refs/harnery/presence/${machine}`],
        { encoding: "utf8" },
      ).stdout;
      expect(JSON.parse(message)).toMatchObject({
        v: 1,
        machine,
        agents: [{ task_state: "active" }],
      });
    } finally {
      if (daemonPid) {
        try {
          process.kill(daemonPid, "SIGTERM");
        } catch {
          // The daemon may have already exited after a failed connection.
        }
      }
    }
  });

  test("routes a fresh host prompt reminder through supported non-native adapters", () => {
    const reminder = "HOST_REMINDER_SENTINEL: keep the reader-facing voice.";
    const cases = [
      { adapter: "claude-code" as const, sessionKey: "session_id", expected: false },
      { adapter: "codex" as const, sessionKey: "session_id", expected: true },
      { adapter: "cursor" as const, sessionKey: "conversation_id", expected: true },
    ];

    for (const entry of cases) {
      const root = candidateRoot(entry.adapter);
      writeFileSync(
        join(root, ".harnery", "config.jsonc"),
        JSON.stringify({ instructions: { promptReminder: reminder } }),
        "utf8",
      );
      const owner = `${entry.adapter}-reminder-owner`;
      const payload = { [entry.sessionKey]: owner, cwd: root };
      expect(
        run(AGENT_HOOK, ["session-start", "--adapter", entry.adapter], payload, root, {
          HARNERY_AGENT_COORD_BYPASS_STOP: "1",
        }).status,
      ).toBe(0);

      for (const prompt of ["first", "second"]) {
        const result = run(
          AGENT_HOOK,
          ["user-prompt-submit", "--adapter", entry.adapter],
          { ...payload, prompt },
          root,
          { HARNERY_AGENT_COORD_BYPASS_STOP: "1" },
        );
        expect(result.status).toBe(0);
        expect(result.stdout.includes(reminder)).toBe(entry.expected);
      }

      expect(JSON.stringify(readLedgerV3(root))).not.toContain(reminder);
      expect(JSON.stringify(readLiveCoordinationRows(root))).not.toContain(reminder);
    }
  });

  test("injects host prompt context directly for every adapter", () => {
    for (const adapter of ["claude-code", "codex", "cursor"] as const) {
      const root = candidateRoot(adapter);
      enablePromptContextProvider(root);
      const owner = `${adapter}-prompt-context-owner`;
      const env = { HARNERY_AGENT_COORD_BYPASS_STOP: "1" };

      expect(
        run(
          AGENT_HOOK,
          ["session-start", "--adapter", adapter],
          { session_id: owner, cwd: root, source: "startup" },
          root,
          env,
        ).status,
      ).toBe(0);
      const prompt = run(
        AGENT_HOOK,
        ["user-prompt-submit", "--adapter", adapter],
        { session_id: owner, turn_id: `${owner}-turn`, cwd: root, prompt: "lookup fixture" },
        root,
        env,
      );

      expect(prompt.status).toBe(0);
      expect(prompt.stdout).toContain("PROMPT_CONTEXT_FIXTURE");
      expect(JSON.stringify(readLedgerV3(root))).not.toContain("PROMPT_CONTEXT_FIXTURE");
      const debugPath = join(root, ".harnery", "debug", "agent-hook.ndjson");
      if (existsSync(debugPath)) {
        expect(readFileSync(debugPath, "utf8")).not.toContain("PROMPT_CONTEXT_FIXTURE");
      }
    }
  });

  test("workflow children stay unnamed and get no prompt-time coordination context", () => {
    const env = { HARNERY_AGENT_COORD_BYPASS_STOP: "1" };
    const session = (owner: string, extra: Record<string, string>) => {
      const root = candidateRoot();
      const start = run(
        AGENT_HOOK,
        ["session-start", "--adapter", "claude-code"],
        { session_id: owner, cwd: root, source: "startup", hook_event_name: "SessionStart" },
        root,
        { ...env, ...extra },
      );
      expect(start.status).toBe(0);
      const prompt = run(
        AGENT_HOOK,
        ["user-prompt-submit", "--adapter", "claude-code"],
        {
          session_id: owner,
          cwd: root,
          prompt: "do the task",
          hook_event_name: "UserPromptSubmit",
        },
        root,
        { ...env, ...extra },
      );
      expect(prompt.status).toBe(0);
      const tool = run(
        AGENT_HOOK,
        ["pre-tool-use", "--adapter", "claude-code"],
        {
          session_id: owner,
          cwd: root,
          tool_name: "Bash",
          tool_use_id: `${owner}-tool`,
          tool_input: { command: "echo work" },
          hook_event_name: "PreToolUse",
        },
        root,
        { ...env, ...extra },
      );
      expect(tool.status).toBe(0);
      const rows = readLiveCoordinationRows(root);
      expect(rows).toHaveLength(1);
      return { prompt: prompt.stdout, tool: tool.stdout, name: rows[0]?.name };
    };

    // Control: an ordinary session is named and told the turn ritual.
    const ordinary = session("ordinary-owner", {});
    expect(ordinary.name).toBeTruthy();
    expect(ordinary.prompt).toContain("Turn ritual");

    const child = session("workflow-child-owner", { HARNERY_WORKFLOW_CHILD: "1" });
    expect(child.name).toBeFalsy();
    expect(child.prompt).not.toContain("Turn ritual");
    expect(child.prompt).not.toContain("no name yet");
    expect(child.prompt).not.toContain("additionalContext");
    expect(child.tool).not.toContain('"deny"');
  });

  test("injects an unread Cursor instance inbox ping once at the next prompt", () => {
    const root = candidateRoot("cursor");
    const owner = "cursor-mailbox-owner";
    const env = { HARNERY_AGENT_COORD_BYPASS_STOP: "1" };

    expect(
      run(
        AGENT_HOOK,
        ["session-start", "--adapter", "cursor"],
        { conversation_id: owner, cwd: root, source: "startup" },
        root,
        env,
      ).status,
    ).toBe(0);
    const name = readLiveCoordinationRows(root)[0]?.name;
    if (!name) throw new Error("Cursor session name was not projected");

    peerInbox(root).send({
      recipient_instance_id: owner,
      recipient_display_name: name,
      sender_display_name: "Talia",
      sender_instance_id: "mailbox-probe-sender",
      body: "CURSOR_MAILBOX_FIXTURE",
    });

    const first = run(
      AGENT_HOOK,
      ["user-prompt-submit", "--adapter", "cursor"],
      {
        conversation_id: owner,
        generation_id: `${owner}:1`,
        hook_event_name: "beforeSubmitPrompt",
        cwd: root,
        prompt: "first prompt",
      },
      root,
      env,
    );
    expect(first.status).toBe(0);
    expect(first.stdout).toContain('"additional_context"');
    expect(first.stdout).toContain("CURSOR_MAILBOX_FIXTURE");
    expect(peerInbox(root).pending(owner)).toHaveLength(0);

    const second = run(
      AGENT_HOOK,
      ["user-prompt-submit", "--adapter", "cursor"],
      {
        conversation_id: owner,
        generation_id: `${owner}:2`,
        hook_event_name: "beforeSubmitPrompt",
        cwd: root,
        prompt: "second prompt",
      },
      root,
      env,
    );
    expect(second.status).toBe(0);
    expect(second.stdout).not.toContain("CURSOR_MAILBOX_FIXTURE");
  });

  test("PostToolUse injects and PreToolUse enforces the pending session-name display", () => {
    const root = candidateRoot();
    const owner = "session-name-latch-owner";
    const name = "Agent Maya - Auth refactor";
    const runHook = (event: string, payload: Record<string, unknown>) =>
      run(AGENT_HOOK, [event, "--adapter", "claude-code"], payload, root, {
        HARNERY_AGENT_COORD_BYPASS_STOP: "1",
      });

    expect(
      runHook("session-start", { session_id: owner, cwd: root, source: "startup" }).status,
    ).toBe(0);
    const instanceId = readLiveCoordinationRows(root)[0]?.instance_id;
    if (!instanceId) throw new Error("session owner was not projected");
    const cachePath = join(root, ".harnery", "active", `${instanceId}.json`);
    mkdirSync(dirname(cachePath), { recursive: true });
    writeFileSync(
      cachePath,
      JSON.stringify({
        ...readLiveCoordinationRow(root, instanceId),
        instance_id: instanceId,
        suggested_session_name: name,
      }),
      "utf8",
    );

    const unrelatedPost = runHook("post-tool-use", {
      session_id: owner,
      cwd: root,
      tool_name: "Bash",
      tool_use_id: "ordinary-tool",
      tool_response: "ok",
    });
    expect(unrelatedPost.status).toBe(0);
    expect(unrelatedPost.stdout).not.toContain('"hookEventName":"PostToolUse"');
    expect(unrelatedPost.stdout).not.toContain(name);

    const post = runHook("post-tool-use", {
      session_id: owner,
      cwd: root,
      tool_name: "Bash",
      tool_use_id: "set-task-tool",
      tool_response: {
        output: JSON.stringify({ suggested_session_name: name, first_of_session: true }),
      },
    });
    expect(post.status).toBe(0);
    expect(post.stdout).toContain('"hookEventName":"PostToolUse"');
    expect(post.stdout).toContain(name);

    const retryPost = runHook("post-tool-use", {
      session_id: owner,
      cwd: root,
      tool_name: "Bash",
      tool_use_id: "set-task-retry-tool",
      tool_response: {
        output: JSON.stringify({
          suggested_session_name: name,
          first_of_session: false,
          session_name_retry: true,
        }),
      },
    });
    expect(retryPost.status).toBe(0);
    expect(retryPost.stdout).toContain('"hookEventName":"PostToolUse"');
    expect(retryPost.stdout).toContain(name);

    const remediation = runHook("pre-tool-use", {
      session_id: owner,
      cwd: root,
      tool_name: "Bash",
      tool_use_id: "status-remediation",
      tool_input: { command: "harn agents status --end-turn" },
    });
    expect(remediation.status).toBe(0);
    expect(remediation.stdout).not.toContain('"permissionDecision":"deny"');

    const transcript = join(root, "transcript.jsonl");
    const mintResult = {
      type: "user",
      message: {
        content: [
          {
            type: "tool_result",
            content: JSON.stringify({ first_of_session: true, suggested_session_name: name }),
          },
        ],
      },
    };
    writeFileSync(
      transcript,
      `${JSON.stringify(mintResult)}\n${JSON.stringify({
        type: "assistant",
        message: { content: [{ type: "text", text: "Starting before the title." }] },
      })}\n`,
    );
    const denied = runHook("pre-tool-use", {
      session_id: owner,
      cwd: root,
      transcript_path: transcript,
      tool_name: "Bash",
      tool_use_id: "too-soon",
      tool_input: { command: "echo too-soon" },
    });
    expect(denied.status).toBe(0);
    expect(denied.stdout).toContain('"permissionDecision":"deny"');
    expect(readLiveCoordinationRow(root, instanceId)?.session_name_seen_for).toBeUndefined();

    writeFileSync(
      transcript,
      `${JSON.stringify(mintResult)}\n${JSON.stringify({
        type: "assistant",
        message: { content: [{ type: "text", text: `\`\`\`\n${name}\n\`\`\`` }] },
      })}\n`,
    );
    const allowed = runHook("pre-tool-use", {
      session_id: owner,
      cwd: root,
      transcript_path: transcript,
      tool_name: "Bash",
      tool_use_id: "after-display",
      tool_input: { command: "echo allowed" },
    });
    expect(allowed.status).toBe(0);
    expect(allowed.stdout).not.toContain('"permissionDecision":"deny"');
    expect(readLiveCoordinationRow(root, instanceId)?.session_name_seen_for).toBe(name);
  });

  test("PostToolUse re-attaches a bounded reminder while the requested title stays pending", () => {
    const root = candidateRoot();
    const owner = "session-name-reminder-owner";
    const name = "Agent Maya - Auth refactor";
    const runHook = (event: string, payload: Record<string, unknown>) =>
      run(AGENT_HOOK, [event, "--adapter", "claude-code"], payload, root, {
        HARNERY_AGENT_COORD_BYPASS_STOP: "1",
      });
    const ordinaryPost = (id: string, command = `echo ${id}`) =>
      runHook("post-tool-use", {
        session_id: owner,
        cwd: root,
        tool_name: "Bash",
        tool_use_id: id,
        tool_input: { command },
        tool_response: "ok",
      });

    expect(
      runHook("session-start", { session_id: owner, cwd: root, source: "startup" }).status,
    ).toBe(0);
    const instanceId = readLiveCoordinationRows(root)[0]?.instance_id;
    if (!instanceId) throw new Error("session owner was not projected");
    const cachePath = join(root, ".harnery", "active", `${instanceId}.json`);
    const seedName = (suggested: string) =>
      writeFileSync(
        cachePath,
        JSON.stringify({
          ...readLiveCoordinationRow(root, instanceId),
          instance_id: instanceId,
          suggested_session_name: suggested,
        }),
        "utf8",
      );
    seedName(name);

    // The mint result carries the full instruction and records the request.
    const mint = runHook("post-tool-use", {
      session_id: owner,
      cwd: root,
      tool_name: "Bash",
      tool_use_id: "set-task-tool",
      tool_response: {
        output: JSON.stringify({ suggested_session_name: name, first_of_session: true }),
      },
    });
    expect(mint.status).toBe(0);
    expect(mint.stdout).toContain("Session name display required.");
    expect(readLiveCoordinationRow(root, instanceId)?.session_name_display_requested_for).toBe(
      name,
    );

    // Tool-only rows after the mint (the transcript never shows the block):
    // the next ordinary tool results carry the idempotent reminder, twice.
    for (const id of ["work-1", "work-2"]) {
      const reminded = ordinaryPost(id);
      expect(reminded.status).toBe(0);
      expect(reminded.stdout).toContain('"hookEventName":"PostToolUse"');
      expect(reminded.stdout).toContain("Session name still pending.");
      expect(reminded.stdout).toContain(name);
      expect(reminded.stdout).not.toContain("Session name display required.");
    }
    expect(readLiveCoordinationRow(root, instanceId)?.session_name_display_reminders).toBe(2);

    // The cap holds: a third ordinary tool is silent.
    const capped = ordinaryPost("work-3");
    expect(capped.status).toBe(0);
    expect(capped.stdout).not.toContain('"hookEventName":"PostToolUse"');
    expect(capped.stdout).not.toContain(name);

    // A re-mint for a different title resets the budget; coordination chores
    // never consume it or carry the reminder.
    const reminted = `[DONE] ${name}`;
    seedName(reminted);
    const remintPost = runHook("post-tool-use", {
      session_id: owner,
      cwd: root,
      tool_name: "Bash",
      tool_use_id: "lifecycle-done",
      tool_response: JSON.stringify({ suggested_session_name: reminted, name_reminted: true }),
    });
    expect(remintPost.stdout).toContain("Session name display required.");
    expect(
      readLiveCoordinationRow(root, instanceId)?.session_name_display_reminders,
    ).toBeUndefined();
    const chore = ordinaryPost("end-turn", "harn agents status --end-turn 2>&1");
    expect(chore.status).toBe(0);
    expect(chore.stdout).not.toContain('"hookEventName":"PostToolUse"');
    expect(
      readLiveCoordinationRow(root, instanceId)?.session_name_display_reminders,
    ).toBeUndefined();
    const afterRemint = ordinaryPost("work-4");
    expect(afterRemint.stdout).toContain("Session name still pending.");
    expect(afterRemint.stdout).toContain(reminted);

    // A readable sighting closes the latch and ends the reminders early.
    const transcript = join(root, "transcript.jsonl");
    writeFileSync(
      transcript,
      `${JSON.stringify({
        type: "user",
        message: {
          content: [
            {
              type: "tool_result",
              content: JSON.stringify({ suggested_session_name: reminted, name_reminted: true }),
            },
          ],
        },
      })}\n${JSON.stringify({
        type: "assistant",
        message: { content: [{ type: "text", text: `\`\`\`\n${reminted}\n\`\`\`` }] },
      })}\n`,
    );
    const seen = runHook("pre-tool-use", {
      session_id: owner,
      cwd: root,
      transcript_path: transcript,
      tool_name: "Bash",
      tool_use_id: "after-display",
      tool_input: { command: "echo allowed" },
    });
    expect(seen.status).toBe(0);
    expect(readLiveCoordinationRow(root, instanceId)?.session_name_seen_for).toBe(reminted);
    const quiet = ordinaryPost("work-5");
    expect(quiet.status).toBe(0);
    expect(quiet.stdout).not.toContain('"hookEventName":"PostToolUse"');
  });

  test("a T3 session is asked to rename its thread and the confirmed rename closes the title", () => {
    const root = candidateRoot();
    const owner = "t3-title-owner";
    const name = "Agent Maya - Auth refactor";
    const tool = "mcp__t3-code__t3_thread_update";
    const runHook = (event: string, payload: Record<string, unknown>) =>
      run(AGENT_HOOK, [event, "--adapter", "claude-code"], payload, root, {
        HARNERY_AGENT_COORD_BYPASS_STOP: "1",
      });
    expect(
      runHook("session-start", { session_id: owner, cwd: root, source: "startup" }).status,
    ).toBe(0);
    const instanceId = readLiveCoordinationRows(root)[0]?.instance_id;
    if (!instanceId) throw new Error("session owner was not projected");
    const cachePath = join(root, ".harnery", "active", `${instanceId}.json`);
    const seed = (extra: Record<string, unknown>) =>
      writeFileSync(
        cachePath,
        JSON.stringify({
          ...readLiveCoordinationRow(root, instanceId),
          instance_id: instanceId,
          suggested_session_name: name,
          session_title_surface: "t3-code",
          session_title_client_thread: "thread-1",
          ...extra,
        }),
        "utf8",
      );
    seed({});

    const mint = runHook("post-tool-use", {
      session_id: owner,
      cwd: root,
      tool_name: "Bash",
      tool_use_id: "set-task-tool",
      tool_response: {
        output: JSON.stringify({ suggested_session_name: name, first_of_session: true }),
      },
    });
    expect(mint.stdout).toContain("Session title required.");
    expect(mint.stdout).toContain(tool);
    expect(mint.stdout).not.toContain("Session name display required.");

    const pre = (id: string, toolName: string, toolInput: unknown) =>
      runHook("pre-tool-use", {
        session_id: owner,
        cwd: root,
        tool_name: toolName,
        tool_use_id: id,
        tool_input: toolInput,
      });
    const load = pre("load", "ToolSearch", { query: `select:${tool}` });
    expect(load.stdout).not.toContain('"permissionDecision":"deny"');
    const renameInput = { action: "rename", title: name };
    expect(pre("rename", tool, renameInput).stdout).not.toContain('"permissionDecision":"deny"');

    // Readable evidence that shows no name block: an unrelated tool is refused
    // with the rename instruction.
    const transcript = join(root, "transcript.jsonl");
    writeFileSync(
      transcript,
      `${JSON.stringify({
        type: "user",
        message: {
          content: [
            {
              type: "tool_result",
              content: JSON.stringify({ first_of_session: true, suggested_session_name: name }),
            },
          ],
        },
      })}\n${JSON.stringify({
        type: "assistant",
        message: { content: [{ type: "text", text: "Starting before the title." }] },
      })}\n`,
    );
    const denied = runHook("pre-tool-use", {
      session_id: owner,
      cwd: root,
      transcript_path: transcript,
      tool_name: "Bash",
      tool_use_id: "too-soon",
      tool_input: { command: "echo too-soon" },
    });
    expect(denied.stdout).toContain('"permissionDecision":"deny"');
    expect(denied.stdout).toContain("Session title required.");
    expect(denied.stdout).toContain("agents suggest-name --json");

    const renamed = runHook("post-tool-use", {
      session_id: owner,
      cwd: root,
      tool_name: tool,
      tool_use_id: "rename-done",
      tool_input: renameInput,
      tool_response: JSON.stringify({ threadId: "thread-1", action: "rename", title: name }),
    });
    expect(renamed.status).toBe(0);
    expect(renamed.stdout).not.toContain('"hookEventName":"PostToolUse"');
    const row = readLiveCoordinationRow(root, instanceId);
    expect(row?.session_title_applied_for).toBe(name);
    expect(row?.session_name_seen_for).toBe(name);

    // A mid-session name after the applied title is recorded as shown and
    // nothing is asked of the agent.
    const later = "Agent Maya - Something else";
    seed({ suggested_session_name: later, session_title_applied_for: name });
    const quiet = runHook("pre-tool-use", {
      session_id: owner,
      cwd: root,
      transcript_path: transcript,
      tool_name: "Bash",
      tool_use_id: "after-applied",
      tool_input: { command: "echo ok" },
    });
    expect(quiet.stdout).not.toContain('"permissionDecision":"deny"');
    expect(quiet.stdout).not.toContain(later);
    expect(readLiveCoordinationRow(root, instanceId)?.session_name_seen_for).toBe(later);
  });

  test("a T3 done rename keeps the thread's current title and stamps what was written", () => {
    const root = candidateRoot();
    const owner = "t3-done-owner";
    const start = "Agent A - x";
    const owed = "[DONE] Agent A - x";
    const own = "[DONE] My own title";
    const read = "mcp__t3-code__t3_thread_read";
    const tool = "mcp__t3-code__t3_thread_update";
    const runHook = (event: string, payload: Record<string, unknown>) =>
      run(AGENT_HOOK, [event, "--adapter", "claude-code"], payload, root, {
        HARNERY_AGENT_COORD_BYPASS_STOP: "1",
      });
    expect(
      runHook("session-start", { session_id: owner, cwd: root, source: "startup" }).status,
    ).toBe(0);
    const instanceId = readLiveCoordinationRows(root)[0]?.instance_id;
    if (!instanceId) throw new Error("session owner was not projected");
    writeFileSync(
      join(root, ".harnery", "active", `${instanceId}.json`),
      JSON.stringify({
        ...readLiveCoordinationRow(root, instanceId),
        instance_id: instanceId,
        suggested_session_name: owed,
        session_name_display_requested_for: owed,
        session_title_surface: "t3-code",
        session_title_client_thread: "thread-1",
        session_title_applied_for: start,
      }),
      "utf8",
    );
    const pre = (id: string, toolName: string, toolInput: unknown, extra = {}) =>
      runHook("pre-tool-use", {
        session_id: owner,
        cwd: root,
        tool_name: toolName,
        tool_use_id: id,
        tool_input: toolInput,
        ...extra,
      });
    const post = (id: string, toolName: string, toolInput: unknown, toolResponse: unknown) =>
      runHook("post-tool-use", {
        session_id: owner,
        cwd: root,
        tool_name: toolName,
        tool_use_id: id,
        tool_input: toolInput,
        tool_response: toolResponse,
      });

    const load = pre("load", "ToolSearch", { query: `select:${read},${tool}` });
    expect(load.stdout).not.toContain('"permissionDecision":"deny"');
    const readInput = { threadId: "thread-1", limit: 1, maxCharsPerItem: 1 };
    expect(pre("read", read, readInput).stdout).not.toContain('"permissionDecision":"deny"');

    // The allowed read carries no bounded reminder; an ordinary tool does.
    const readResult = JSON.stringify({ thread: { id: "thread-1", title: "My own title" } });
    const afterRead = post("read", read, readInput, readResult);
    expect(afterRead.status).toBe(0);
    expect(afterRead.stdout).not.toContain('"hookEventName":"PostToolUse"');
    const ordinary = post("work", "Bash", { command: "ls" }, "ok");
    expect(ordinary.stdout).toContain("Session title still pending.");
    expect(ordinary.stdout).toContain(read);

    const transcript = join(root, "transcript.jsonl");
    writeFileSync(
      transcript,
      `${JSON.stringify({
        type: "user",
        message: {
          content: [
            {
              type: "tool_result",
              content: JSON.stringify({ name_reminted: true, suggested_session_name: owed }),
            },
          ],
        },
      })}\n${JSON.stringify({
        type: "assistant",
        message: { content: [{ type: "text", text: "Wrapping up." }] },
      })}\n`,
    );
    const denied = pre(
      "too-soon",
      "Bash",
      { command: "echo too-soon" },
      { transcript_path: transcript },
    );
    expect(denied.stdout).toContain('"permissionDecision":"deny"');
    expect(denied.stdout).toContain("t3_thread_read");
    expect(denied.stdout).toContain(owed);

    const renameInput = { action: "rename", title: own };
    expect(pre("rename", tool, renameInput).stdout).not.toContain('"permissionDecision":"deny"');
    const renamed = post(
      "rename",
      tool,
      renameInput,
      JSON.stringify({ threadId: "thread-1", action: "rename", title: own }),
    );
    expect(renamed.status).toBe(0);
    expect(renamed.stdout).not.toContain('"hookEventName":"PostToolUse"');
    const row = readLiveCoordinationRow(root, instanceId);
    expect(row?.session_title_applied_for).toBe(own);
    expect(row?.session_name_seen_for).toBe(owed);

    const after = pre("after", "Bash", { command: "echo ok" }, { transcript_path: transcript });
    expect(after.stdout).not.toContain('"permissionDecision":"deny"');
    const quiet = post("after", "Bash", { command: "echo ok" }, "ok");
    expect(quiet.stdout).not.toContain('"hookEventName":"PostToolUse"');
  });

  test("a failed T3 rename falls back to the name block, which then closes the title", () => {
    const root = candidateRoot();
    const owner = "t3-fallback-owner";
    const name = "Agent Maya - Auth refactor";
    const tool = "mcp__t3-code__t3_thread_update";
    const runHook = (event: string, payload: Record<string, unknown>) =>
      run(AGENT_HOOK, [event, "--adapter", "claude-code"], payload, root, {
        HARNERY_AGENT_COORD_BYPASS_STOP: "1",
      });
    expect(
      runHook("session-start", { session_id: owner, cwd: root, source: "startup" }).status,
    ).toBe(0);
    const instanceId = readLiveCoordinationRows(root)[0]?.instance_id;
    if (!instanceId) throw new Error("session owner was not projected");
    writeFileSync(
      join(root, ".harnery", "active", `${instanceId}.json`),
      JSON.stringify({
        ...readLiveCoordinationRow(root, instanceId),
        instance_id: instanceId,
        suggested_session_name: name,
        session_name_display_requested_for: name,
        session_title_surface: "t3-code",
        session_title_client_thread: "thread-1",
      }),
      "utf8",
    );

    const failed = runHook("post-tool-use-failure", {
      session_id: owner,
      cwd: root,
      tool_name: tool,
      tool_use_id: "rename-failed",
      tool_input: { action: "rename", title: name },
      error: "tool unavailable",
    });
    expect(failed.status).toBe(0);
    expect(failed.stdout).toContain('"hookEventName":"PostToolUseFailure"');
    expect(failed.stdout).toContain("Session name display required.");
    expect(readLiveCoordinationRow(root, instanceId)?.session_title_fallback_for).toBe(name);

    const transcript = join(root, "transcript.jsonl");
    const mintResult = {
      type: "user",
      message: {
        content: [
          {
            type: "tool_result",
            content: JSON.stringify({ first_of_session: true, suggested_session_name: name }),
          },
        ],
      },
    };
    writeFileSync(
      transcript,
      `${JSON.stringify(mintResult)}\n${JSON.stringify({
        type: "assistant",
        message: { content: [{ type: "text", text: "No block yet." }] },
      })}\n`,
    );
    const denied = runHook("pre-tool-use", {
      session_id: owner,
      cwd: root,
      transcript_path: transcript,
      tool_name: "Bash",
      tool_use_id: "too-soon",
      tool_input: { command: "echo too-soon" },
    });
    expect(denied.stdout).toContain('"permissionDecision":"deny"');
    expect(denied.stdout).toContain("Session name display required.");
    expect(denied.stdout).not.toContain("Session title required.");

    writeFileSync(
      transcript,
      `${JSON.stringify(mintResult)}\n${JSON.stringify({
        type: "assistant",
        message: { content: [{ type: "text", text: `\`\`\`\n${name}\n\`\`\`` }] },
      })}\n`,
    );
    const allowed = runHook("pre-tool-use", {
      session_id: owner,
      cwd: root,
      transcript_path: transcript,
      tool_name: "Bash",
      tool_use_id: "after-display",
      tool_input: { command: "echo allowed" },
    });
    expect(allowed.stdout).not.toContain('"permissionDecision":"deny"');
    expect(readLiveCoordinationRow(root, instanceId)?.session_name_seen_for).toBe(name);
  });

  test("Cursor records response evidence and never treats later narration as an omission", () => {
    const root = candidateRoot("cursor");
    const owner = "cursor-session-name-owner";
    const name = "Agent Maya - Auth refactor";
    const runHook = (event: string, payload: Record<string, unknown>) =>
      run(AGENT_HOOK, [event, "--adapter", "cursor"], payload, root, {
        HARNERY_AGENT_COORD_BYPASS_STOP: "1",
      });

    expect(
      runHook("session-start", {
        conversation_id: owner,
        generation_id: "cursor-name-start",
        hook_event_name: "sessionStart",
      }).status,
    ).toBe(0);
    expect(
      runHook("user-prompt-submit", {
        conversation_id: owner,
        generation_id: "cursor-name-turn",
        hook_event_name: "beforeSubmitPrompt",
        prompt: "private prompt",
      }).status,
    ).toBe(0);
    const instanceId = readLiveCoordinationRows(root)[0]?.instance_id;
    if (!instanceId) throw new Error("Cursor owner was not projected");
    const cachePath = join(root, ".harnery", "active", `${instanceId}.json`);
    mkdirSync(dirname(cachePath), { recursive: true });
    writeFileSync(
      cachePath,
      JSON.stringify({
        ...readLiveCoordinationRow(root, instanceId),
        instance_id: instanceId,
        suggested_session_name: name,
      }),
      "utf8",
    );

    const narration = runHook("pre-tool-use", {
      conversation_id: owner,
      generation_id: "cursor-name-narration",
      hook_event_name: "preToolUse",
      agent_message: "I will inspect the project now.",
      tool_name: "Grep",
      tool_use_id: "cursor-after-later-narration",
      tool_input: { pattern: "example" },
    });
    expect(narration.status).toBe(0);
    expect(narration.stdout).not.toContain('"permission":"deny"');
    expect(readLiveCoordinationRow(root, instanceId)?.session_name_seen_for).toBeUndefined();

    const response = runHook("after-agent-response", {
      conversation_id: owner,
      generation_id: "cursor-name-response",
      hook_event_name: "afterAgentResponse",
      text: `\`\`\`\n${name}\n\`\`\`\n\n\`\`\`\n┌─ agent-Maya status\n│ PRIVATE_CURSOR_REPLY_BODY │\n└───────────────────────────┘\n\`\`\``,
    });
    expect(response.status).toBe(0);
    expect(readLiveCoordinationRow(root, instanceId)?.session_name_seen_for).toBe(name);

    const stop = runHook("stop", {
      conversation_id: owner,
      generation_id: "cursor-name-stop",
      hook_event_name: "stop",
      status: "completed",
    });
    expect(stop.status).toBe(0);
    const terminal = readLedgerV3(root)
      .events.map(({ event }) => event)
      .reverse()
      .find((event) => event.event_type === "turn.completed");
    expect(terminal?.payload).toMatchObject({
      ritual: {
        status_box_present_strict: { state: "observed", value: true },
      },
    });
    expect(JSON.stringify(readLedgerV3(root))).not.toContain("PRIVATE_CURSOR_REPLY_BODY");
    expect(JSON.stringify(readHookProducerStateV3(root, "cursor", owner))).not.toContain(
      "PRIVATE_CURSOR_REPLY_BODY",
    );

    const allowed = runHook("pre-tool-use", {
      conversation_id: owner,
      generation_id: "cursor-name-tool",
      hook_event_name: "preToolUse",
      agent_message: "Continuing after the displayed title.",
      tool_name: "Shell",
      tool_use_id: "cursor-after-display",
      tool_input: { command: "echo allowed" },
    });
    expect(allowed.status).toBe(0);
    expect(allowed.stdout).not.toContain('"permission":"deny"');
    expect(readLiveCoordinationRow(root, instanceId)?.session_name_seen_for).toBe(name);
  });

  test("Cursor closes a latch its first post-mint turn missed, whatever the fence label", () => {
    const root = candidateRoot("cursor");
    const owner = "cursor-late-display-owner";
    const name = "Agent Maya - Auth refactor";
    const runHook = (event: string, payload: Record<string, unknown>) =>
      run(AGENT_HOOK, [event, "--adapter", "cursor"], payload, root, {
        HARNERY_AGENT_COORD_BYPASS_STOP: "1",
      });

    expect(
      runHook("session-start", {
        conversation_id: owner,
        generation_id: "late-display-start",
        hook_event_name: "sessionStart",
      }).status,
    ).toBe(0);
    expect(
      runHook("user-prompt-submit", {
        conversation_id: owner,
        generation_id: "late-display-turn",
        hook_event_name: "beforeSubmitPrompt",
        prompt: "private prompt",
      }).status,
    ).toBe(0);
    const instanceId = readLiveCoordinationRows(root)[0]?.instance_id;
    if (!instanceId) throw new Error("Cursor owner was not projected");
    const cachePath = join(root, ".harnery", "active", `${instanceId}.json`);
    mkdirSync(dirname(cachePath), { recursive: true });
    writeFileSync(
      cachePath,
      JSON.stringify({
        ...readLiveCoordinationRow(root, instanceId),
        instance_id: instanceId,
        suggested_session_name: name,
      }),
      "utf8",
    );

    // The mint turn runs tools with no name block. Cursor supplies no
    // transcript, so this can never become an omission, and every tool in the
    // batch has to run rather than a subset.
    for (const [index, message] of ["", "Reading the plan first.", ""].entries()) {
      const batched = runHook("pre-tool-use", {
        conversation_id: owner,
        generation_id: "late-display-batch",
        hook_event_name: "preToolUse",
        ...(message ? { agent_message: message } : {}),
        tool_name: "Read",
        tool_use_id: `late-display-batch-${index}`,
        tool_input: { target_file: "README.md" },
      });
      expect(batched.status).toBe(0);
      expect(batched.stdout).not.toContain('"permission":"deny"');
    }
    expect(readLiveCoordinationRow(root, instanceId)?.session_name_seen_for).toBeUndefined();

    // A later reply opens with the block. A labelled fence renders the same
    // single title line, so it closes the latch the first turn missed.
    const response = runHook("after-agent-response", {
      conversation_id: owner,
      generation_id: "late-display-response",
      hook_event_name: "afterAgentResponse",
      text: `\`\`\`txt\n${name}\n\`\`\`\n\nNow continuing the work.`,
    });
    expect(response.status).toBe(0);
    expect(readLiveCoordinationRow(root, instanceId)?.session_name_seen_for).toBe(name);

    const after = runHook("pre-tool-use", {
      conversation_id: owner,
      generation_id: "late-display-after",
      hook_event_name: "preToolUse",
      tool_name: "Write",
      tool_use_id: "late-display-write",
      tool_input: { target_file: join(root, "notes.md"), contents: "ok" },
    });
    expect(after.status).toBe(0);
    expect(after.stdout).not.toContain('"permission":"deny"');
  });

  test("Cursor stamps a parallel batch that opens with the block and survives title drift", () => {
    const root = candidateRoot("cursor");
    const owner = "cursor-drift-owner";
    const asked = "Agent Maya - Auth refactor";
    const drifted = "Agent Maya - Session naming";
    const runHook = (event: string, payload: Record<string, unknown>) =>
      run(AGENT_HOOK, [event, "--adapter", "cursor"], payload, root, {
        HARNERY_AGENT_COORD_BYPASS_STOP: "1",
      });

    expect(
      runHook("session-start", {
        conversation_id: owner,
        generation_id: "drift-start",
        hook_event_name: "sessionStart",
      }).status,
    ).toBe(0);
    expect(
      runHook("user-prompt-submit", {
        conversation_id: owner,
        generation_id: "drift-turn",
        hook_event_name: "beforeSubmitPrompt",
        prompt: "private prompt",
      }).status,
    ).toBe(0);
    const instanceId = readLiveCoordinationRows(root)[0]?.instance_id;
    if (!instanceId) throw new Error("Cursor owner was not projected");
    const cachePath = join(root, ".harnery", "active", `${instanceId}.json`);
    mkdirSync(dirname(cachePath), { recursive: true });
    const seedCache = (row: Record<string, unknown>) =>
      writeFileSync(
        cachePath,
        JSON.stringify({
          ...readLiveCoordinationRow(root, instanceId),
          instance_id: instanceId,
          ...row,
        }),
        "utf8",
      );

    // One message opens with the block and then requests several tools. The
    // leading tool carries the narration; its siblings carry none.
    seedCache({ suggested_session_name: asked, session_name_display_requested_for: asked });
    const lead = runHook("pre-tool-use", {
      conversation_id: owner,
      generation_id: "drift-batch",
      hook_event_name: "preToolUse",
      agent_message: `\`\`\`\n${asked}\n\`\`\`\n\nStarting the sweep.`,
      tool_name: "Read",
      tool_use_id: "drift-batch-lead",
      tool_input: { target_file: "README.md" },
    });
    expect(lead.status).toBe(0);
    expect(lead.stdout).not.toContain('"permission":"deny"');
    expect(readLiveCoordinationRow(root, instanceId)?.session_name_seen_for).toBe(asked);
    for (const index of [1, 2]) {
      const sibling = runHook("pre-tool-use", {
        conversation_id: owner,
        generation_id: "drift-batch",
        hook_event_name: "preToolUse",
        tool_name: "Grep",
        tool_use_id: `drift-batch-sibling-${index}`,
        tool_input: { pattern: "example" },
      });
      expect(sibling.status).toBe(0);
      expect(sibling.stdout).not.toContain('"permission":"deny"');
    }

    // Now the title changes after the agent was asked for the old one. The
    // display it was handed still closes the new latch, stamped against the
    // pending title so nothing stays permanently owed.
    seedCache({
      suggested_session_name: drifted,
      session_name_display_requested_for: asked,
    });
    expect(readLiveCoordinationRow(root, instanceId)?.session_name_seen_for).not.toBe(drifted);
    const response = runHook("after-agent-response", {
      conversation_id: owner,
      generation_id: "drift-response",
      hook_event_name: "afterAgentResponse",
      text: `\`\`\`\n${asked}\n\`\`\`\n\nContinuing.`,
    });
    expect(response.status).toBe(0);
    expect(readLiveCoordinationRow(root, instanceId)?.session_name_seen_for).toBe(drifted);

    const after = runHook("pre-tool-use", {
      conversation_id: owner,
      generation_id: "drift-after",
      hook_event_name: "preToolUse",
      tool_name: "Write",
      tool_use_id: "drift-write",
      tool_input: { target_file: join(root, "notes.md"), contents: "ok" },
    });
    expect(after.status).toBe(0);
    expect(after.stdout).not.toContain('"permission":"deny"');
  });

  test("Cursor fails open when its readable transcript omits mint results", () => {
    const root = candidateRoot("cursor");
    const owner = "cursor-assistant-only-transcript-owner";
    const name = "Agent Maya - Auth refactor";
    const runHook = (event: string, payload: Record<string, unknown>) =>
      run(AGENT_HOOK, [event, "--adapter", "cursor"], payload, root, {
        HARNERY_AGENT_COORD_BYPASS_STOP: "1",
      });

    expect(
      runHook("session-start", {
        conversation_id: owner,
        generation_id: "assistant-only-start",
        hook_event_name: "sessionStart",
      }).status,
    ).toBe(0);
    const instanceId = readLiveCoordinationRows(root)[0]?.instance_id;
    if (!instanceId) throw new Error("Cursor owner was not projected");
    const cachePath = join(root, ".harnery", "active", `${instanceId}.json`);
    mkdirSync(dirname(cachePath), { recursive: true });
    writeFileSync(
      cachePath,
      JSON.stringify({
        ...readLiveCoordinationRow(root, instanceId),
        instance_id: instanceId,
        suggested_session_name: name,
      }),
      "utf8",
    );

    // Cursor persists a readable agent transcript that contains assistant
    // messages and tool requests but no tool-result row for the name mint.
    // That surface cannot prove whether the first post-mint reply was valid.
    const transcript = join(root, "cursor-agent-transcript.jsonl");
    writeFileSync(
      transcript,
      `${[
        {
          role: "user",
          message: { content: [{ type: "text", text: "Review the repository." }] },
        },
        {
          role: "assistant",
          message: {
            content: [
              { type: "text", text: `\`\`\`\n${name}\n\`\`\`` },
              {
                type: "tool_use",
                name: "Read",
                input: { path: "README.md" },
              },
            ],
          },
        },
      ]
        .map((row) => JSON.stringify(row))
        .join("\n")}\n`,
    );

    const allowed = runHook("pre-tool-use", {
      conversation_id: owner,
      generation_id: "assistant-only-turn",
      hook_event_name: "preToolUse",
      transcript_path: transcript,
      tool_name: "Grep",
      tool_use_id: "assistant-only-grep",
      tool_input: { pattern: "example" },
    });
    expect(allowed.status).toBe(0);
    expect(allowed.stdout).not.toContain('"permission":"deny"');
    expect(readLiveCoordinationRow(root, instanceId)?.session_name_seen_for).toBeUndefined();
  });

  test("Codex SessionEnd queues the end; a detached worker records it and clears the pid map", async () => {
    const root = candidateRoot("codex");
    const owner = "codex-session-end-owner";
    const runHook = (event: string, payload: Record<string, unknown>) =>
      run(AGENT_HOOK, [event, "--adapter", "codex"], payload, root, {
        HARNERY_AGENT_COORD_BYPASS_STOP: "1",
      });

    expect(
      runHook("session-start", {
        session_id: owner,
        thread_id: owner,
        cwd: root,
        source: "startup",
      }).status,
    ).toBe(0);
    const instanceId = readLiveCoordinationRows(root)[0]?.instance_id;
    if (!instanceId) throw new Error("Codex owner was not projected");
    const row = join(root, ".harnery", "pid-map", "999999");
    writeFileSync(row, `${instanceId}\tfixture\n`);

    expect(
      runHook("session-end", { session_id: owner, thread_id: owner, cwd: root, reason: "exit" })
        .status,
    ).toBe(0);
    await waitFor(() => !existsSync(row), 15_000);
    expect(existsSync(row)).toBeFalse();
    expect(
      readLedgerV3(root).events.filter(({ event }) => event.event_type === "session.ended"),
    ).toHaveLength(1);
    expect(readLiveCoordinationRow(root, instanceId)).toBeNull();

    // Codex kills this hook after three seconds, so the recording itself, with
    // its many disk flushes, must belong to the worker.
    const states = () =>
      Object.fromEntries(
        readFileSync(join(root, ".harnery", "logs", "agent-hook-debug", "active.jsonl"), "utf8")
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line))
          .filter((record) => record.event === "agent_hook.completed")
          .map((record) => [record.fields.hook_name, record.fields.v3_state]),
      );
    await waitFor(() => "session-end-tail" in states());
    expect(states()).toMatchObject({ "session-end": "spooled", "session-end-tail": "drained" });
  });

  test("a Codex end whose worker never ran is recorded by the next session start", () => {
    const root = candidateRoot("codex");
    const { start, queueEnd, tail } = codexEndFixture(root);
    const lost = start("codex-lost-end");
    queueEnd("codex-lost-end");
    expect(readLiveCoordinationRow(root, lost)).not.toBeNull();
    start("codex-other-session");
    expect(readLiveCoordinationRow(root, lost)).toBeNull();

    // The same session comes back before its worker gets to run.
    const resumed = start("codex-resumed");
    const queue = queueEnd("codex-resumed");
    expect(start("codex-resumed")).toBe(resumed);
    const row = join(root, ".harnery", "pid-map", "999999");
    writeFileSync(row, `${resumed}\tfixture\n`);
    expect(tail(resumed, queue)).toBe(0);
    expect(readLiveCoordinationRow(root, resumed)).not.toBeNull();
    expect(existsSync(row)).toBeTrue();
    const events = readLedgerV3(root).events.map(({ event }) => event);
    expect(events.filter((event) => event.event_type === "session.ended")).toHaveLength(2);
    expect(events.filter((event) => event.event_type === "session.started")).toHaveLength(4);
  });

  test("Codex preserves ordered display and stays silent when its transcript is unavailable", () => {
    const root = candidateRoot("codex");
    const owner = "codex-session-name-owner";
    const name = "Agent Maya - Auth refactor";
    const runHook = (event: string, payload: Record<string, unknown>) =>
      run(AGENT_HOOK, [event, "--adapter", "codex"], payload, root, {
        HARNERY_AGENT_COORD_BYPASS_STOP: "1",
      });

    expect(
      runHook("session-start", {
        session_id: owner,
        thread_id: owner,
        cwd: root,
        source: "startup",
      }).status,
    ).toBe(0);
    const instanceId = readLiveCoordinationRows(root)[0]?.instance_id;
    if (!instanceId) throw new Error("Codex owner was not projected");
    const cachePath = join(root, ".harnery", "active", `${instanceId}.json`);
    mkdirSync(dirname(cachePath), { recursive: true });
    writeFileSync(
      cachePath,
      JSON.stringify({
        ...readLiveCoordinationRow(root, instanceId),
        instance_id: instanceId,
        suggested_session_name: name,
      }),
      "utf8",
    );

    const unavailable = runHook("pre-tool-use", {
      session_id: owner,
      thread_id: owner,
      cwd: root,
      agent_message: "Codex hook metadata is not authoritative assistant transcript text.",
      tool_name: "Bash",
      tool_use_id: "codex-unflushed-display",
      tool_input: { command: "echo allowed-with-pending-verification" },
    });
    expect(unavailable.status).toBe(0);
    expect(unavailable.stdout).not.toContain('"permissionDecision":"deny"');
    expect(unavailable.stdout).not.toContain("pending session-name display");
    expect(readLiveCoordinationRow(root, instanceId)?.session_name_seen_for).toBeUndefined();

    const unavailableAgain = runHook("pre-tool-use", {
      session_id: owner,
      thread_id: owner,
      cwd: root,
      tool_name: "Bash",
      tool_use_id: "codex-still-unavailable",
      tool_input: { command: "echo still-allowed-with-pending-verification" },
    });
    expect(unavailableAgain.stdout).not.toContain('"permissionDecision":"deny"');
    expect(unavailableAgain.stdout).not.toContain("pending session-name display");

    const transcript = join(root, "codex-rollout.jsonl");
    const block = `\`\`\`\n${name}\n\`\`\``;
    writeFileSync(
      transcript,
      `${[
        {
          type: "response_item",
          payload: {
            type: "custom_tool_call_output",
            output: [
              {
                type: "input_text",
                text: JSON.stringify({ first_of_session: true, suggested_session_name: name }),
              },
            ],
          },
        },
        { type: "event_msg", payload: { type: "agent_message", message: block } },
        {
          type: "response_item",
          payload: {
            type: "message",
            role: "assistant",
            content: [{ type: "output_text", text: block }],
          },
        },
        {
          type: "response_item",
          payload: {
            type: "message",
            role: "assistant",
            content: [{ type: "output_text", text: "Continuing with the repository review." }],
          },
        },
        { type: "event_msg", payload: { type: "user_message", message: "Continue." } },
      ]
        .map((row) => JSON.stringify(row))
        .join("\n")}\n`,
    );
    const allowed = runHook("pre-tool-use", {
      session_id: owner,
      thread_id: owner,
      cwd: root,
      transcript_path: transcript,
      tool_name: "Bash",
      tool_use_id: "codex-after-display",
      tool_input: { command: "echo allowed" },
    });
    expect(allowed.status).toBe(0);
    expect(allowed.stdout).not.toContain('"permissionDecision":"deny"');
    expect(readLiveCoordinationRow(root, instanceId)?.session_name_seen_for).toBe(name);

    const repeated = runHook("pre-tool-use", {
      session_id: owner,
      thread_id: owner,
      cwd: root,
      tool_name: "Bash",
      tool_use_id: "codex-after-stamp",
      tool_input: { command: "echo still-allowed" },
    });
    expect(repeated.stdout).not.toContain('"permissionDecision":"deny"');
    expect(repeated.stdout).not.toContain("transcript is unavailable or not flushed yet");
  });

  test("Claude desktop name observation allows streamed text and diagnoses unavailable transcripts", () => {
    const root = candidateRoot();
    const owner = "desktop-name-observer";
    const name = "Agent Maya - Auth refactor";
    const hook = (event: string, payload: Record<string, unknown>) =>
      run(
        AGENT_HOOK,
        [event, "--adapter", "claude-code"],
        { session_id: owner, cwd: root, ...payload },
        root,
      );
    expect(hook("session-start", { source: "startup" }).status).toBe(0);
    const instanceId = readLiveCoordinationRows(root)[0]?.instance_id;
    if (!instanceId) throw new Error("Missing owner");
    writeFileSync(
      join(root, ".harnery/active", `${instanceId}.json`),
      JSON.stringify({
        ...readLiveCoordinationRow(root, instanceId),
        suggested_session_name: name,
      }),
    );
    const transcript = join(root, "desktop.jsonl");
    const mint = {
      type: "user",
      message: {
        content: [
          {
            type: "tool_result",
            content: JSON.stringify({ first_of_session: true, suggested_session_name: name }),
          },
        ],
      },
    };
    for (const corrupt of [false, true]) {
      if (corrupt) writeFileSync(transcript, "{broken\n");
      const result = hook("pre-tool-use", {
        transcript_path: transcript,
        tool_name: "Bash",
        tool_use_id: `cat-${corrupt}`,
        tool_input: { command: "cat README.md" },
      });
      expect(result.status).toBe(0);
      expect(result.stdout).not.toContain('"permissionDecision":"deny"');
      expect(result.stderr).toContain(corrupt ? "transcript_parse_error" : "missing_transcript");
      expect(result.stderr).toContain("without display enforcement");
      expect(readLiveCoordinationRow(root, instanceId)?.session_name_seen_for).toBeUndefined();
      hook("user-prompt-submit", { prompt: "Continue", transcript_path: transcript });
      hook("stop", { transcript_path: transcript, last_assistant_message: "Done" });
      const events = readLedgerV3(root, { authority: "candidate" }).events.map(
        ({ event }) => event,
      );
      const terminal = events.filter((event) => event.event_type === "turn.completed").at(-1);
      expect(terminal?.payload).toMatchObject({
        ritual: {
          session_name: {
            state: "expected_but_missing",
            reason: corrupt ? "transcript_parse_error" : "missing_transcript",
          },
        },
      });
    }
    writeFileSync(
      transcript,
      `${[
        mint,
        { type: "assistant", message: { content: [{ type: "text", text: "Working first." }] } },
      ]
        .map((row) => JSON.stringify(row))
        .join("\n")}\n`,
    );
    const denied = hook("pre-tool-use", {
      transcript_path: transcript,
      tool_name: "Read",
      tool_use_id: "bad-display",
      tool_input: { file_path: join(root, "README.md") },
    });
    expect(denied.stdout).toContain('"permissionDecision":"deny"');
    writeFileSync(
      transcript,
      `${[
        mint,
        {
          type: "assistant",
          message: {
            id: "streamed",
            content: [{ type: "thinking", thinking: "fixture reasoning" }],
          },
        },
        {
          type: "assistant",
          message: { id: "streamed", content: [{ type: "text", text: `\`\`\`\n${name}\n\`\`\`` }] },
        },
        {
          type: "assistant",
          message: {
            id: "streamed",
            content: [{ type: "tool_use", name: "Bash", input: { command: "cat README.md" } }],
          },
        },
      ]
        .map((row) => JSON.stringify(row))
        .join("\n")}\n`,
    );
    const allowed = hook("pre-tool-use", {
      transcript_path: transcript,
      tool_name: "Bash",
      tool_use_id: "good-display",
      tool_input: { command: "cat README.md" },
    });
    expect(allowed.status).toBe(0);
    expect(allowed.stdout).not.toContain('"permissionDecision":"deny"');
    expect(readLiveCoordinationRow(root, instanceId)?.session_name_seen_for).toBe(name);
  });
  test("Codex still denies a readable malformed session-name display", () => {
    const root = candidateRoot("codex");
    const owner = "codex-malformed-session-name-owner";
    const name = "Agent Maya - Auth refactor";
    const runHook = (event: string, payload: Record<string, unknown>) =>
      run(AGENT_HOOK, [event, "--adapter", "codex"], payload, root, {
        HARNERY_AGENT_COORD_BYPASS_STOP: "1",
      });
    expect(
      runHook("session-start", {
        session_id: owner,
        thread_id: owner,
        cwd: root,
        source: "startup",
      }).status,
    ).toBe(0);
    const instanceId = readLiveCoordinationRows(root)[0]?.instance_id;
    if (!instanceId) throw new Error("Codex owner was not projected");
    const cachePath = join(root, ".harnery", "active", `${instanceId}.json`);
    writeFileSync(
      cachePath,
      JSON.stringify({
        ...readLiveCoordinationRow(root, instanceId),
        instance_id: instanceId,
        suggested_session_name: name,
      }),
      "utf8",
    );
    const transcript = join(root, "codex-malformed-rollout.jsonl");
    writeFileSync(
      transcript,
      `${[
        {
          type: "response_item",
          payload: {
            type: "custom_tool_call_output",
            output: [
              {
                type: "input_text",
                text: JSON.stringify({ first_of_session: true, suggested_session_name: name }),
              },
            ],
          },
        },
        {
          type: "response_item",
          payload: {
            type: "message",
            role: "assistant",
            content: [{ type: "output_text", text: `Starting now.\n\`\`\`\n${name}\n\`\`\`` }],
          },
        },
      ]
        .map((row) => JSON.stringify(row))
        .join("\n")}\n`,
    );
    const denied = runHook("pre-tool-use", {
      session_id: owner,
      thread_id: owner,
      cwd: root,
      transcript_path: transcript,
      tool_name: "Bash",
      tool_use_id: "codex-malformed-display",
      tool_input: { command: "echo denied" },
    });
    expect(denied.stdout).toContain('"permissionDecision":"deny"');
    expect(denied.stdout).toContain("agents suggest-name --json");
    expect(readLiveCoordinationRow(root, instanceId)?.session_name_seen_for).toBeUndefined();
  });

  test("candidate hooks record a complete canonical V3 lifecycle", () => {
    const root = candidateRoot();
    const owner = "candidate-owner";
    const outputs: string[] = [];
    const hook = (event: string, payload: Record<string, unknown>) => {
      const result = run(AGENT_HOOK, [event, "--adapter", "claude-code"], payload, root, {
        HARNERY_AGENT_COORD_BYPASS_STOP: "1",
      });
      expect(result.status).toBe(0);
      outputs.push(result.stdout, result.stderr);
    };

    hook("session-start", {
      session_id: owner,
      cwd: root,
      source: "startup",
      hook_event_name: "SessionStart",
    });
    hook("user-prompt-submit", {
      session_id: owner,
      cwd: root,
      prompt: "continue",
      hook_event_name: "UserPromptSubmit",
    });
    hook("pre-tool-use", {
      session_id: owner,
      cwd: root,
      tool_name: "Bash",
      tool_use_id: "candidate-command",
      tool_input: { command: "echo candidate" },
      hook_event_name: "PreToolUse",
    });
    hook("post-tool-use", {
      session_id: owner,
      cwd: root,
      tool_name: "Bash",
      tool_use_id: "candidate-command",
      tool_input: { command: "echo candidate" },
      tool_response: "candidate",
      hook_event_name: "PostToolUse",
    });
    hook("post-tool-use-failure", {
      session_id: owner,
      cwd: root,
      tool_name: "Edit",
      tool_use_id: "candidate-edit",
      tool_input: { file_path: join(root, "candidate.ts") },
      tool_response: "failed",
      hook_event_name: "PostToolUseFailure",
    });
    hook("stop", {
      session_id: owner,
      cwd: root,
      last_assistant_message: "done",
      hook_event_name: "Stop",
    });
    hook("session-end", {
      session_id: owner,
      cwd: root,
      reason: "exit",
      hook_event_name: "SessionEnd",
    });

    expect(outputs.join("\n")).not.toContain("error");
    const ledger = readLedgerV3(root);
    expect(ledger.complete).toBeTrue();
    expect(ledger.diagnostics).toEqual([]);
    expect(ledger.events.some(({ event }) => event.event_type === "session.started")).toBeTrue();
    expect(ledger.events.some(({ event }) => event.event_type === "session.ended")).toBeTrue();
    const completedTool = ledger.events
      .map(({ event }) => event)
      .find((event) => event.event_type === "tool.completed" && event.payload.tool.name === "Bash");
    if (completedTool?.event_type !== "tool.completed") throw new Error("tool terminal missing");
    expect(completedTool.payload.duration_ms.state).toBe("observed");
    const completedTurn = ledger.events
      .map(({ event }) => event)
      .find((event) => event.event_type === "turn.completed");
    expect(
      completedTurn?.event_type === "turn.completed" && completedTurn.payload.ritual,
    ).toMatchObject({
      status_box_present: { state: "observed", value: false },
      session_name: { state: "observed", value: { required: false, present: false } },
    });
    expect(ledger.events.length).toBeGreaterThan(2);
  });

  test("Claude Code Stop enforcement blocks from structural V3 ritual evidence", () => {
    const root = candidateRoot();
    const owner = "stop-enforcement-owner";
    const hook = (event: string, payload: Record<string, unknown>) => {
      const result = run(AGENT_HOOK, [event, "--adapter", "claude-code"], payload, root);
      expect(result.status).toBe(0);
    };

    hook("session-start", { session_id: owner, cwd: root, source: "startup" });
    hook("user-prompt-submit", {
      session_id: owner,
      cwd: root,
      prompt: "read one file",
    });
    hook("pre-tool-use", {
      session_id: owner,
      cwd: root,
      tool_name: "Read",
      tool_use_id: "enforcement-read",
      tool_input: { file_path: join(root, "seed.txt") },
    });
    hook("post-tool-use", {
      session_id: owner,
      cwd: root,
      tool_name: "Read",
      tool_use_id: "enforcement-read",
      tool_response: "",
    });
    const stop = run(
      AGENT_HOOK,
      ["stop", "--adapter", "claude-code"],
      {
        session_id: owner,
        cwd: root,
        last_assistant_message: "done",
      },
      root,
    );

    // A session that never declared a task is refused once (ADR 0266). The
    // missing status and reply box are healed by the hook, so the refusal
    // names only the task.
    expect(stop.status).toBe(2);
    expect(stop.stdout).toBe("");
    expect(stop.stderr).toContain("did not declare what you are working on");
    expect(stop.stderr).not.toContain("end-of-turn status");
    // The rule id appears only on the last line, which telemetry reads.
    expect(stop.stderr.trimEnd().split("\n").at(-1)).toBe(
      "[agent-hook stop]: rule=stop-hook.rule_3_3",
    );
    expect(stop.stderr.trimEnd().split("\n").slice(0, -1).join("\n")).not.toContain("stop-hook.");
    const terminal = readLedgerV3(root)
      .events.map(({ event }) => event)
      .find((event) => event.event_type === "turn.completed");
    expect(terminal?.event_type === "turn.completed" && terminal.payload.ritual).toMatchObject({
      status_box_present: { state: "observed", value: false },
    });
  });

  test(
    "Stop rechecks an owned path changed after guarded status and permits later clean work",
    () => {
      const root = candidateRoot();
      const owner = `stop-git-owner-${randomUUID()}`;
      const turnId = "owned-path-finalization-turn";
      writeFileSync(
        join(root, ".harnery", "config.jsonc"),
        JSON.stringify({ agents: { requireGitFinalization: true } }),
      );
      const hook = (event: string, payload: Record<string, unknown> = {}) =>
        run(
          AGENT_HOOK,
          [event, "--adapter", "claude-code"],
          { session_id: owner, cwd: root, turn_id: turnId, ...payload },
          root,
        );
      const coord = (args: string[]) =>
        run(HARN, args, {}, root, { HARNERY_AGENT_COORD_SESSION_ID: owner });
      const gitChecks = () =>
        readFileSync(join(root, ".harnery", "logs", "agent-hook-debug", "active.jsonl"), "utf8")
          .trim()
          .split("\n")
          .map((line) => (JSON.parse(line) as { fields?: Record<string, unknown> }).fields)
          .filter((fields) => fields?.effect === "stop-git-finalization");

      try {
        expect(hook("session-start", { source: "startup" }).status).toBe(0);
        expect(hook("user-prompt-submit", { prompt: "Verify the owned file" }).status).toBe(0);
        expect(
          hook("pre-tool-use", {
            tool_name: "Bash",
            tool_use_id: "set-task",
            tool_input: { command: "harn agents set-task Verify owned file" },
          }).status,
        ).toBe(0);
        const task = coord(["agents", "set-task", "Verify owned file", "--session-id", owner]);
        expect(task.status).toBe(0);
        const name = (JSON.parse(task.stdout) as { suggested_session_name: string })
          .suggested_session_name;
        const transcript = join(root, "owned-path-transcript.jsonl");
        writeFileSync(
          transcript,
          `${[
            {
              type: "user",
              message: { content: [{ type: "tool_result", content: task.stdout }] },
            },
            {
              type: "assistant",
              message: { content: [{ type: "text", text: `\`\`\`\n${name}\n\`\`\`` }] },
            },
          ]
            .map((row) => JSON.stringify(row))
            .join("\n")}\n`,
        );
        expect(
          hook("post-tool-use", {
            transcript_path: transcript,
            tool_name: "Bash",
            tool_use_id: "set-task",
            tool_response: task.stdout,
          }).status,
        ).toBe(0);

        const seed = join(root, "seed.txt");
        const write = {
          transcript_path: transcript,
          tool_name: "Write",
          tool_use_id: "claim-clean-seed",
          tool_input: { file_path: seed, content: "seed\n" },
        };
        const allowedWrite = hook("pre-tool-use", write);
        expect(allowedWrite.status).toBe(0);
        expect(allowedWrite.stdout).not.toContain('"permissionDecision":"deny"');
        writeFileSync(seed, "seed\n");
        expect(hook("post-tool-use", { ...write, tool_response: "written" }).status).toBe(0);
        expect(readLiveCoordinationRows(root)[0]?.files_touched).toContain("seed.txt");

        const statusTool = {
          transcript_path: transcript,
          tool_name: "Bash",
          tool_use_id: "guarded-status",
          tool_input: { command: "harn agents status --end-turn" },
        };
        expect(hook("pre-tool-use", statusTool).status).toBe(0);
        const status = coord(["agents", "status", "--end-turn", "--session-id", owner]);
        expect(status.status).toBe(0);
        expect(status.stdout).toContain("┌─ agent-");
        expect(hook("post-tool-use", { ...statusTool, tool_response: status.stdout }).status).toBe(
          0,
        );
        const earlierBox = `\`\`\`\n${status.stdout.trim()}\n\`\`\``;

        // No later tool event can invalidate the earlier witness; Stop must
        // inspect the owned path itself to catch this intervening write.
        writeFileSync(seed, "changed after closing status\n");
        const dirtyStop = hook("stop", {
          transcript_path: transcript,
          last_assistant_message: earlierBox,
          stop_hook_active: false,
        });
        expect(dirtyStop.status).toBe(2);
        expect(dirtyStop.stderr).toContain("seed.txt");
        expect(gitChecks().at(-1)).toMatchObject({
          effect: "stop-git-finalization",
          state: "observed",
          ok: false,
        });

        writeFileSync(seed, "seed\n");
        const read = {
          transcript_path: transcript,
          tool_name: "Read",
          tool_use_id: "harmless-later-read",
          tool_input: { file_path: seed },
        };
        expect(hook("pre-tool-use", read).status).toBe(0);
        expect(hook("post-tool-use", { ...read, tool_response: "seed\n" }).status).toBe(0);
        const cleanStop = hook("stop", {
          transcript_path: transcript,
          last_assistant_message: earlierBox,
          stop_hook_active: true,
        });
        expect(cleanStop.stderr).toBe("");
        expect(cleanStop.status).toBe(0);
        expect(gitChecks().at(-1)).toMatchObject({
          effect: "stop-git-finalization",
          state: "observed",
          ok: true,
        });
      } finally {
        clearRemediationCount(owner);
      }
    },
    windowsSlack(30_000),
  );

  test("Claude Stop runs a missing status check itself and shows the box", () => {
    const root = candidateRoot();
    const owner = "zia-remediation-owner";
    const turnId = "zia-original-turn";
    const hook = (event: string, payload: Record<string, unknown>) =>
      run(AGENT_HOOK, [event, "--adapter", "claude-code"], payload, root);
    const coord = (args: string[]) =>
      run(HARN, args, {}, root, { HARNERY_AGENT_COORD_SESSION_ID: owner });

    expect(hook("session-start", { session_id: owner, cwd: root, source: "startup" }).status).toBe(
      0,
    );
    expect(
      hook("user-prompt-submit", {
        session_id: owner,
        cwd: root,
        turn_id: turnId,
        prompt: "inventory the pages",
      }).status,
    ).toBe(0);

    expect(
      hook("pre-tool-use", {
        session_id: owner,
        cwd: root,
        turn_id: turnId,
        tool_name: "Bash",
        tool_use_id: "set-task",
        tool_input: { command: "harn agents set-task Inventory pages" },
      }).status,
    ).toBe(0);
    const taskResult = coord(["agents", "set-task", "Inventory pages", "--session-id", owner]);
    expect(taskResult.status).toBe(0);
    const taskPayload = JSON.parse(taskResult.stdout) as { suggested_session_name?: string };
    expect(taskPayload.suggested_session_name).toMatch(/^Agent /);
    const transcript = join(root, "zia-transcript.jsonl");
    writeFileSync(
      transcript,
      `${JSON.stringify({
        type: "user",
        message: {
          content: [{ type: "tool_result", content: taskResult.stdout }],
        },
      })}\n${JSON.stringify({
        type: "assistant",
        message: {
          content: [
            {
              type: "text",
              text: `\`\`\`\n${taskPayload.suggested_session_name}\n\`\`\`\nInventory complete.`,
            },
          ],
        },
      })}\n`,
      "utf8",
    );
    expect(
      hook("post-tool-use", {
        session_id: owner,
        cwd: root,
        turn_id: turnId,
        tool_name: "Bash",
        tool_use_id: "set-task",
        tool_response: taskResult.stdout,
      }).status,
    ).toBe(0);

    // The status check never ran: the hook runs it itself, allows the stop,
    // and shows the box to the person (ADR 0266).
    const firstStop = hook("stop", {
      session_id: owner,
      cwd: root,
      turn_id: turnId,
      transcript_path: transcript,
      last_assistant_message: "Inventory complete.",
      stop_hook_active: false,
    });
    expect(firstStop.stderr).toBe("");
    expect(firstStop.status).toBe(0);
    const shown = JSON.parse(firstStop.stdout.trim()) as { systemMessage?: string };
    expect(shown.systemMessage).toContain("┌─ agent-");

    const events = readLedgerV3(root).events.map(({ event }) => event);
    expect(events.filter((event) => event.event_type === "coord.task_changed")).toHaveLength(1);
    const statuses = events.filter((event) => event.event_type === "coord.status_observed");
    expect(statuses).toHaveLength(1);
    // This fixture does not require Git finalization, so the repair runs the
    // ordinary status and never imposes the commit-and-push check.
    expect(statuses[0]?.event_type === "coord.status_observed" && statuses[0].payload.status).toBe(
      "box_checked",
    );
  });

  test("a Claude reply with no tool call ends without status, paste, or task", () => {
    const root = candidateRoot();
    const owner = "sterling-prose-owner";
    const turnId = "sterling-prose-turn";
    const hook = (event: string, payload: Record<string, unknown>) =>
      run(AGENT_HOOK, [event, "--adapter", "claude-code"], payload, root);

    expect(hook("session-start", { session_id: owner, cwd: root, source: "startup" }).status).toBe(
      0,
    );
    expect(
      hook("user-prompt-submit", {
        session_id: owner,
        cwd: root,
        turn_id: turnId,
        prompt: "say hello",
      }).status,
    ).toBe(0);
    const stop = hook("stop", {
      session_id: owner,
      cwd: root,
      turn_id: turnId,
      last_assistant_message: "Hello.",
      stop_hook_active: false,
    });
    expect(stop.stderr).toBe("");
    expect(stop.status).toBe(0);
    expect(readLedgerV3(root).events.map(({ event }) => event.event_type)).not.toContain(
      "coord.task_changed",
    );
  });

  test(
    "Claude name recovery supersedes a failed display across a resumed day boundary",
    () => {
      const root = candidateRoot();
      const owner = `name-recovery-${randomUUID()}`;
      const turnId = "resumed-name-recovery";
      const hook = (event: string, payload: Record<string, unknown>) =>
        run(
          AGENT_HOOK,
          [event, "--adapter", "claude-code"],
          {
            session_id: owner,
            cwd: root,
            turn_id: turnId,
            ...payload,
          },
          root,
        );
      const coord = (args: string[]) =>
        run(HARN, [...args, "--session-id", owner], {}, root, {
          HARNERY_AGENT_COORD_SESSION_ID: owner,
        });
      const transcript = join(root, "resumed-name.jsonl");
      const rows: Record<string, unknown>[] = [];
      const append = (row: Record<string, unknown>) => {
        rows.push(row);
        writeFileSync(transcript, `${rows.map((value) => JSON.stringify(value)).join("\n")}\n`);
      };
      try {
        expect(hook("session-start", { source: "startup" }).status).toBe(0);
        expect(hook("user-prompt-submit", { prompt: "complete the work" }).status).toBe(0);
        const task = coord(["agents", "set-task", "Resume recovery"]);
        expect(task.status).toBe(0);
        const name = JSON.parse(task.stdout).suggested_session_name as string;
        expect(name).toMatch(/^Agent /);
        append({
          type: "user",
          timestamp: "2026-09-11T23:59:00Z",
          message: {
            content: [{ type: "tool_result", content: task.stdout }],
          },
        });
        append({
          type: "assistant",
          timestamp: "2026-09-11T23:59:01Z",
          message: {
            content: [{ type: "text", text: "Working before displaying the name." }],
          },
        });
        // Every hook/CLI invocation above and below runs in a separate process.
        expect(
          hook("session-start", { source: "resume", transcript_path: transcript }).status,
        ).toBe(0);
        expect(hook("user-prompt-submit", { prompt: "continue after resume" }).status).toBe(0);
        expect(coord(["agents", "set-task", "Resume recovery"]).status).toBe(0);
        expect(
          hook("pre-tool-use", {
            transcript_path: transcript,
            tool_name: "Bash",
            tool_use_id: "resume-status",
            tool_input: { command: "harn agents status" },
          }).status,
        ).toBe(0);
        const status = coord(["agents", "status"]);
        expect(status.status).toBe(0);
        expect(
          hook("post-tool-use", {
            transcript_path: transcript,
            tool_name: "Bash",
            tool_use_id: "resume-status",
            tool_response: status.stdout,
          }).status,
        ).toBe(0);
        const firstStop = hook("stop", {
          transcript_path: transcript,
          last_assistant_message: `\`\`\`\n${status.stdout.trim()}\n\`\`\``,
          stop_hook_active: false,
        });
        expect(firstStop).toMatchObject({ status: 2 });
        expect(firstStop.stderr).toContain("rule=stop-hook.session_name");

        for (let block = 2; block <= DEFAULT_STOP_REMEDIATION_CAP; block += 1) {
          const unchanged = hook("stop", {
            transcript_path: transcript,
            last_assistant_message: `\`\`\`\n${status.stdout.trim()}\n\`\`\``,
            stop_hook_active: true,
          });
          expect(unchanged.status).toBe(2);
          expect(unchanged.stderr).toContain("rule=stop-hook.session_name");
        }
        const exhausted = hook("stop", {
          transcript_path: transcript,
          last_assistant_message: `\`\`\`\n${status.stdout.trim()}\n\`\`\``,
          stop_hook_active: true,
        });
        expect(exhausted.status).toBe(0);
        expect(
          readFileSync(join(root, ".harnery", "logs", "agent-hook-debug", "active.jsonl"), "utf8"),
        ).toContain('"blocked_rule":"stop-hook.session_name"');

        // Repeating the title late cannot repair the first post-mint reply.
        append({
          type: "assistant",
          timestamp: "2026-09-12T00:00:01Z",
          message: {
            content: [{ type: "text", text: `\`\`\`\n${name}\n\`\`\`` }],
          },
        });
        const stale = hook("pre-tool-use", {
          transcript_path: transcript,
          tool_name: "Read",
          tool_use_id: "stale-name-read",
          tool_input: { file_path: join(root, "seed.txt") },
        });
        expect(stale.stdout).toContain('"permissionDecision":"deny"');
        expect(firstStop.stderr).toContain("agents suggest-name --json");

        const retry = coord(["agents", "suggest-name", "--json"]);
        expect(retry.status).toBe(0);
        expect(JSON.parse(retry.stdout)).toMatchObject({
          session_name_retry: true,
          suggested_session_name: name,
        });
        append({
          type: "user",
          timestamp: "2026-09-12T00:00:02Z",
          message: {
            content: [{ type: "tool_result", content: retry.stdout }],
          },
        });
        append({
          type: "assistant",
          timestamp: "2026-09-12T00:00:03Z",
          message: {
            content: [{ type: "text", text: `\`\`\`\n${name}\n\`\`\`` }],
          },
        });
        const recovered = hook("pre-tool-use", {
          transcript_path: transcript,
          tool_name: "Read",
          tool_use_id: "recovered-name-read",
          tool_input: { file_path: join(root, "seed.txt") },
        });
        expect(recovered.status).toBe(0);
        expect(recovered.stdout).not.toContain('"permissionDecision":"deny"');
        expect(readLiveCoordinationRows(root)[0]?.session_name_seen_for).toBe(name);
        const nextStop = hook("stop", {
          transcript_path: transcript,
          last_assistant_message: `\`\`\`\n${status.stdout.trim()}\n\`\`\``,
          stop_hook_active: true,
        });
        expect(nextStop.status).toBe(0);
        expect(nextStop.stderr).not.toContain("rule=stop-hook.session_name");
        expect(JSON.parse(coord(["agents", "suggest-name", "--json"]).stdout)).toMatchObject({
          session_name_retry: false,
        });
      } finally {
        clearRemediationCount(owner);
      }
    },
    windowsSlack(15_000),
  );

  test("Claude accepted name survives a later-day resume in a fresh hook process", () => {
    const root = candidateRoot();
    const owner = `accepted-name-resume-${randomUUID()}`;
    const hook = (event: string, payload: Record<string, unknown>) =>
      run(
        AGENT_HOOK,
        [event, "--adapter", "claude-code"],
        {
          session_id: owner,
          cwd: root,
          ...payload,
        },
        root,
      );
    expect(hook("session-start", { source: "startup" }).status).toBe(0);
    const task = run(
      HARN,
      ["agents", "set-task", "Accepted resume", "--session-id", owner],
      {},
      root,
    );
    expect(task.status).toBe(0);
    const name = JSON.parse(task.stdout).suggested_session_name as string;
    const row = readLiveCoordinationRows(root)[0];
    if (!row) throw new Error("session row missing");
    writeFileSync(
      join(root, ".harnery", "active", `${row.instance_id}.json`),
      JSON.stringify({
        ...row,
        session_name_seen_for: name,
        session_name_seen_at: "2026-09-11T23:59:59Z",
      }),
    );
    expect(hook("session-start", { source: "resume" }).status).toBe(0);
    const resumed = readLiveCoordinationRows(root)[0];
    expect(resumed?.instance_id).toBe(row.instance_id);
    expect(resumed?.suggested_session_name).toBe(name);
    expect(resumed?.session_name_seen_for).toBe(name);
    const retry = run(HARN, ["agents", "suggest-name", "--json", "--session-id", owner], {}, root);
    expect(retry.status).toBe(0);
    expect(JSON.parse(retry.stdout)).toMatchObject({ session_name_retry: false });
    const nextTool = hook("pre-tool-use", {
      tool_name: "Read",
      tool_use_id: "accepted-resume-read",
      tool_input: { file_path: join(root, "seed.txt") },
    });
    expect(nextTool.status).toBe(0);
    expect(nextTool.stdout).not.toContain('"permissionDecision":"deny"');
  });

  test(
    "Claude Stop cap releases an unsatisfied cycle with a retained diagnostic",
    () => {
      const root = candidateRoot();
      const owner = `cap-owner-${randomUUID()}`;
      const turnId = "unsatisfied-remediation-turn";
      const hook = (event: string, payload: Record<string, unknown>) =>
        run(AGENT_HOOK, [event, "--adapter", "claude-code"], payload, root);

      try {
        expect(
          hook("session-start", { session_id: owner, cwd: root, source: "startup" }).status,
        ).toBe(0);
        expect(
          hook("user-prompt-submit", {
            session_id: owner,
            cwd: root,
            turn_id: turnId,
            prompt: "never paste the required box",
          }).status,
        ).toBe(0);
        for (const phase of ["pre-tool-use", "post-tool-use"]) {
          expect(
            hook(phase, {
              session_id: owner,
              cwd: root,
              turn_id: turnId,
              tool_name: "Read",
              tool_use_id: "cap-read",
              tool_input: { file_path: join(root, "seed.txt") },
              ...(phase === "post-tool-use" ? { tool_response: "" } : {}),
            }).status,
          ).toBe(0);
        }

        for (let block = 1; block <= DEFAULT_STOP_REMEDIATION_CAP; block += 1) {
          const denied = hook("stop", {
            session_id: owner,
            cwd: root,
            turn_id: turnId,
            last_assistant_message: "Still no box.",
            stop_hook_active: block > 1,
          });
          expect(denied.status).toBe(2);
        }
        const released = hook("stop", {
          session_id: owner,
          cwd: root,
          turn_id: turnId,
          last_assistant_message: "Still no box.",
          stop_hook_active: true,
        });
        expect(released.status).toBe(0);

        const diagnostics = readFileSync(
          join(root, ".harnery", "logs", "agent-hook-debug", "active.jsonl"),
          "utf8",
        )
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line) as Record<string, unknown>);
        const exhausted = diagnostics
          .reverse()
          .find(
            (record) =>
              record.event === "agent_hook.diagnostic" &&
              (record.fields as Record<string, unknown> | undefined)?.skipped ===
                "stop-remediation-cap-exhausted",
          );
        expect(exhausted).toMatchObject({
          event: "agent_hook.diagnostic",
          fields: {
            skipped: "stop-remediation-cap-exhausted",
            // A never-declared task is the one ritual refusal left (ADR 0266),
            // and its first cycle still runs to the cap.
            blocked_rule: "stop-hook.rule_3_3",
            blocked_count: DEFAULT_STOP_REMEDIATION_CAP + 1,
            session_id: owner,
          },
        });
        expect((exhausted?.fields as Record<string, unknown>)?.remediation_cycle_anchor).toMatch(
          /^tid_/,
        );
      } finally {
        clearRemediationCount(owner);
      }
    },
    windowsSlack(15_000),
  );

  test("stop hook completes an explicit end queued by its own open tool span", () => {
    const root = candidateRoot();
    const owner = "deferred-end-owner";
    const hook = (event: string, payload: Record<string, unknown>) => {
      const result = run(AGENT_HOOK, [event, "--adapter", "claude-code"], payload, root, {
        HARNERY_AGENT_COORD_BYPASS_STOP: "1",
      });
      expect(result.status).toBe(0);
    };
    hook("session-start", { session_id: owner, cwd: root, source: "startup" });
    hook("user-prompt-submit", { session_id: owner, cwd: root, prompt: "finish" });
    hook("pre-tool-use", {
      session_id: owner,
      cwd: root,
      tool_name: "Bash",
      tool_use_id: "end-tool",
      tool_input: { command: "harn agents status --end-turn --end-session" },
    });
    const state = readHookProducerStateV3(root, "claude-code", owner);
    if (!state) throw new Error("producer state missing");
    expect(
      requestSessionEndExplicitV3({
        coordRoot: root,
        instance_id: state.instance_id,
        generation_id: state.generation_id,
        coordination_finalized: true,
      }).state,
    ).toBe("queued");
    hook("post-tool-use", {
      session_id: owner,
      cwd: root,
      tool_name: "Bash",
      tool_use_id: "end-tool",
      tool_input: { command: "harn agents status --end-turn --end-session" },
      tool_response: "queued",
    });
    hook("stop", {
      session_id: owner,
      cwd: root,
      last_assistant_message: "done",
    });
    expect(readHookProducerStateV3(root, "claude-code", owner)?.terminal).toBeTrue();
    expect(listSessionFinalizationRequestsV3(root)[0]).toMatchObject({
      trigger: "explicit_end",
      status: "completed",
    });
    expect(
      readLedgerV3(root).events.filter(({ event }) => event.event_type === "session.ended"),
    ).toHaveLength(1);
  });

  test("Cursor prompt bootstrap names, routes, and ends one authoritative session", () => {
    const root = candidateRoot("cursor");
    const owner = "cursor-current-owner";
    const staleAgent = "cursor-stale-agent";
    const hook = (event: string, payload: Record<string, unknown>) => {
      const result = run(AGENT_HOOK, [event, "--adapter", "cursor"], payload, root, {
        HARNERY_AGENT_COORD_BYPASS_STOP: "1",
      });
      expect(result.status).toBe(0);
      expect(`${result.stdout}\n${result.stderr}`).not.toContain("error");
    };

    hook("user-prompt-submit", {
      conversation_id: owner,
      generation_id: "cursor-prompt-generation",
      prompt: "run two commands and end",
      hook_event_name: "beforeSubmitPrompt",
    });
    hook("pre-tool-use", {
      agent_id: staleAgent,
      conversation_id: owner,
      generation_id: "cursor-tool-generation",
      tool_name: "Shell",
      tool_use_id: "cursor-end-tool",
      tool_input: { command: "harn agents status --end-turn --end-session" },
      hook_event_name: "preToolUse",
    });

    const state = readHookProducerStateV3(root, "cursor", owner);
    if (!state) throw new Error("Cursor producer state missing");
    expect(readLiveCoordinationRows(root)[0]?.name).toMatch(/^[A-Z][a-z]+$/);
    expect(
      requestSessionEndExplicitV3({
        coordRoot: root,
        instance_id: state.instance_id,
        generation_id: state.generation_id,
        coordination_finalized: true,
      }).state,
    ).toBe("queued");

    hook("post-tool-use", {
      agent_id: staleAgent,
      conversation_id: owner,
      generation_id: "cursor-tool-generation",
      tool_name: "Shell",
      tool_use_id: "cursor-end-tool",
      tool_input: { command: "harn agents status --end-turn --end-session" },
      tool_response: "queued",
      hook_event_name: "postToolUse",
    });
    hook("stop", {
      conversation_id: owner,
      generation_id: "cursor-stop-generation",
      last_assistant_message: "done",
      hook_event_name: "stop",
    });

    expect(readHookProducerStateV3(root, "cursor", owner)?.terminal).toBeTrue();
    expect(listSessionFinalizationRequestsV3(root)[0]).toMatchObject({
      trigger: "explicit_end",
      status: "completed",
    });
    const events = readLedgerV3(root).events.map(({ event }) => event);
    expect(events.filter((event) => event.event_type === "tool.requested")).toHaveLength(1);
    expect(events.filter((event) => event.event_type === "tool.completed")).toHaveLength(1);
    expect(
      events
        .filter(
          (event) => event.event_type === "turn.started" || event.event_type === "turn.completed",
        )
        .map((event) => ("turn_id" in event.scope ? event.scope.turn_id : undefined)),
    ).toEqual([state.current_turn_id, state.current_turn_id]);
    expect(JSON.stringify(events)).not.toContain(staleAgent);

    const history = readFileSync(join(root, ".harnery", ".name-history"), "utf8");
    expect(history).toContain(owner);
    expect(readLiveCoordinationRows(root)).toHaveLength(0);
    const terminalName = JSON.parse(history.trim().split("\n").at(-1)!) as { name?: string };
    expect(terminalName.name).toMatch(/^[A-Z][a-z]+$/);
  });

  test("a claude-code dispatch carrying a Cursor payload records nothing", () => {
    const root = candidateRoot();
    // Cursor's dual dispatch pipes its own payload (top-level cursor_version
    // envelope) into the Claude Code hook file. That twin must not record.
    const result = run(
      AGENT_HOOK,
      ["session-start", "--adapter", "claude-code"],
      {
        conversation_id: "cursor-twin-owner",
        session_id: "cursor-twin-owner",
        generation_id: "cursor-twin-owner",
        hook_event_name: "sessionStart",
        model: "cursor-grok-4.5-high",
        cursor_version: "2026.08.11-e8db854",
        workspace_roots: [root],
        transcript_path: null,
      },
      root,
    );
    expect(result.status).toBe(0);
    const ledger = readLedgerV3(root);
    expect(ledger.events.some(({ event }) => event.event_type === "session.started")).toBeFalse();
  });

  test("a mid-flight Claude Code prompt mints a pool name onto the cache", () => {
    const root = candidateRoot();
    const owner = "f60993f5-5a32-4d5a-bd8f-825bca29167e";
    expect(
      run(
        AGENT_HOOK,
        ["user-prompt-submit", "--adapter", "claude-code"],
        {
          session_id: owner,
          cwd: root,
          prompt: "continue",
          hook_event_name: "UserPromptSubmit",
        },
        root,
        { HARNERY_AGENT_COORD_BYPASS_STOP: "1" },
      ).status,
    ).toBe(0);

    const history = readFileSync(join(root, ".harnery", ".name-history"), "utf8");
    expect(history).toContain(owner);
    const minted = [...history.matchAll(/"name":"([A-Z][a-z]+)"/g)].map((match) => match[1]);
    expect(minted.at(-1)).toMatch(/^[A-Z][a-z]+$/);

    expect(
      run(
        AGENT_HOOK,
        ["session-start", "--adapter", "claude-code"],
        { session_id: owner, cwd: root, source: "startup" },
        root,
        { HARNERY_AGENT_COORD_BYPASS_STOP: "1" },
      ).status,
    ).toBe(0);
    const laterHistory = readFileSync(join(root, ".harnery", ".name-history"), "utf8");
    const laterNames = [...laterHistory.matchAll(/"name":"([A-Z][a-z]+)"/g)].map(
      (match) => match[1],
    );
    expect(new Set(laterNames)).toEqual(new Set(minted));
  });
});

/** A Codex session whose end is queued the way the hook leaves it, with no worker started. */
function codexEndFixture(root: string) {
  const hook = (args: string[], payload: Record<string, unknown> = {}) =>
    run(AGENT_HOOK, [...args, "--adapter", "codex"], payload, root).status;
  return {
    start(session: string): string {
      const payload = { session_id: session, thread_id: session, cwd: root, source: "startup" };
      expect(hook(["session-start"], payload)).toBe(0);
      const row = readLiveCoordinationRow(root, session);
      if (!row) throw new Error(`${session} was not projected`);
      return row.instance_id;
    },
    queueEnd(session: string): string {
      const route = resolveLiveEventLedgerRouteV3(root);
      if (route.state !== "v3") throw new Error("expected a V3 route");
      const queued = recordLiveHookSignalV3({
        coordRoot: root,
        route,
        eventName: "session-end",
        payload: { session_id: session, raw: {} },
        adapter: "codex",
        instanceId: session,
        queue_only: true,
      });
      if (queued.state !== "spooled" || !queued.session_hash) throw new Error("not queued");
      return queued.session_hash;
    },
    tail: (instanceId: string, queue: string) =>
      hook(["session-end-tail", "--instance-id", instanceId, "--session-queue", queue]),
  };
}

function candidateRoot(
  adapter: "claude-code" | "codex" | "cursor" | "opencode" = "claude-code",
): string {
  const root = mkdtempSync(join(tmpdir(), "harn-hook-v3-route-"));
  roots.push(root);
  mkdirSync(join(root, ".harnery", "active"), { recursive: true });
  mkdirSync(join(root, ".harnery", "pid-map"), { recursive: true });
  writeFileSync(join(root, ".harnery", ".lock"), "");
  symlinkSync(HARNERY_DIR, join(root, "harnery"));
  const git = (args: string[]) =>
    spawnSync("git", args, { cwd: root, encoding: "utf8", stdio: "ignore" });
  git(["init", "-q"]);
  git(["config", "user.email", "test@example.com"]);
  git(["config", "user.name", "Test"]);
  writeFileSync(join(root, "seed.txt"), "seed\n");
  git(["add", "seed.txt"]);
  git(["commit", "-qm", "seed"]);

  const keys = loadOrCreateFingerprintKeyStoreV3(root);
  const manifest = buildCandidateGenesisManifestV3({
    profile: {
      initial_schema_digest: EVENT_V3_SCHEMA_DIGEST,
      contract_source_digest: sha256V3("contract"),
      harnery_commit: "fixture",
      host_repository_commit: "fixture",
      producer_build_ids: ["build_fixture"],
      adapter_capability_profile_digests: [
        `sha256:${adapterCapabilityProfileDigestV3(adapter).slice(4)}`,
      ],
      config_digest: sha256V3("config"),
      canonicalizer_version: "harnery-jcs-nfc-v1",
      fingerprint_version: "hmac-sha256-v1",
      privacy_key_epoch: keys.active_epoch_id,
      candidate_created_at: "2026-08-16T18:00:00.000Z",
    },
    root_id: "root_fixture",
    instance_id: "inst_cutover",
    producer: {
      producer_id: "prd_cutover",
      boot_id: "boot_cutover",
      sequence: 1,
      build_id: "build_fixture",
      platform: "linux",
    },
  });
  const manifestPath = join(root, EVENT_V3_GENESIS_MANIFEST);
  mkdirSync(dirname(manifestPath), { recursive: true, mode: 0o700 });
  writeFileSync(manifestPath, `${canonicalJsonV3(manifest)}\n`, { mode: 0o600 });
  expect(repairEventV3ControlPair(root).state).toBe("candidate");
  return root;
}

/**
 * Stand in for a bundled coord binary under HARNERY_BIN_DIR. POSIX spawns the
 * extensionless script; Windows spawns its `.mjs` sibling with the runtime
 * (spawnCoordBinSync), so the same probe is written in both forms.
 */
function writeFakeCoordBin(dir: string, name: string, posix: string, js: string): void {
  writeFileSync(join(dir, name), posix, "utf8");
  chmodSync(join(dir, name), 0o755);
  writeFileSync(
    join(dir, `${name}.mjs`),
    `import { appendFileSync } from "node:fs";\n${js}`,
    "utf8",
  );
}

function enablePromptContextProvider(root: string): void {
  writeFileSync(
    join(root, ".harnery", "config.jsonc"),
    JSON.stringify({ hooks: { promptContext: { enabled: true } } }),
    "utf8",
  );
  const base = join(root, "scripts", "hooks", "harness", "extensions", "prompt-context");
  // Windows cannot start the extensionless script; its provider form is `.js`.
  const executable = process.platform === "win32" ? `${base}.js` : base;
  mkdirSync(dirname(executable), { recursive: true });
  writeFileSync(
    executable,
    `#!/usr/bin/env node
let input = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => { input += chunk; });
process.stdin.on("end", () => {
  JSON.parse(input);
  process.stdout.write(JSON.stringify({
    schema: "harnery.prompt-context-result/v1",
    provider_id: "fixture-provider",
    context: "PROMPT_CONTEXT_FIXTURE",
    matched: 1,
    succeeded: 1,
    failed: 0,
    reason_codes: ["fixture_match"]
  }));
});
`,
    { mode: 0o755 },
  );
  chmodSync(executable, 0o755);
}

function run(
  bin: string,
  args: string[],
  payload: Record<string, unknown>,
  root: string,
  extraEnv: Record<string, string> = {},
): { stdout: string; stderr: string; status: number | null } {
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
    "T3CODE_THREAD_ID",
  ]) {
    delete env[key];
  }
  // Windows has no POSIX shell for the bin wrappers; run the TypeScript entry
  // each wrapper execs, with this runtime.
  const native = process.platform === "win32";
  const result = spawnSync(
    native ? process.execPath : "bash",
    [native ? ENTRY[bin] : bin, ...args],
    {
      input: Object.keys(payload).length > 0 ? JSON.stringify(payload) : "",
      cwd: root,
      encoding: "utf8",
      env: { ...env, HARNERY_COORD_ROOT_OVERRIDE: root, ...extraEnv },
    },
  );
  return { stdout: result.stdout ?? "", stderr: result.stderr ?? "", status: result.status };
}

async function waitFor(predicate: () => boolean, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await Bun.sleep(50);
  }
  throw new Error(`condition not met within ${timeoutMs}ms`);
}
