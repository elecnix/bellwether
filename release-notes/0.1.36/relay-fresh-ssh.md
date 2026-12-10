---
prs: [752]
---
The relay now opens a new SSH connection on every attempt, and waits at most a minute between attempts. Before, a retry could go through a control socket whose connection had died. It then failed for minutes while a new `ssh` to the same machine answered in a second, with waits that grew to 5 minutes.
