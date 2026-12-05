---
"harnery": patch
---

`op create` now maps a Login's `username`, `password`, `website` (or `url`) and `notesPlain` labels to 1Password's built-in fields. The password is saved concealed in the field browser extensions fill, and the website becomes the item's primary URL. Before, a Login's password was saved as a plain text field that `op item` printed unmasked.
