---
"harnery": patch
---

`files url` refuses a file that the viewer's deny rules block, with the error `file_denied`, instead of printing a link that cannot open. With a tunnel, it skips one whose public address is gone and warns when it could not confirm the address.
