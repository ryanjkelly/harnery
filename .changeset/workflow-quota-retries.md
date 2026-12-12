---
"harnery": patch
---

Stop retrying an explicit usage-limit refusal within a workflow. Queued jobs on the same adapter and quota pool skip launch until the reset, while other pools and adapters can continue.
