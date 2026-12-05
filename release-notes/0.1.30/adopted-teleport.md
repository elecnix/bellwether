---
prs: [657]
---
An adopted child can teleport. `agent_teleport` refused one because a teleport closes the pane it leaves, and Bellwether closes only panes it opened, which left the sessions most worth moving with no way across machines but a fresh conversation. A caller now passes `close_adopted: true`, and the reply states which pane the teleport closed. The other refusals stay, among them a destination without an inbound path and an older harness there. `agent_move` keeps its refusal, because it has no such flag.
