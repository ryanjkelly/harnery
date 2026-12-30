---
"harnery": patch
---

The OpenClaw plugin starts a new event ledger epoch once the current one reaches the size limit (32 MiB unless `events.rotate_active_bytes` says otherwise). Its ledger used to be one file that grew without limit, which archive age and size limits never applied to.

Events recorded for a session that was open across an epoch change are written under the plugin's own producer. They were held in the queue and never reached the ledger. A session that sat idle through an epoch change now has its end recorded instead of dropped, and a producer that finds a half-made epoch finishes it and keeps recording.
