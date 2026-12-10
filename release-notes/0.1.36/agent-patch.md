---
prs: [749]
---
`agent_patch` now changes an agent's metadata in one call. The `depth` field grants or refuses a child's depth request, and the `watch` field sets the child's watch thresholds. The `knowledge` field writes the paragraph a reader finds later, for the calling session or for one of its children. A field left out keeps its value, and `null` clears a field that accepts it. `agent_grant_depth`, `agent_watch` and `knowledge_write` leave the tool list. A session whose adapter is older than this release still calls them, and the daemon runs each call with its old meaning, so a threshold sent as `null` on the old `agent_watch` still keeps its value.
