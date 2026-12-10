---
prs: [741]
---
A Claude Code channel server and the pi extension load 35 source modules, down from 175. No adapter imports the daemon's code any more. From the npm install, each Claude Code session's channel server holds about 11 MiB less private memory. It also starts with about 140 ms less CPU.
