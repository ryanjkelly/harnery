---
"harnery": patch
---

`harnery/lib/usage` no longer imports the usage reader for its tool-name type, so a host app can type-check the limit record alone; `lib/exec` accepts a plain environment map under a host's stricter `ProcessEnv` types.
