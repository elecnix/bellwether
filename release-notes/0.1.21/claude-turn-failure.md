---
prs: [475]
---
`agent_list` now shows `last turn failed` for a Claude Code child whose last turn its provider refused, and the child's `idle` event names the error. A pi child already showed both. Claude Code writes such a turn as a synthetic assistant message flagged `isApiErrorMessage`, so the record keeps the provider's line and marks a refused credential as an authentication failure.
