---
prs: [677]
---
Every unread outbox entry goes to the parent's session, and the session returns a receipt once the model reads it. A hand-off written before the daemon read a receipt arrived afterward, so the adapter put the event back on its unread list. The Claude Code channel resends that list at idle, and one report entered the conversation twice, with identical text. The adapter records every receipt it returns, so no later hand-off adds that event back.
