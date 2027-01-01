---
"harnery": patch
---

The OpenCode plugin now leaves a small marker while it records the end of a turn, and logs `turn_end_unconfirmed` in `.harnery/debug/opencode-plugin.ndjson` at a later start if the hook never reported back. The marker holds ids and a time, never any text, and the turn end is not sent again. A hook launcher that fails to start at once is now logged as a bridge failure instead of raising an error inside the plugin.
