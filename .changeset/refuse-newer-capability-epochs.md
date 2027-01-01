---
"harnery": patch
---

An older Harnery release no longer archives the event ledger of a newer one. When the ledger approves adapter capabilities that the running release has never heard of, that release now stops recording in the project and says to update it. The reason is `epoch_capability_unknown`, and `harn doctor` reports it. This protects ledgers from the next release on; 0.60.0 and earlier do not have the check.
