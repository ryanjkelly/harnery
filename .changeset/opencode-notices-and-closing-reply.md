---
"harnery": patch
---

The OpenCode plugin puts each Harnery notice on the tool call it belongs to, including calls that overlap and calls made inside an `execute` script, and no longer hides a tool's output when it returned an empty content list. A turn whose closing reply could not be read is recorded as unknown instead of as missing the status box, a late turn end no longer clears the next turn's notices, and a session picked up after a plugin reload is announced as resumed. When an OpenCode turn skips a closing step, the next prompt now names the step. Session presence for OpenCode comes from T3 Code's own record of the session, never from an inherited `T3CODE_THREAD_ID`. Run `harn init --adapter opencode` to install the updated plugin.
