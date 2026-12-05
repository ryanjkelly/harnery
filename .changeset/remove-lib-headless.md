---
"harnery": minor
---

Remove `harnery/lib/headless`. Start agent CLIs through `harnery/lib/agent-launch` instead: `cliProfile(id)` builds the arguments and reads the reply, `buildAgentEnv` builds the environment for a named profile, and `runAgent` runs the process. `whichBin`, `claudeMcpLaunch`, `CLAUDE_NO_MCP_ARGS` and `CLAUDE_NO_CONNECTORS_ENV` moved there unchanged.
