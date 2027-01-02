---
"harnery": patch
---

`fetch --headers` and `fetch --json` now mask cookie values, authorization headers and other token headers in what they print. Cookie names and attributes stay visible, and `--store` still saves the real cookies. A malformed `--header` is no longer repeated in the error.
