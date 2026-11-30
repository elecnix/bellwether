---
prs: [507]
---
`bellwether doctor` names the systemd user unit or the launchd job that runs the daemon, matching the lock's pid against the main process that the service manager reports. A machine that runs its daemon from a unit answered `info starter: this lock records none ... Nothing here can name that process` before, so the one check that shows a unit is in charge could not see it. On Linux, the unit comes from `systemctl --user show -p Id -p MainPID`. On macOS, the job comes from `launchctl list` and a `launchctl print` that shows the job runs the Bellwether daemon. A starter the lock records keeps its line. Where the service manager's answer points at another pid, doctor keeps the line it printed before. The check reads only. It runs from `bellwether doctor` alone.
