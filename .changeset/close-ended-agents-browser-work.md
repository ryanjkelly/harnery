---
"harnery": patch
---

An agent that ends its session without `computer done` no longer leaves its browser tabs and window open. They close at once when the agent had declared its work done, and otherwise 30 minutes after the session ended. `computer done` now also closes the agent's only tab when its page moved to another address by itself, such as a sign-in page.
