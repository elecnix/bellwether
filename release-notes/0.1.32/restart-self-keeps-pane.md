---
prs: [669]
---
A session that restarts itself keeps its pane, its tab and its place. Quitting the caller's harness ends the adapter connection that the session's own daemon service runs for, and the daemon stops that service at once, while the restart was still waiting for herdr to report the harness gone. The wait ran out, and the restart opened a new tab at the end of the workspace. The act now drops the service's abort signal before it quits anything, as the comment beside it already promised, so the wait sees herdr release the agent and the session starts again in the pane it had. A child that restarts itself gets the same fix. The deferred reply also stops promising a new tab, and now says the restart keeps the pane when the harness can leave it cleanly.
