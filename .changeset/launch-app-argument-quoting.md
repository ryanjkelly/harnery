---
"harnery": patch
---

`harn computer call launch_app` now keeps an argument with a space whole on Windows and WSL. The driver joined `additional_arguments` without quotes, so `--profile-directory=Profile 4` made the browser create a stray profile.
