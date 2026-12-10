---
prs: [767]
---
A daemon that a service unit starts now finds `gh`, `git` and `ssh` when the unit's short PATH lacks them. It looks in the machine file's `binaries` entry first, which `bellwether machine binary gh --path PATH` writes. Then it searches the service manager's PATH, the login shell's PATH and the usual install directories. A session's PATH no longer counts. Retirement no longer reads a missing `gh` as unmerged work: its refusal says which program is missing and how to fix it. Doctor prints where the daemon found each program.
