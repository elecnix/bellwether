---
prs: [732]
---
A report no longer disappears after a half-written one. An append that stopped partway, as on a full disk, left a line without its newline, and the next report joined that line. The watcher parsed neither. So the parent never received the next report, and its sender had heard that it arrived. Each append now starts a line of its own. Only the half-written report goes missing, and its sender got the error. For each spool line the daemon cannot parse, its log now gives the spool file and byte range, and the child, status and receipt that the line still names.
