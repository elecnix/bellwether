---
prs: [391]
---
A parent session that moves to another machine now reads a notice first, with the machine it came from, the machine it runs on, and the children that stayed where they were. On the machine it left, `bellwether doctor` prints an `info` line for its tombstone and a `fail` line while a crossing that stopped after the release is unfinished, with the `bellwether resume` that finishes it.
