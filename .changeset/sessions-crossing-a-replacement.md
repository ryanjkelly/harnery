---
"harnery": patch
---

A session that arrives while another process replaces the event ledger's epoch now waits up to three seconds for the new epoch. Before, its hook could be refused with `invalid:activation_before_genesis_event`, `v3_not_initialized` or `repairable:…`. A damaged ledger that nobody is replacing is still refused at once.
