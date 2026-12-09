---
prs: [PRNUM]
---
A pi session whose own settings already load an extension no longer has that extension on its launch line too. Before this change, a restart that included such an entry started pi with `-e <source>` next to the copy that pi's settings load. pi then exited at once, because two extensions registered the same tool.

Now every pi spawn, resume and restart reads pi's user settings and the project's `.pi/settings.json`. It leaves off each entry that a package or an `extensions` path there already loads, and the reply says so. The record keeps the entry. Once pi's settings drop it, the launch line lists it again.

A pi or Claude Code session that a parent started, and that restarts itself, now restarts as the child its parent holds. This holds even when its own record points to a newer pane than the child record does. Before this change, such a self-restart checked `remove_channels` against the session's own record. The check refused an entry that the child record had put on the launch line, and the next restart still listed that entry.
