---
prs: [678]
---
A call by name now goes to the live child with that name. A child spawned again under the name of an exited child shared that name with the old record, and a call by the name went to whichever record came first, so an `agent_send` could type into a closed pane (issue #473). The one live record that matches a name or pane id now gets the call. When two live children share a name, the daemon refuses the call and lists each child id with its pane. An exited record answers only when no live record matches. `agent_list` marks each row whose name another record shares.
