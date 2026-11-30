---
prs: [433]
---
The daemon now removes `~/.bellwether/drained.json` for its own socket when it starts. Until now only the client that reached the end of its own start removed it. A client whose start lost the socket race to another client's daemon left the record behind, so the file still pointed at an entry after the machine already ran it. If that daemon stopped, the next client started the entry in the record, which nobody chose and which can be a checkout or a worktree. A record for another socket stays. `bellwether doctor` now also names a record whose entry is not the one the running daemon started from. It used to read the record only while no daemon ran, so a leftover said nothing (issue [#431](https://github.com/elecnix/bellwether/issues/431)).
