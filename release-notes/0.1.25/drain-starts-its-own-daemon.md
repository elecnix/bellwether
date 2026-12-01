---
prs: [563]
---
`bellwether drain` now starts the daemon of the install that runs it. It holds `daemon.starting` until that daemon answers, and every client since 0.1.4 waits on that marker. A session that reconnects meanwhile meets the new daemon instead of starting one from its own install. The drain starts the daemon itself because a release before 0.1.21 doesn't read a drain record. The shell that runs the drain also sets the herdr server the daemon reads. `bellwether drain --stop` leaves the daemon stopped and the record for the next client, for a person copying the home or switching its backend.
