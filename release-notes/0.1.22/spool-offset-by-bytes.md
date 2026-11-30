---
prs: [480]
---
A parent's spool read position now counts bytes. The prune compares that count with the file's size on disk, which is also bytes. The watcher counted UTF-16 code units, so a spool with a character outside ASCII kept looking unread once the parent read every line, and the record stayed. A record written before this change recovers the bytes behind the units it stored, so it reads as clear at the next prune (issue [#477](https://github.com/elecnix/bellwether/issues/477)).
