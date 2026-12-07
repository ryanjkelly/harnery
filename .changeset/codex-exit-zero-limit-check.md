---
"harnery": patch
---

Avoid false usage-limit detection on exit-0 agent replies when a non-empty answer is present (ignore stderr transcripts that quote limit phrases, and skip limit-notice matching on answers of 400 characters or more).
