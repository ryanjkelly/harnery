---
"harnery": minor
---

Add Google Antigravity usage and quota support to `harn devtools` (and the dashboard Usage and Tools pages). Discovers local Antigravity ACP account stores, reads 5-hour and weekly quotas for Gemini and third-party model pools plus plan tier from Google Cloud Code Assist (`retrieveUserQuotaSummary` and `loadCodeAssist`), and falls back to an in-memory Google OAuth2 refresh when a 1-hour access token has expired without writing back to disk.
