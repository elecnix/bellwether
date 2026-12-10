---
prs: [742]
---
`bellwether doctor` now says when the relay last tried a machine that does not answer ssh, beside when it last saw that machine. `~/.bellwether/relay/hosts.json` keeps the time of the newest failed attempt in a new `lastAttemptAt` field. `lastConnectedAt` changes only when a connection answers, so it still answers how long the machine has been away.
