---
"harnery": minor
---

Give each agent its own browser window for Playwright tabs on Windows and WSL. A session's first `computer call --driver playwright` opens a window on the display agent windows use, shows the agent's current tab in it so clicks and screenshots work, and returns the front to the person's window. `done` closes the tabs the agent worked in and then the window, and leaves both open when the person has a tab there.
