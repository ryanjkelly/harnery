---
"harnery": patch
---

On Windows, saving a session's recording state now waits up to two seconds for another process to let go of the file, instead of losing the signal with an `EPERM` rename error.
