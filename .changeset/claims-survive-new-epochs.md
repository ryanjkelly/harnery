---
"harnery": patch
---

File claims, tasks and lifecycle states now move to a new event ledger epoch together with the epoch. Before, each agent's claims lapsed after an upgrade or a size rotation until that agent's next hook, and another agent could take a file it was still editing. When several agents reach a new release at the same moment, their hooks now wait for the new epoch instead of being dropped. An OpenCode session that 0.59.0 started keeps being recorded after another agent's upgrade starts a new epoch.
