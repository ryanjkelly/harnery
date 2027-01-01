---
"harnery": patch
---

On Windows, two agents starting at the same moment no longer fail with an `EPERM` rename error and go without a name. Writes to agent state files now wait up to two seconds for another process to let go of the file.
