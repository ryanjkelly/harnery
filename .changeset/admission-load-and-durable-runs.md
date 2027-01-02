---
"harnery": minor
---

Heavy jobs can now start by load and outlive the shell that started them. A resource can set `defer_on_cpu`, which makes the job at the front of the queue wait a bounded time while the processors are oversubscribed; a machine that is only busy is never held back. The memory check moved to the same place, so waiting jobs no longer start together on one calm reading. `admission run --durable` keeps a job queued or running when a shell time limit stops the command, with exact output and exit codes; `admission attach` reconnects and `admission cancel` stops a job. Waiting messages name the agent in front. A job that waited for hours now keeps its slot for its whole run. `waitForMemoryPressure` and the `pressureWaitMs` option are replaced by the `hold` option of `acquireAdmission`.
