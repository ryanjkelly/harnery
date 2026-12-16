---
"harnery": patch
---

`admission` measures its wait for memory pressure with a clock that system time changes cannot move. A host that reset its clock during the wait could end it early.
