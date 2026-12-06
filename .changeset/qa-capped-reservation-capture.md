---
"harnery": patch
---

`qa-run` review mode now captures pages taller than the tile budget. A context whose reservation the global budget had already capped no longer refuses capture with "Fresh native capture coverage exceeds the reserved tile budget"; it captures within the same tile count and reports its uncovered intervals. A reservation that covered its whole page still refuses a fresh page it cannot cover, required scopes remain a floor, and a band with a gate hit may not newly drop out.
