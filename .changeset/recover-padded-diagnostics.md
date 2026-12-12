---
"harnery": patch
---

Resume best-effort diagnostic logging after an interruption leaves zero bytes after the last complete JSONL record. Harnery verifies the previous records and keeps a private copy of the entire file before removing the padding. Other partial records still require inspection.

On Windows, recovery opens a separate write handle and checks the file identity again before trimming the padding.
