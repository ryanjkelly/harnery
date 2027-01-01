---
"harnery": patch
---

A Codec wall caption (`agents set-task --broadcast-title`) now stays until the agent replaces it or clears its task. Changing the task text used to delete it. When the task changes, the `set-task` result quotes the old caption and asks for a new one if it no longer fits.
