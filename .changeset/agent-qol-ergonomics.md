---
"harnery": minor
---

Improve agent CLI ergonomics and coordination housekeeping:
- `artifacts list`: omit 7-day `recent_deletions` by default (opt in with `--deletions`; count stays in `meta`), sort newest first, and add `--limit`, `--classification`, and `--slug`.
- `decision search`: add `--limit` (default 50; `0` for all), `--open`, `--status`, and `--tier`.
- `journal`: add `--limit` and `--name` to `journal list`, archive fallback and `--archived` to `journal read`, and a new `journal search <query>` command across active and archived journals.
- Normalize optional `agent-` prefixes across `agents show`, `agents wait`, and `journal` peer lookups.
- `files url`: automatically select a live tunnel when operator presence is `mobile`, with `--local` to override.
- `stale-sweep` / `reconcile`: observe silent open V3 generations lacking a heartbeat cache file and prune empty released `.set-task-leases/*.lease` directories.
- `events latency` & `events query`: add `--since`, `--until`, `--session`, `--limit`, and `--full` to `events latency`; accept agent names in `--session` and opt-in `--epochs` on `events query --json`.
- Render unparented top-level sessions as `none` in `agents show` and `agents status --full`, include the `id` column in `schedule list`, flatten multiline labels in `admission run`/`history`, and compact standalone `harn --help` with `--help --all` for full descriptions.
