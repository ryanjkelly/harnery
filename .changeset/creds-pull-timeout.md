---
"harnery": patch
---

Credential pull scripts now get five minutes instead of one before they are stopped, because a script that reads many items, or waits for a person to approve the password store's prompt, can pass a minute. A pull stopped by the limit now says it timed out; before, it failed with only the script's last output lines.
