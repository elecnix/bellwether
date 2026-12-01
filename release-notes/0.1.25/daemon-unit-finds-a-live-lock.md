---
prs: [565]
---
The daemon unit no longer restarts every two seconds when a session already holds the lock. Such a start exits with status 0 and writes one line giving the holder's pid, version and entry point, together with the systemd unit or the launchd job that started it, and a service manager reads status 0 as success. A held lock is the normal case on every machine here, because a session's adapter starts the daemon before a unit does. Until now the unit's process exited with status 1 and wrote its reason only to `daemon.log`, so systemd started it again every two seconds and the journal showed a counter climbing. A lock whose process has ended still starts the daemon as before.
