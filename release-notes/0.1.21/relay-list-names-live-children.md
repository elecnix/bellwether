---
prs: [437]
---
A relay child list now names only the children its parent still runs. It listed every child the parent's registry included, exited ones among them, and the far machine read that as the parent still running each of them, so no relay record ever became provably stale: a machine kept all 13 after the prune merged. A child that has exited leaves the list, and its record goes at the next subscribe. A parent whose children have all exited leaves the list empty, so its records go by the 30-day bound. After this fix, Hawthorne keeps three records: the live child, and two freed pairs whose parent still runs and keeps the link (issue #436).
