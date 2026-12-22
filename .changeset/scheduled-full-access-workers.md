---
"harnery": minor
---

Let a scheduled job run a worker that can change files. Set `agent.access` to `"full"` and enroll the job on each machine; jobs stay read-only otherwise. A job can also list accounts to try in order (`agent.accounts`), cap its turns (`agent.max_turns`), and limit how late a missed run may start (`catch_up_minutes`). Two runs of the same full-access job cannot overlap, and a run that leaves uncommitted files is reported for attention.
