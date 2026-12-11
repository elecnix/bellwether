---
prs: [797]
---
Claude Code can stop a session on its account-mismatch question. herdr reports the child `done` or `idle` while the question waits, so its parent and peers heard nothing and waited. Bellwether now recognizes the question from the screen and reports it as `blocked`, with its title, when herdr says the child is idle or done. It never answers it: which account a session uses is the operator's choice.
