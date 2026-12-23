---
"harnery": patch
---

Starting a new event ledger epoch can no longer be broken by another agent writing at the same moment. A row could be appended after the old epoch was archived and before the new epoch's genesis event, which left the ledger invalid and refused every coordination write until a recovery. The genesis event is now committed before other writers are let in, and any other row waits in the queue until then.
