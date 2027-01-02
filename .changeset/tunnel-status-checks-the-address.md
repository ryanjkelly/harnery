---
"harnery": patch
---

`tunnel status` now checks that each tunnel's public address still works. A tunnel whose processes run but whose address was deleted shows `gone` instead of `up`, and a machine that is offline shows `unchecked`. The check never restarts a tunnel.
