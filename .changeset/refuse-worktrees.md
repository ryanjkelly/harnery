---
"harnery": minor
---

A project can set `agents.worktrees` to `"deny"` so agents do not create worktrees beside a shared checkout. The agent hook then refuses isolated subagents and delegated tasks, threads with a worktree strategy, scheduled tasks created without a thread binding, and `git worktree add`. Prefix `HARNERY_ALLOW_WORKTREE=1` to `git worktree add` when a person asked for one.
