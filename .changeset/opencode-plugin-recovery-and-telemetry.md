---
"harnery": patch
---

The OpenCode plugin recovers from more of what can go wrong in a session, and reports more of what it sees.

- A session start that timed out is sent again at the next prompt instead of being remembered as sent.
- Everything a child session reports names the child and its parent, and tool events no longer claim a turn of their own.
- A tool shell takes its session id from OpenCode 2.3.2 itself. The plugin no longer guesses it from the command text, and it removes ids inherited from the shell that started the server. A tool shell under an older OpenCode carries no session id.
- After a compaction succeeds, the next model call gets the recovery briefing, even in the middle of a turn. A failed compaction, or a summary OpenCode only prepared ahead of time, does not count.
- Notices from parallel scripts, or from a script that outlived an interrupted turn, go into the next model call once instead of onto a guessed result.
- The end of a turn carries the context used, the model's context limit when OpenCode states one, token counts and cost.
- The plugin log names the plugin build and the OpenCode version that loaded it.
- `HARNERY_OPENCODE_STATUS_BOX_PILOT=1` turns on an experimental follow-up that asks once for a missed closing step before the turn ends. It is off by default.

Run `harn init --adapter opencode` to install the updated plugin.
