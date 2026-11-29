---
prs: [382]
---
Doctor now fails on a daemon whose protocol this install cannot speak, and exits nonzero. A new `starter:` line gives the process that started the running daemon, with its harness session when a session started it. It says whether that process still runs, so doctor points at the session that keeps starting an old daemon after a drain. The lock keeps this description, and doctor reads the daemon's parent from the process table for a lock an earlier release wrote.
