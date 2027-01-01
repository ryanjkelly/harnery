---
"harnery": patch
---

Commands run in an OpenCode tool shell now resolve to that OpenCode session, even when the OpenCode server was started from a Codex or Claude Code shell. When the shell names no registered session, Harnery reports no identity instead of another session's. `HARNERY_AGENT_COORD_OWNER` and `HARNERY_AGENT_COORD_SESSION_ID` still win.
