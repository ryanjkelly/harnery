---
"harnery": minor
---

OpenCode sessions recover from a compaction in the middle of a turn, and their context use is recorded.

- `agent-hook post-compact` returns a recovery briefing for the next model call, and `agent-hook context-recovered` confirms that the model received it. Without that confirmation the next prompt offers the briefing again. A compaction with a new id takes a new checkpoint, so one that failed no longer leaves an outdated one behind.
- The end of an OpenCode turn records used and limit tokens as derived figures. When OpenCode's model catalog gives no limit, the record says so.
- OpenCode's declared capabilities now include the end of a compaction and context use. The event ledger starts a new epoch at the first hook after the upgrade, and running sessions are restored in it. If Harnery 0.59.0 still runs in the same project, the two no longer replace each other's epoch, but upgrade every install: 0.59.0 drops events for subagents that the newer version recorded, and an OpenCode session that moves between the two versions stops being recorded.
- `agent-hook stop-check` prints the Stop verdict for a turn that has not ended and writes nothing. Nothing calls it unless the OpenCode plugin's status-box pilot is on.
