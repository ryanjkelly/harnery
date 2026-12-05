---
"harnery": minor
---

Add `harnery/lib/agent-launch` CLI profiles for Claude Code, Codex, Cursor Agent, Antigravity and OpenCode: each declares its launch facts and read-only kind, builds its arguments (workflow, read-only, lean, images, JSON schema) and parses its reply, including usage-limit notices. `harn run` workers and the adapter catalog now build on them. Antigravity replies parse when agy prints a line before the JSON, refused tools are read from `denied_actions`, and a model id that already ends in an effort no longer gets a second `--effort` (a conflicting pair is refused before launch). The billing probe moves to `lib/agent-launch` (`probeBilling`), honours `CLAUDE_CONFIG_DIR`, finds the standalone Antigravity CLI sign-in, and probes one account when given that account's launch environment.
