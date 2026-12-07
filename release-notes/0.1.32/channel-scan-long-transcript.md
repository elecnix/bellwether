---
prs: [669]
---
A Claude Code session whose transcript outgrew one string keeps its Bellwether server. At startup the server read the whole transcript into one string, to learn which events the previous server had already delivered. A transcript of 1.9 GB is past the longest string JavaScript holds, so that read threw `RangeError: Invalid string length` about a second after the server connected. Claude Code then stopped offering Bellwether tools, and every reconnect failed the same way. The scan now reads in chunks of 4 MiB. It keeps only the unfinished line between two of them, so a session of any length keeps its Bellwether tools. A line longer than 8 MiB is not a channel delivery, and the scan reads past it.
