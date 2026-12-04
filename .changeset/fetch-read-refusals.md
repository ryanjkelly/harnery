---
"harnery": minor
---

`fetch --read` and `read` now refuse responses that are not page content (ADR 0283). Binary bodies (PDF, Office files, ZIP, gzip, images) fail with `binary_content` and a hint to save them with `fetch -o`. `fetch --read` reports bot challenges (`fetch_blocked`) and HTTP 4xx/5xx statuses (`fetch_http_error`) with exit code 1 instead of printing them as content, and names `browse` as the next step without opening a browser; `--json` still prints the result with a `blocked` field. Text bodies are decoded by their declared charset (`Content-Type`, then `<meta charset>`, then UTF-8) in `fetch`, `read`, and `lib/http` text mode. Extraction replaces inline base64 images with their alt text, uses the largest `srcset` candidate, and falls back to the body with page chrome removed when Readability finds no article. `lib/http` exports `decodeTextBody`, `detectBinaryContent`, and `assessBlockedResponse`.
