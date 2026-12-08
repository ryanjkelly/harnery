---
"harnery": patch
---

Launch Windows npm `.cmd` shims that wrap a native `.exe`/`.com` binary (such as npm-installed `bun`) directly instead of passing the executable to `node`, and resolve non-Node `_prog` runtimes from script shims.
