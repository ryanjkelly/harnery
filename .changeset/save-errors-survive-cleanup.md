---
"harnery": patch
---

When a save fails and its temporary file cannot be removed either, Harnery now reports why the save failed instead of the cleanup error. This covers ledger events and recovery records, fingerprint keys, approvals, run records, credential mirrors, browser session files, artifact manifests, ZIP archives and plugin installs. A save that succeeds but leaves its temporary copy behind still reports the leftover file.
