---
"harnery": minor
---

Store closed event epochs compressed. The daily archive run rewrites each older epoch's `active.ndjson` as `active.ndjson.zst` after checking the copy, and removes raw hook payloads left in it, before it applies the age and byte limits. `ledger-v3 archives compact` previews the same step and `--yes` runs it. `events query` and `events recover-ready` read both forms. `events query --json` now reports `coverage`: the oldest event still kept and whether it reaches back to `--since`.
