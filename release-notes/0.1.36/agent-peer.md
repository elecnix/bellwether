---
prs: [689]
---
A session can now make any running agent a peer with `agent_peer`, on this machine or another one. Afterwards it sends messages to that agent with `peer_send`. Neither side's parent or children change. Before, a session had to adopt the other agent and then free it, which supervised the target for a while and failed on a target another session already held.
