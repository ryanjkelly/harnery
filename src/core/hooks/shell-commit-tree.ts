import { invokesGit } from "./shell-git.ts";
import { shellCommandFromTool } from "./shell-tokens.ts";

/**
 * Deny `git commit-tree` in an agent's shell command. In a checkout shared by
 * several agents, a peer's commit can hold the Git index lock for minutes
 * while its pre-commit checks run. An agent that builds its own commit from a
 * separate index with `git commit-tree` and pushes it gets around that lock,
 * and with it every pre-commit check and the commit-time claim guard. The
 * right move is to wait for the peer's commit to finish.
 *
 * A guardrail against the reflex, not a security boundary: it reads command
 * positions only (so quoted examples and other tools pass), skips Git's
 * global options, and looks inside `bash -c '...'`.
 * HARNERY_ALLOW_COMMIT_TREE=1 on the command is the deliberate override.
 */

const OVERRIDE = "HARNERY_ALLOW_COMMIT_TREE=1";

export function shellCommitTreeReason(
  toolName: unknown,
  toolInput: unknown,
  binName: string,
): string | null {
  const command = shellCommandFromTool(toolName, toolInput);
  if (command === null || !invokesGit(command, OVERRIDE, ([sub]) => sub === "commit-tree"))
    return null;
  return (
    `git commit-tree blocked: building a commit by hand gets around the Git index lock, and with ` +
    `it every pre-commit check and the claim guard. When a peer's commit holds the lock, wait ` +
    `for it to finish (\`${binName} admission status\` shows whether its checks are queued for a ` +
    `slot), then commit normally. If you genuinely need plumbing, prefix the command with ` +
    `${OVERRIDE}.`
  );
}
