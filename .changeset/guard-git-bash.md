---
"harnery": minor
---

Claude Code's Bash tool on native Windows (Git Bash) now gets the same queueing of heavy checks as on Linux and macOS. The guard leaves more commands exactly as written: quotes nested in a substitution, array elements, a path that begins with a command substitution, names that the command line defines as functions, and any command line it cannot follow to the end. On Windows, detached and durable jobs now keep the output of Git Bash programs, and `admission cancel` stops everything such a program started.
