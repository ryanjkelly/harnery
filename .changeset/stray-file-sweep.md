---
"harnery": minor
---

Add `strays`: list changed or untracked files that no live agent claims (read-only, 48-hour default window), discard named paths reversibly into a 7-day `stray-hold` artifact with `--yes`, and preview or apply `strays restore <hold-id>`. Nothing is ever committed automatically.
