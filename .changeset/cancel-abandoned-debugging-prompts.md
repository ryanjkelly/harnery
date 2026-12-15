---
"harnery": minor
---

Stop the browser's "controlled by automated test software" notice from getting stuck. After the desktop driver disconnects, or an attach fails, `computer` cancels "Allow remote debugging?" prompts whose program has left, and reports a notice that is already stuck. `computer browser open` now refuses while the Playwright driver works in that browser, because it can stop the person with that prompt; `--debugging-port` runs it anyway.
