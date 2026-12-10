---
prs: [756]
---
The npm package runs one bundled file per entry point, the same bundles the Claude Code plugin runs. A daemon from the npm install starts in about 210 ms of CPU, down from 340 ms. Each channel server holds about 7 MiB less private memory.
