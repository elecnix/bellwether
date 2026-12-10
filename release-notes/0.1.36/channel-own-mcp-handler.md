---
prs: [757]
---
The Claude Code channel server speaks MCP through its own small handler, and the package no longer depends on the MCP SDK at run time. At rest, each session's channel server now holds about 15 MiB of private memory. It held 44 MiB before 0.1.36. It starts in about 140 ms of CPU.
