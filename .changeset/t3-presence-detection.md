---
"harnery": patch
---

Detect mobile vs office presence directly from T3 Code's `creationSource` metadata (`mobile` / `web`) in `~/.t3/userdata/statev2.sqlite` on turn start across all adapters, ignoring delegated and automated turns and falling back to prompt-text heuristics outside T3 Code.
