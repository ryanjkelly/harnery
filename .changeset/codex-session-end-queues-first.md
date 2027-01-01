---
"harnery": patch
---

Codex gives a `SessionEnd` hook three seconds, and recording the end took dozens of disk flushes, so a slow disk could get the hook stopped before it finished. The hook now only saves the signal, and a separate process records the end and cleans up. If that process is lost too, the next session start records it. It starts again when the ledger is rotated under it, and it cleans up nothing when the session was already resumed. A queued signal now also keeps the workflow run it belongs to.

Finding a Codex session's transcript no longer checks every file one by one, and a failed search is not repeated within the same hook. The old search took over two seconds per pass when a few hundred transcripts sat on a Windows drive mounted in WSL, and one `Stop` could make four passes.
