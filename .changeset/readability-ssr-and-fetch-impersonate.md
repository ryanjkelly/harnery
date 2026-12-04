---
"harnery": minor
---

Stitch React streaming SSR chunks (`$RC` / `$RS`) in `htmlToMarkdown` (`read`) before Readability and selector extraction, and add a `FetchTransport` hook plus `--impersonate` / `--impersonate-profile` options on `fetch` so host CLIs can plug in a browser TLS-impersonating transport.
