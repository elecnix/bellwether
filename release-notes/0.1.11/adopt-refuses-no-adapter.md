---
prs: [325]
---
`agent_adopt` now refuses a pane whose harness takes its Bellwether server from a configuration a spawn writes for one child. An adapter cannot reach that session, so it could never call `parent_report`. When an adopted pi, Claude Code or omp session has no adapter yet, its record keeps `noAdapter` with the reason. `agent_list` shows `no adapter`, and a hello from the pane or a report clears it.
