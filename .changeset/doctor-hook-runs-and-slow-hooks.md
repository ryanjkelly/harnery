---
"harnery": patch
---

`harn doctor` reports unfinished hook runs under the adapter that started them, instead of calling every one Codex. A reused process ID no longer hides an unfinished run or deletes its record. Only Codex `pre-tool-use` runs are said to have let a tool skip Harnery's checks.

The `codex:WSL bridge` check no longer tells you to forward `CODEX_THREAD_ID` when a session joined the ledger partway through with its identity intact, for example after the ledger was replaced. It reports that as information. New records say whether the ledger was replaced or the session start was never recorded.

The supervisor now calls a completed hook slow at 90% of the timeout its adapter sets, so a Codex `session-end` at 2.7 of 3 seconds is reported. Hooks without a timeout keep the 30-second limit. Hook completion records also say how long each phase took.
