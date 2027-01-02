---
"harnery": minor
---

The agent hook can queue programs by name. `admission.guard.programs` maps an executable such as a renderer to an admission resource, with `args_any` and `args_none` to leave light uses alone, and a matching launch runs as a durable job that outlives the agent's shell. Only a program that the command line starts directly is queued; anything doubtful, such as a launch inside `bash -c` or a function, runs exactly as written. `admission.guard.resource` is now optional beside it. Claude Code's Bash tool on native Windows (Git Bash) gets the same queueing as on Linux and macOS. The guard for heavy checks no longer changes the contents of an array or a path that begins with a command substitution. On Windows, detached and durable jobs now keep the output of Git Bash programs, and `admission cancel` stops everything such a program started.
