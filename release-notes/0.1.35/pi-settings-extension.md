---
prs: [683]
---
A pi restart no longer puts an extension on the launch line when pi's settings load it, so pi stops exiting when two extensions register one tool. Each pi spawn, resume and restart reads pi's user settings and project `.pi/settings.json`. It skips entries they load and notes each in the reply. The record keeps the entry. A session a parent started restarts as its parent's child, so `remove_channels` finds its entry on the launch line.
