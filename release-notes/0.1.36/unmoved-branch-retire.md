---
prs: [722]
---
Retirement no longer removes a worktree whose branch doesn't contain a commit of its own. Such a branch, cut from the default branch and never committed to, sits inside that branch, and retirement used to read it as merged. It now refuses, and says the branch has no commit of its own. A merge commit or a commit recorded on the branch's reflog still proves a merge, and the push and pull request proofs still hold. A move still lets such a worktree go without `accept_loss`, because the source doesn't keep any work of that branch. In a bare repository with linked worktrees, retirement also failed to see a stash, because `git stash list` needs a work tree there. It now reads the stash from the repository, so a stash on the branch refuses retirement in that layout too.
