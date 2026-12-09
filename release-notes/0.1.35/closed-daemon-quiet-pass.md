---
prs: [684]
---
A daemon that closes during a hand-over no longer marks a session's pane as ended. Its pass over unconnected sessions could still run after the close and judge sessions that the next daemon serves. A give or a return to such a session then failed, because its record said its pane had ended. Once a daemon has closed, the answer to that pass doesn't change any record.
