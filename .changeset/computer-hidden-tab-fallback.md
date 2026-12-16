---
"harnery": patch
---

The harn-computer skill now says what to do when a page stops responding in a hidden Playwright tab: never bring the tab forward with `browser_tabs` select, which puts it in front of the person in their own window; close the tabs and open a window of your own with `computer browser open --driver cua --debugging-port`, which goes where `computer window` places it.
