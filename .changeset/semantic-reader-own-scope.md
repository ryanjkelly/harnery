---
"harnery": patch
---

On Linux with a systemd user manager, the semantic reader service now runs in its own systemd scope. A reader started from inside another service, such as a coding agent's app server, no longer stops when that service stops.
