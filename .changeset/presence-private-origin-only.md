---
"harnery": minor
---

Agent activity is no longer published to a repository that strangers can read. Before sending presence, messages, the shared docket or feed, or joining the relay, Harnery asks the origin for the repository without your credentials and shares only when the host refuses. An unclear answer also stops sharing. `harn presence check-origin` shows the result, and a project can share anyway with `{ "presence": { "allowPublicOrigin": true } }` in its committed config.

Earlier versions published task text and file paths to public repositories by default. If you used Harnery in one, run `harn presence refs` to see what is there and delete this machine's record with `git push origin --delete refs/harnery/presence/<machine>`.
