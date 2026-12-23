---
"harnery": patch
---

Harnery now matches a subagent's completion to the session that ran its tools, even when its first tool runs before the parent finishes recording the start. This lets the finalizer remove finished subagents from Codec and the active agent list. It also handles an interrupted start or a ledger rotation between start and completion.
