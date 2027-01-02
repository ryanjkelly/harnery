---
"harnery": minor
---

Busy processors no longer warn every agent. An agent that runs two or more heavy jobs while far more work is ready than there are processors now gets one personal notice that names those jobs, with its next tool result or prompt. It hears once when the load is gone, and never while its own jobs still run. Everyone else hears nothing, and one heavy job never triggers a notice. Memory, swap and disk warnings work as before, but they show agent names instead of session ids and mention renders and video work. `harn resources status` shows the new load figure, and the pressure assessment uses it instead of processor stall time.
