---
prs: [770]
---
The `depth` field of `agent_patch` now grants depth to a child on another machine. The daemon there checks the new ceiling at the child's next spawn. A child there can ask for depth with `agent_request_depth`, and its parent reads the request as a report. When the relay link loses the other machine's answer, the child's record keeps the grant as pending, and the relay link sends it again each time it comes up. A machine that runs an older release refuses the grant by name.
