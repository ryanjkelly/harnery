---
"harnery": patch
---

Avoid reading all session history when the OpenClaw worker has verified every turn and tool result. Incomplete sessions still use the ledger to check for missing events.
