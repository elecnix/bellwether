---
prs: [774]
---
A session can now hand Bellwether a script with `workflow_start`. The daemon runs it in a process of its own, and each `agent` call in the script starts a step as an ordinary child. After a crash of its runner or a restart of the daemon, the script resumes from its journal, so a step that finished doesn't run a second time. `workflow_list` shows each workflow's steps and budget, and `workflow_stop` ends one. The owner hears of the end once, with the script's result. `agent_stop` and `request_retirement` take `workflows: "stop"` for a session whose workflows still run, and refuse without it.
