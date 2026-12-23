---
"harnery": patch
---

`ledger-v3 recover` now works when the failed epoch still has queued rows. It used to stop with `ready history validation failed` after recording a pending recovery, because it tried to judge the queue against the ledger that had failed. The queue is now archived untouched with the rest of the epoch.
