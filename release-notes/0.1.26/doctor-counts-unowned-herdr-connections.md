---
prs: [559]
---
`bellwether doctor` warns about the herdr connections that pass the count a connected session reports, once 8 of them do. It used to warn on a flat threshold of 64, which the size of the fleet alone crossed: one Mac kept 65 open across 74 sessions with nothing wrong, because every pane a session watches costs a connection. The per-session warning stays at 8. Tier-2 tests measure one session: one connection for its own pane, and one more when it has children. After it ends, whether it says bye or its process stops, the count comes back to zero, and 70 such sessions hand back all 70.
