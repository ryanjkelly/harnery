---
"harnery": patch
---

`devtools pick` and the session usage line now put the account whose allowance is about to expire first, by the share left against the time before its reset, instead of the one with the highest percentage left. Large helper batches still go to an account with room for them. `devtools pick --format json` adds `next`, the account to use for other work, and the dashboard's "use next" tag follows the same ranking, now in `harnery/lib/usage`.
