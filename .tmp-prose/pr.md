## What changed

`agent_send` refused a freed child by name, gave the peer address, and told the caller to send it again with `peer_send`. That refusal guarded nothing. Authentication runs on the pair's token. The sender's peer book supplies that token, and the target's own daemon checks it. Bellwether types nothing into a peer's pane on either path.

A name that belongs to a peer now takes `text` to that peer's session, by the freed name, the child id or the pane id, and a freed child calls its former parent the same way, on this machine or across the relay. The reply opens with `is a peer, not your child`, the freeing and the address, then reports the delivery in the words `peer_send` uses.

`keys` goes nowhere for a peer, because keys go into a pane that is not the sender's. A live child wins a name it shares with a freed peer, so the message cannot go to the wrong one. When a name matches two freed agents, the call stops with both addresses. A freed entry whose address the peer book lost stops with the contacts that book keeps.

The parent's record and the peer book stay as they were, so no later reader takes a peer's message for a child's. `peer_send` is unchanged.

## Files

- `src/integrations/tools.ts`: routing for `agent_send` to a peer, `sendToPeer`, and both tool descriptions.
- `src/core/free.ts`: `peerNotChild` and `peerForSend`.
- `src/daemon/server.ts`: a freed child on another machine calls its former parent with `agent_send` over the relay.
- `docs/tools.md`, `docs/liberation.md`, and `release-notes/0.1.23/agent-send-reaches-a-peer.md`.

## Tests

The red case comes first. `test/integration/free.test.ts` turns the old refusal into a delivery, and adds the peer path by name, address and pane, both directions, the live child that shares the name, the ambiguous freed name, the book that lost the address, and `keys` refused. Across machines, `test/integration/free-remote.test.ts` covers a pair over the relay, then a link that is down, with no `agent.prompt` on the far herdr in either case.

Gates pass. `npm run typecheck` is clean, `npm test` passes 998 unit, 774 integration and 12 lab tests, and `npm run check:prose` with `check:prose-coverage` is clean.

## Model

The model doesn't change. The new path calls the existing `peerSend` transitions and leaves every field, spool entry and request state unchanged, so it cannot alter an interleaving.

Closes #999.

— [drifting-mandrill-23](https://github.com/elecnix/pi-agent-name) 🤖
