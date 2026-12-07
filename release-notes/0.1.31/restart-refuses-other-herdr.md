---
prs: [663]
---
A restart of a parent session now refuses when the pane its record names is not in this daemon's herdr and the record has not recorded an end for that pane. The session may then run under another herdr session, a separate herdr server this daemon cannot see or quit. The old code opened a new tab on the same session file in that case, and on hawthorne it started a second copy of a live pi session. The refusal tells the caller to run the restart from the herdr session that holds the pane, or to stop the session and resume it here.
