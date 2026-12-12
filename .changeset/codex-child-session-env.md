---
"harnery": patch
---

Resolve a native Codex child shell to its own live thread when its transcript confirms it inherited the parent session ID. This prevents the child from blocking its own commit while preserving independent file claims.
