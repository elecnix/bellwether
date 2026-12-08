---
prs: []
---
The daemon sends a parent's session every child event that its outbox entry still lists as unread, and the session returns a receipt for each event once the model has read it. A hand-off written before the daemon read a receipt arrived at the session afterward, so the adapter added that event to its unread list again.

The Claude Code channel resends its unread list once the parent's pane reads idle. So one report entered the parent's conversation twice, about a minute apart, with identical text.

The adapter now records every receipt it returns, and neither a later hand-off nor the replay at a new server process adds one of those events again. The resend stays for a push that never entered the model. A report that the parent already read no longer starts a second turn.
