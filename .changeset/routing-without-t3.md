---
"harnery": patch
---

Routing accounts work without T3 Code: `headlessAccounts` falls back to an account's own discovered sign-in folder (Claude config directory, Codex home, Antigravity ACP or standalone `agy` store) when no enabled T3 Code instance signs in to it. Enabled instances stay preferred, and stores inside a disabled instance's folder are skipped.
