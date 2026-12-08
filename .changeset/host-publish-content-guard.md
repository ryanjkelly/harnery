---
"harnery": minor
---

Add a project-configured publish check for presence, mail, docket, and feed. Set `presence.publishCheck` (an argv array) in `.harnery/config.jsonc`, and every outbound payload goes to that command on stdin as `{ "schema": "harnery.publish-check/v1", "kind", "payload" }` before it is pushed to a `refs/harnery/*` ref or sent to the relay. Exit 0 publishes; a non-zero exit, a timeout (`presence.publishCheckTimeoutMs`, default 5000, clamped to 500..15000), a missing command, or an invalid value publishes nothing and reports `publish_guard_blocked: <reason>`. Only the project file can set or remove the check.
