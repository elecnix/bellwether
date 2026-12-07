---
prs: [665]
---
A spawn no longer fails when a Claude Code session's channel is silently dead. Claude Code gates channel notifications on a feature flag it reads at session start. When that read comes back false, the session's Bellwether server still connects and the daemon still pushes the brief, while the terminal discards every notification, so no read receipt can arrive. Bellwether now types the brief into the pane after two unread copies and accepts herdr's turn on the typing as proof the model took it. A pi session keeps the old path, because its adapter has no such gate, so Bellwether never types a copy that adapter queued.
