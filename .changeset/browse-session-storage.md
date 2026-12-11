---
"harnery": minor
---

Add `harn browse --session-storage <file>`: restore the page origin's sessionStorage from a JSON file before any page script runs and save it back on close. Chromium never keeps sessionStorage in a persistent profile, so a page that keeps tab state there (a chat session, a wizard step) used to start over on every run even with `--profile`.
