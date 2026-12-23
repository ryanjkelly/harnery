---
"harnery": patch
---

`computer done` no longer leaves an agent's window open when the Playwright server had dropped its session. The next call then opened a new tab and forgot the old one, which cleanup took for the person's. On Windows and WSL, cleanup now recognizes such a tab by its tab group and closes it.
