---
"harnery": patch
---

On Windows, Harnery now creates temporary Antigravity sign-in copies and browser session storage files with access restricted to the current user. The writer uses Windows PowerShell to verify access before writing. If an existing temporary account folder is shared, the launcher stops before cleanup. Set `XDG_RUNTIME_DIR` to a fresh writable directory to use a new private folder.
