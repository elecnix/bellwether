---
prs: []
---
Before this fix, a child spawned again under the name of an exited child shared that name with the old record. A call by the name went to whichever record came first in the list. An `agent_send` could type into a closed pane while the live child received nothing (issue #473).

A call by id reaches that record. A call by name or pane id reaches the one live record that matches. When two or more live children share the name, the daemon refuses the call, and the refusal lists each child id with its pane.

An exited record answers to a name only when no live record has that name, and then the newest exited record answers the call. `agent_list` marks each row whose name another record shares, and it says which child a call by that name goes to.
