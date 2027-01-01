---
"harnery": patch
---

OpenCode sessions in T3 Code no longer lose the thread title after one failed read of T3 Code's store, and a session still waiting to show its name block can move to the thread rename at its next prompt if nobody has renamed the thread. A rename made on another thread's T3 server is no longer taken for the session's own. OpenCode workers started with `delegate_task` are linked to the agent that started them, and command notes now give OpenCode agents the `execute` script instead of a tool they cannot see.
