---
"harnery": minor
---

Stitch React streaming SSR chunks (`$RC` / `$RS`) in `htmlToMarkdown` (`read`) before Readability and selector extraction, and add built-in browser TLS/HTTP2 impersonation (`--impersonate` / `--impersonate-profile`, backed by optional `wreq-js` with a `FetchTransport` host override hook) on `fetch`.
