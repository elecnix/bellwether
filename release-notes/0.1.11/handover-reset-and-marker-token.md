---
prs: [315]
---
A session that reconnects during a hand-over no longer ends when the draining daemon resets its hello connection. The client hears the reset as a failed connect and tries again. The starting marker contains a token that identifies the client holding it. A second client in the same process waits for that hand-over to finish before it starts a daemon.
