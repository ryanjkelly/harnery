---
"harnery": patch
---

A tunnel keeps its public URL in two cases where it used to lose it. On Linux with a systemd user manager, the gate and `cloudflared` now run in their own systemd scopes, so closing the session that ran `tunnel up` or `tunnel reload` no longer kills them. When only the gate has died, `tunnel up` with the same options restarts the gate instead of replacing the whole tunnel.
