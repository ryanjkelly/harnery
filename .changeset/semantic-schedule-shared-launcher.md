---
"harnery": patch
---

The semantic layer launches its readers through the shared launcher in `lib/agent-launch`: an isolated environment with no API keys or secrets, process-group timeouts that stop everything a reader started, and Antigravity replies that parse when a notice line precedes the JSON. Scheduled jobs admit only a CLI whose read-only mode is an OS sandbox, and refuse a tool-restricted CLI with a message that says so. Antigravity's Gemini quota windows no longer gate its Claude and GPT models, and its Claude/GPT windows no longer gate Gemini.
