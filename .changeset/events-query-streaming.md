---
"harnery": patch
---

`events query` no longer loads every retained event into memory. Each epoch is read line by line and keeps only its counts or its newest `--limit` rows, then the epochs are merged. Output is unchanged. On a 990 MB, 31-epoch history, peak memory for `--limit 1` and `--count-by type` drops from about 740 MiB to under 100 MiB, and both queries finish about 10 to 20 percent faster. `--limit 0`, and limits above 1,024, still sort every matching row. Day and hour groups reuse one date formatter per time zone. The new `queryEventHistoryV3` function in the history module answers a query this way.
