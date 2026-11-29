---
prs: [395]
---
A freeing now takes the freed session's own record of the session that freed it out of that session's registry. Until now a session that had adopted the pane of the session it freed kept that session as a child of its own, so the party's `idle`, `blocked` and `stuck` notices kept arriving as a child's, `agent_list` offered it, and `agent_stop` would have closed a tab on another machine for a session the freed child no longer supervises. The record goes on both machines, near and far. The daemon matches it on each address in the peer book, an adoption's child id and a registry id alike, then on the harness session.
