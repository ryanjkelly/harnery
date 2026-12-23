import { describe, expect, test } from "bun:test";
import { worktreeReason } from "./worktree-guard.ts";

const T3 = "mcp__t3-code__";

describe("worktree guard", () => {
  const blocked: [string, unknown, string][] = [
    [`${T3}delegate_task`, { task: "x", isolation: "worktree" }, "without `isolation`"],
    ["mcp__t3_code__delegate_task", { task: "x", isolation: "worktree" }, "without `isolation`"],
    ["MCP:delegate_task", { task: "x", isolation: "worktree" }, "without `isolation`"],
    [`${T3}delegate_task`, '{"task":"x","isolation":"worktree"}', "without `isolation`"],
    ["Agent", { prompt: "x", isolation: "worktree" }, "without `isolation`"],
    [
      `${T3}t3_thread_launch`,
      { title: "x", workspaceStrategy: { type: "worktree", baseRef: "origin/main" } },
      "Omit `workspaceStrategy`",
    ],
    [`${T3}t3_worktree_handoff`, { branch: "x" }, "this checkout"],
    ["EnterWorktree", {}, "this checkout"],
    ["EnterWorktree", { name: "x" }, "this checkout"],
    [
      `${T3}schedule_task`,
      { prompt: "x", bindToCurrentThread: false, freshSession: true },
      "`bindToCurrentThread` to true",
    ],
    [`${T3}schedule_task`, { prompt: "x", projectId: "other" }, "a thread in that project"],
    ["Workflow", { script: "await agent('x', { isolation: 'worktree' })" }, "without `isolation`"],
    ["Bash", { command: "git worktree add ../x -b y" }, "this checkout"],
    ["Bash", { command: "command git worktree add ../x" }, "this checkout"],
    ["Bash", { command: "cd app && git -C sub worktree add ../x" }, "this checkout"],
    ["Bash", { command: "bash -lc 'git worktree add ../x'" }, "this checkout"],
    ["functions.exec_command", { cmd: "git worktree add ../x" }, "this checkout"],
  ];
  for (const [tool, input, hint] of blocked) {
    test(`blocks ${tool} ${JSON.stringify(input)}`, () => {
      const reason = worktreeReason(tool, input);
      expect(reason).toContain(hint);
      expect(reason).toContain("HARNERY_ALLOW_WORKTREE=1 git worktree add");
    });
  }

  const allowed: [string, unknown][] = [
    [`${T3}delegate_task`, { task: "mention isolation worktree" }],
    [`${T3}delegate_task`, { task: "x", isolation: "shared" }],
    ["Agent", { prompt: "x" }],
    ["Agent", { prompt: "x", isolation: "remote" }],
    [`${T3}t3_thread_launch`, { title: "x" }],
    [`${T3}t3_thread_launch`, { title: "x", workspaceStrategy: { type: "root" } }],
    [
      `${T3}t3_thread_launch`,
      { title: "x", workspaceStrategy: { type: "existing_worktree", worktreePath: "/w" } },
    ],
    ["EnterWorktree", { path: "/w" }],
    [`${T3}schedule_task`, { prompt: "x" }],
    [`${T3}schedule_task`, { prompt: "x", bindToCurrentThread: true, freshSession: true }],
    [`${T3}schedule_task`, { scheduledTaskId: "a", projectId: "p", prompt: "x" }],
    [`${T3}schedule_task`, { scheduledTaskId: "a", enabled: false, bindToCurrentThread: false }],
    ["Workflow", { script: "await agent('explain worktree isolation')" }],
    ["Workflow", { name: "saved" }],
    ["Bash", { command: "git worktree add --help" }],
    [`${T3}delete_scheduled_task`, { bindToCurrentThread: false }],
    [`${T3}t3_worktree_list`, {}],
    ["Bash", { command: "git worktree list" }],
    ["Bash", { command: "git worktree remove --force ../x" }],
    ["Bash", { command: "git commit -m 'stop using git worktree add'" }],
    ["Bash", { command: "HARNERY_ALLOW_WORKTREE=1 git worktree add ../x y" }],
    ["Edit", { command: "git worktree add ../x" }],
    [`${T3}delegate_task`, "not json"],
  ];
  for (const [tool, input] of allowed) {
    test(`allows ${tool} ${JSON.stringify(input)}`, () => {
      expect(worktreeReason(tool, input)).toBeNull();
    });
  }

  test("stays fast on a very long command", () => {
    const command = "echo a b c\n".repeat(30_000);
    const started = performance.now();
    expect(worktreeReason("Bash", { command })).toBeNull();
    expect(performance.now() - started).toBeLessThan(1_000);
  });

  test("ignores a missing tool name", () => {
    expect(worktreeReason(undefined, { isolation: "worktree" })).toBeNull();
  });
});
