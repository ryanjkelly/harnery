---
"harnery": patch
---

A native Codex child keeps its own identity after the event ledger starts a new epoch. A finished child that is resumed is refused with `ended_codex_child` instead of acting as its parent, and a child that is still running no longer resolves to its parent on its first command in the new epoch.
