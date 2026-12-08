---
"harnery": patch
---

`doctor` now names the sign-in folder it checked when an adapter CLI has no stored login (for Claude Code, `$CLAUDE_CONFIG_DIR` or `~/.claude`), and `probeBilling` reports it as `loginLocation`. A machine with several accounts can otherwise show a missing login for the shell's default account while agent sessions run on another.
