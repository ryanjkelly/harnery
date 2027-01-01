---
"harnery": patch
---

On Windows, saving command and coordination recording state, session-end requests, the ledger's validation witness, presence publish state and other private JSON state now waits up to two seconds for another process to let go of the file, instead of failing with an `EPERM` rename error. A failed cleanup of a temporary file no longer hides the error that caused it.
