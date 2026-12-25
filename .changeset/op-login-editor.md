---
"harnery": minor
---

A host can have its 1Password logins edited through the 1Password app instead of `op item edit`, which deletes a saved passkey, resets each website's autofill setting and reorders the websites. Set `editor` in the op host configuration to a `createDesktopEditor` that passes messages to the app's connector. `op set-website --order <label>` then puts websites in a chosen order, and a login the app cannot edit is refused unless the command has `--allow-passkey-loss`. Other kinds of item are still edited through `op`. The `op set-website` result now lists the edits under `changes` and the item's websites under `websites`, and `op set` no longer turns an existing concealed field into text when `--type` is left out.
