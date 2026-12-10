---
prs: [746]
---
Bellwether now reads a child's activity from what its turn records, not from its screen, so a tool call that never returns raises one `stuck` event with the tool, its command and its age, even while herdr reports the child working. A ticking counter on the screen no longer delays the inactivity notice, and a child that starts a turn after a long wait, or after a watch wakes it, is no longer reported stuck for the wait. A child on another machine keeps the old rule until its own machine judges it.
