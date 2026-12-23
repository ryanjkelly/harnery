import { invokesGit } from "./shell-git.ts";
import { shellCommandFromTool } from "./shell-tokens.ts";

/**
 * Deny tool calls that create a Git worktree, for projects that set
 * `agents.worktrees` to `"deny"`. Harnery's claims let many agents share one
 * checkout, but agent apps offer worktrees for parallel work, and an agent
 * that takes the offer copies the whole repository once per child, splits the
 * work across branches, and usually leaves the copies behind.
 *
 * A guardrail against the reflex, not a security boundary: a workflow script
 * passed by path, or Git behind `timeout` or `eval`, goes unseen. Entering or binding
 * to a worktree that already exists is allowed, so the shell override
 * (HARNERY_ALLOW_WORKTREE=1 on `git worktree add`) is the one deliberate way
 * to make one when a person asks.
 */

const OVERRIDE = "HARNERY_ALLOW_WORKTREE=1";

// An `isolation: 'worktree'` agent option inside an inline workflow script.
const SCRIPT_ISOLATION = /\bisolation['"]?\s*:\s*(['"`])worktree\1/;

// Agent apps prefix MCP tools differently (`mcp__server__tool`, `MCP:tool`).
const THREAD_TOOL =
  /(?:^|[_:.])(delegate_task|t3_thread_launch|t3_worktree_handoff|schedule_task)$/;

function record(value: unknown): Record<string, unknown> {
  let input = value;
  if (typeof input === "string") {
    try {
      input = JSON.parse(input);
    } catch {
      return {};
    }
  }
  return input && typeof input === "object" ? (input as Record<string, unknown>) : {};
}

const SHARED_CHILD =
  "Start the child without `isolation`, so it works in this checkout. If parallel builds would " +
  "overwrite each other, give each child its own files and its own output directory.";

/**
 * An unbound task runs in a new worktree. The binding defaults to on only for
 * the caller's own project, so a new task that names a project must set it.
 */
function schedulesUnboundWork(input: Record<string, unknown>): boolean {
  if (input.enabled === false || input.bindToCurrentThread === true) return false;
  if (input.bindToCurrentThread === false) return true;
  return Boolean(input.projectId) && !input.scheduledTaskId;
}

function addsWorktree([sub, action, ...rest]: string[]): boolean {
  return sub === "worktree" && action === "add" && !rest.includes("--help") && !rest.includes("-h");
}

/** What to do instead, or null when the call creates no worktree. */
function alternative(toolName: string, toolInput: unknown): string | null {
  const input = record(toolInput);
  if (toolName === "Agent" || toolName === "Task") {
    return input.isolation === "worktree" ? SHARED_CHILD : null;
  }
  if (toolName === "Workflow") {
    return typeof input.script === "string" && SCRIPT_ISOLATION.test(input.script)
      ? SHARED_CHILD
      : null;
  }
  if (toolName === "EnterWorktree") {
    return typeof input.path === "string" && input.path ? null : "Keep working in this checkout.";
  }
  switch (THREAD_TOOL.exec(toolName)?.[1]) {
    case "delegate_task":
      return input.isolation === "worktree" ? SHARED_CHILD : null;
    case "t3_thread_launch":
      return record(input.workspaceStrategy).type === "worktree"
        ? "Omit `workspaceStrategy`, so the thread works in this checkout."
        : null;
    case "t3_worktree_handoff":
      return "Keep working in this checkout.";
    case "schedule_task":
      return schedulesUnboundWork(input)
        ? "A scheduled task that is not bound to a thread runs in a new worktree. Set " +
            "`bindToCurrentThread` to true, with `freshSession` true for a clean session each run. " +
            "For another project, schedule it from a thread in that project."
        : null;
  }
  const command = shellCommandFromTool(toolName, toolInput);
  if (command !== null && invokesGit(command, OVERRIDE, addsWorktree)) {
    return "Keep working in this checkout.";
  }
  return null;
}

export function worktreeReason(toolName: unknown, toolInput: unknown): string | null {
  if (typeof toolName !== "string") return null;
  const instead = alternative(toolName, toolInput);
  if (instead === null) return null;
  return (
    `Git worktree blocked: agents in this project share one checkout, and file claims keep them ` +
    `from colliding. ${instead} Only when a person asked for a worktree, create it with ` +
    `\`${OVERRIDE} git worktree add -b <new-branch> <path>\` and remove it once its commits are merged.`
  );
}
