---
prs: [452]
---
`agent_spawn` with `resume` and `workspace` now opens the returned child's tab in that workspace on the child's machine. When no workspace there answers to the name, it refuses before it writes anything. It used to ignore the workspace, bring the child back in the parent's workspace, and, once herdr had closed that one, make a new workspace under a label another live workspace already carried (issue [#450](https://github.com/elecnix/bellwether/issues/450)). A resume without a workspace no longer makes one under a label Bellwether does not own, and a restart follows the same rule. Bellwether also refuses a workspace for a child herdr still shows alive, because a message cannot move it.
