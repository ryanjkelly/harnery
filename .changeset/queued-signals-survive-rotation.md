---
"harnery": patch
---

Hook signals still queued when the event ledger starts a new epoch are now recorded in that epoch. They used to move into the archive with the old one, so a session running many subagents at once could lose hundreds of tool events, and their raw payloads stayed on disk. A drain also no longer reads a queued file that is still being written, and counting the queue no longer parses it.

A subagent whose start straddled an epoch change is recorded again. Its first event named a parent event in the closed epoch, so that event and every later one from the subagent stayed queued.
