---
prs: [656]
---
The release now reads `mergeStateStatus` beside the check rollup, and a CLEAN answer turns an empty rollup into a settled one. Until its own workflows register, a pull request opened seconds ago also shows an empty rollup, and the 0.1.29 run read that as a repository with nothing to wait for. It merged at once, and GitHub refused the merge under the base branch policy. A BLOCKED merge now goes to the watch.
