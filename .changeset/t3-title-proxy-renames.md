---
"harnery": patch
---

Keep a T3 Code thread's title when an earlier session renamed it through a tool proxy. Hook parsing now reports calls made through T3's `tool_call` proxy and Antigravity's `call_mcp_tool` under the tool they run, and `agents set-task` falls back to T3 Code's own record of a renamed thread title when no session memory confirms one.
