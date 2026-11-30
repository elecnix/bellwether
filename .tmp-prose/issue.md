A parent ran `agent_send` on a child it had freed. Back came the peer address and a line telling the caller to use `peer_send`. That second call delivered the message at once to the same address.

Every call about a freed child goes through one guard in `runBellwetherTool`, which treats it as an act of a parent. `freedNotice` had already worked out the address and the relationship. So the tool sent the caller to a second tool to finish one call.

No part of that refusal protected the message.

Authentication runs on the pair's token, which the sender's peer book supplies and the daemon that stores the target's record checks. Bellwether types nothing into a peer's pane on either path. Only the tool's name differed.

After the fix, `agent_send` with `text` delivers to any peer whose address the session's peer book carries. The freed name, the child id or the pane id all work, in both directions and across the relay. Its reply opens with `X is a peer, not your child`, the freeing and the address, then reports the delivery.

`keys` goes nowhere for a peer, since keys go into a pane that is not the sender's. A live child wins a name it shares with a freed peer, while a name that matches two freed agents stops with both addresses. That stop also covers a freed entry whose book entry no longer exists. `peer_send` stays as it was.

— [drifting-mandrill-23](https://github.com/elecnix/pi-agent-name) 🤖
