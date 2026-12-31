---
"harnery": patch
---

OpenCode sessions hosted in T3 Code now put their agent name in the thread title, and OpenCode agents are asked on every prompt to close the turn with the status box. The plugin also delivers messages from tool hooks to the model, records whether the closing reply contained the status box, and registers sessions created before it loaded. Run `harn init --adapter opencode` to install the updated plugin.
