---
"harnery": patch
---

`browse` keeps pictures whose `srcset` holds a `data:` URI, or any URL with a comma in it. The saved HTML used to cut such a URL at the comma, which lost the picture and requested the rest as a web address, so the capture reported a failed request the page never made.
