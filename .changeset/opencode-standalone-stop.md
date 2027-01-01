---
"harnery": patch
---

`opencode run --standalone` now records the end of its turn. OpenCode stops the private server with a signal to its whole process group as soon as the turn ends, which used to kill the `stop` hook. On Linux and macOS each hook now runs in its own process group, and the plugin finishes the events it has already received, for up to 2.5 seconds, before it unloads. Run `harn init --adapter opencode` to update the installed plugin.
