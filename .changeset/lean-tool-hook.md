---
"harnery": patch
---

Tool hooks now fingerprint each input only in the event producer and skip building unused output summaries. Ordinary tool calls defer loading account routing and backup code. The same safety checks run before the tool starts.
