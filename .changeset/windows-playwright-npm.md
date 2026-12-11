---
"harnery": patch
---

On Windows, `computer install` for the Playwright driver runs npm's own script through Node instead of spawning `npm.cmd`, which Node and Bun refuse without a shell (EINVAL). `doctor` also finds Playwright browsers in `%LOCALAPPDATA%\ms-playwright`.
