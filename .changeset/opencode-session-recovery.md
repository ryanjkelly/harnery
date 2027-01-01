---
"harnery": patch
---

OpenCode sessions survive a replaced event ledger, and their turns hold the right tools.

- When the ledger starts a new epoch, the next prompt, tool call or stop restores the session once, with its task, file claims, lifecycle state and running turn. Before, every later signal was refused and `set-task` and `status` failed until the session restarted. This restoring step no longer depends on full turn recovery, which stays off for OpenCode.
- A session that ended stays ended. A child session is restored under its parent, and a child whose parent is unknown is not recorded as a separate agent.
- Tool events are filed under the turn they ran in. OpenCode names the assistant message there, which used to put them in a turn that never started.
- A prompt sent while a turn is running no longer closes or replaces that turn. `agent-hook prompt-delivered` opens a waiting prompt's own turn when OpenCode hands it to the model.
- For every adapter, the task and claims are also restored when the first signal after the change is the result of a tool that started before it.
