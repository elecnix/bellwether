---
prs: [671]
---
A self-restart that fails now tells somebody. Its caller answered before the act ran, so a failed start left the operator with a pane at a shell and a line in `restart.log` that nobody read. The failure now writes `restartFailed` and a notice on the record: `bellwether doctor` prints a `fail  restart:` line naming the session, its last pane and the way back, and the session reads what happened once, at its next connection.
