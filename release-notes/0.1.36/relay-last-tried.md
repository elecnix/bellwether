---
prs: [742]
---
`bellwether doctor` now says when the relay last tried a machine, beside when it last saw that machine. The last-seen time, `lastConnectedAt` in `~/.bellwether/relay/hosts.json`, changes only when a connection answers, so it still answers how long the machine has been away. The attempt time comes from the running daemon, which never writes it to a file. After a daemon restart, doctor says `not tried since this daemon started` until the first attempt ends.
