---
"harnery": patch
---

OpenCode workflow runs now report what their steps cost, including runs that fail or time out. The figure is a minimum: helper sessions, titles and compaction are not in OpenCode's stream. A run whose steps all report 0 shows no cost, because OpenCode prints 0 for a model with no known price as well as for a free one.
