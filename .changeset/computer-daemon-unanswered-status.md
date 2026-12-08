---
"harnery": patch
---

Distinguish an unanswered `computer` daemon status probe from a stopped daemon (ADR 0287): raise Cua driver `status`/`stop`/`get_config` timeouts to 45 s and startup polling to 60 s with backoff, check recorded daemon pid liveness on unanswered probes to report "running but slow to answer" or "unknown" instead of "stopped", refuse to spawn a duplicate daemon with `computer_daemon_unresponsive` when status goes unanswered without a live recorded process, eliminate the redundant pre-start status probe, and refresh the desktop lease after `ensureDaemon`.
