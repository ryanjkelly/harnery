---
"harnery": patch
---

On Windows, rebuilding an agent's heartbeat cache and saving a journal edit from the dashboard now wait up to two seconds for another process to let go of the file, instead of failing with an `EPERM` rename error. Agent name and session files already did this in 0.60.0.
