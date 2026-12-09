---
"harnery": patch
---

Use native `kernel32.dll` process probes (`GetProcessTimes` and `CreateToolhelp32Snapshot`) under Bun on Windows instead of spawning `powershell.exe` and `ps` on every hook and pid-map check, match `.exe` adapter names in anchor selection, and skip redundant `git rev-parse` spawns during coordination-root resolution in plain repositories.
