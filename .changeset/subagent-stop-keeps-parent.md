---
"harnery": patch
---

A session no longer loses its name, task and file claims when the first signal it sends after a ledger epoch is replaced is the start or stop of one of its subagents. That signal used to reopen the session under the subagent's identity.
