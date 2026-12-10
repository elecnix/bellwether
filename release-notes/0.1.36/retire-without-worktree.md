---
prs: [736]
---
A session that runs outside any git worktree, and whose record doesn't claim a worktree, can now retire itself. `request_retirement` used to refuse it because its directory was no worktree, so its parent had to close its tab with `agent_stop`. The request now counts, the directory stays, and the reply uses the sentence `agent_stop` prints for that directory. When `request_retirement` refuses, the first words of the refusal now name the check that failed: the session, the worktree or the branch.
