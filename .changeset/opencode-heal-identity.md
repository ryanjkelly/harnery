---
"harnery": patch
---

`harn agents heal` and the other commands that can register a session no longer register the Cursor or Claude Code session that an OpenCode server inherited from the shell that started it. In an OpenCode tool shell only OpenCode's own session can be registered. A session chosen with `HARNERY_AGENT_COORD_SESSION_ID` is never replaced by an inherited one, in any shell.
