# Freeing a child, either way

Freeing ends supervision. A parent can free a child, and a child can free itself from its parent. Both directions make the same change, in one registry and two peer records, and neither closes a tab or ends a session. To close the tab, the parent calls `agent_stop` instead. That act differs: it ends the child and retires its worktree.

The child leaves the parent's registry for the parent's `freed` history and becomes a peer, addressed by its child id. The pair can still message each other over the machine link, in either direction. Neither one's turns wake the other.

```text
agent_free child=writer reason="it owns the docs now"
bellwether free writer --reason "it owns the docs now"
```

From the child, the same tool ends the supervision, naming its parent's address or its own child id:

```text
agent_free child=<parent address>
agent_free child=<own child id>
```

## What changes for the parent

- No `idle`, `blocked`, `stuck`, `inactive` or `exited` event about the child starts the parent's turn. The watcher drops the child's pane and the unread events it still held for that child, so an event that waited does not arrive after the freeing.
- The child's briefs leave the parent's record and go to the child's own record.
- A report from the child, whether from its tool or its shell, goes nowhere, and the daemon tells the child why.
- `agent_list` leaves the child out of its table and lists it under `Freed`, with who asked for the freeing and when. The roster line leaves the child out too. The registry keeps the child under `freed`, recording its id, its name, when it left, who freed it and why.
- `agent_read`, `agent_stop`, `agent_restart`, `agent_move`, the secret tools and a resume through `agent_spawn` refuse the child by name and give the path back. `agent_send` with `text` reaches it instead, as [a message between peers](#messages-between-peers) does.

A parent can take the child back. `agent_adopt` on its pane makes it this session's child again, under the same child id, with the history its knowledge entry keeps, and Bellwether writes its launch files again, so a restart after the adoption works. The pane must run that freeing's harness session. Bellwether refuses another session at the same name or pane and gives both session ids. When the freeing has no session, Bellwether will not reuse its id. The adoption also ends the pair's peer link on both sides, because the relationship is a parent's again. Freeing the child once it works again is the same call as before. A parent can adopt back a child that freed itself the same way, and neither side can free the other twice.

## What changes for the freed child

Bellwether delivers a notice into the child's session. Bellwether types nothing into the pane.

A child that frees itself reads the answer to its own call. When the daemon that keeps its record is away, the answer arrives later as a notice in the child's session. Its former parent hears once, at its next turn, as a peer message.

The parent's record says that the child asked.

A freed session's own registry may still hold the session that freed it as a child of its own, as when it had adopted that session's pane. The freeing drops that record, so no `idle`, `blocked`, `stuck` or `inactive` notice about that session arrives as a child's, `agent_list` does not offer it, and `agent_stop` cannot take it and close a tab on another machine for a session the freed child does not own. It goes on the child's own machine as well. The daemon matches it on each address in the peer book, an adoption's child id and a registry id alike, then on the harness session, because one session can answer to two addresses and herdr can report a pi session as the path of its transcript.

An adoption claim that such a session left on a pane of the machine that freed it goes too. One relay record stands there for each pane a parent on another machine adopted, under the adoption's child id and the session's registry id. Such a claim keeps the pane's holder a parent that no longer supervises anything until the session there runs again, and the parent that would have ended it has left, so the freeing removes it. Its own machine answers `relay-free` with the ids of the records it dropped, and each claim whose child id and parent id match one of them goes.

`parent_report`, `agent_request_depth` and `request_retirement` stop working, because no parent answers them. A freed child keeps the depth ceiling it had, and raises it itself with the `depth` field of `agent_patch`, as [A freed agent's ceiling](depth.md#a-freed-agents-ceiling) gives. Every tool that any session has stays, `peer_send` included. Any call that would treat the child as a child answers `freed, not your child`, with the address to use.

On the child's machine, the daemon writes the child's own record to `~/.bellwether/peers/<child id>.json`, with mode 0600, and it shows who freed the child and when, along with the briefs it received and whether the child asked. One entry records the former parent's address and the pair's token. The parent's daemon writes a matching entry, with the same token, to its own file.

## Handing a child to another session

More children than one session can run can now go to another session with `agent_give`, and the child's reports have a parent to take them at every moment of the move. Freeing the child first and letting the other session adopt it leaves a gap: during that gap its reports fail, and an adoption that races the freeing can leave it outside every registry ([#600](https://github.com/elecnix/bellwether/issues/600)).

```text
agent_give child=writer to=nanny reason="the nanny runs the far build"
agent_give child=writer to=<peer address>
```

The recipient is one of the caller's own children, named by its name, its id or its pane, or a peer whose registry sits on this machine. It reads one notice with the giver's name and the reason, and does nothing else. The child keeps its child id, and its record arrives with its briefs, its unread events and its watch thresholds. It hears once which session its reports go to now.

Under the child's lock, the record moves. A child on another machine has its relay record moved in the same call, so that machine sends its reports to the recipient from then on.

Bellwether writes the recipient's registry first and the giver's second, so a daemon that stops partway leaves the child in both registries, which the next pass reconciles. The child never leaves both at once. A report that still addresses the giver follows the child, and so does one that arrives while the move runs.

Should the child not work out there, the recipient can send it back with `agent_return` and a reason. Only the session that gave the child may receive it. A child that came back that way does not go back again, so free it, or pass it to the session that needs it.

Refusals leave everything as it was. A give stops when the recipient is on another machine, when it is below the child in the tree, and when the caller names the child itself.

A child that has exited stays where it is. One that is moving, restarting or teleporting, or that asked for its retirement, waits too. A child whose newest brief it has not read stays as well, and so does one holding a live secret grant, because only the session that asked may revoke that. [authority.md](authority.md) gives what a session may do with the child it holds.

## Linking two running agents

`agent_peer` makes two running sessions peers without a parent or child step between them. Only the caller and one other agent take part, and the rest of their state stays as it was. Before that tool existed, a session adopted the other's pane and then freed it. This put the target under supervision for a while, and it could not reach a target another session already held.

```text
agent_peer target=w1:p5 reason="to compare the release notes"
agent_peer target=child-box:w7R:p1
agent_peer target=writer
```

The target is a pane, a herdr agent name, `machine:pane` for a saved herdr machine, one of the caller's children by name, id or pane, or a session on this machine by its address. Targets include a root session or any session's child. Also valid are a parent with children of its own, or the caller's own parent or child.

The link leaves each registry's children, each session's parent and every watch threshold as they were. Neither side's turns wake the other, and neither one's reports go to the other. Each side's peer book gains one entry, with the relation `peer`, the other side's address and one token for the pair. One notice tells the target's session who linked with it and the address to reply to. From then on `peer_send` carries messages both ways, and the other session gets each one as an event at its next turn.

Your own child and your own parent link at once, since supervision already joins the two of you, on this machine or another. A freed pair keeps its token, and the call returns its address. Any other target gets a request first.

### Asking to link

`search_agent` also finds sessions that another session holds, and sessions without a holder. Such a session never agreed to hear from the caller, so `agent_peer` on it writes a request in place of a link:

```text
agent_peer target=w1:p5 reason="you hold the deploy notes I need"
```

The target's peer book records the request with the caller's address, name and reason, and without a token. Bellwether puts one notice in the target's session, with the caller's name, its reason and the two calls that answer it. Until an answer comes, `peer_send` refuses the pair in both directions and says that the request waits.

Either call below answers. Its `target` takes the caller's address or pane, with `machine` for a caller on another machine. A name works too when only one request comes from it:

```text
agent_peer target=claude-code-a1b2c3d4
agent_peer target=claude-code-a1b2c3d4 decline=true
```

The first call accepts. Both sides have then asked for the link, so it forms as the section above describes, and the caller reads once that the target accepted. The second declines. The caller reads once that the target declined, with the time until which Bellwether refuses a new request.

Bellwether limits how often a session asks:

- A second request while one waits doesn't change either book, and the target doesn't read it.
- Inside the window of a decline, Bellwether refuses a new request, and the target doesn't see it. The target's own book keeps the decline too, so Bellwether refuses a caller whose book lost it.
- A request without an answer lapses after the window, and the caller may then ask once more.
- One session keeps at most `PEER_ASKS_WAITING_MAX`, five, requests that wait for an answer. Calls made at once in one turn count against it too.
- When two sessions ask each other, the second request accepts the first, and the pair links.

The window is `PEER_ASK_WINDOW_MS`, 24 hours, in `src/core/peers.ts`. No setting turns the request step off.

A link that `agent_peer` made before the request step existed stays a link: `peer_send` crosses it both ways, and a call on that pair returns its address. A pair whose target lost its side heals on the next call without a request, because the caller's book still keeps the link.

A request to a target on another machine crosses as `relay-peer`, and the daemon there writes the request in the target's book. That machine never dials back, so the target's answer waits in its relay outbox, with the pair's token when it accepts. The caller's daemon collects it, writes the caller's side and tells the caller. Each answer stores the time of the request it settles, so an answer to an earlier request never settles a later one. An acceptance made inside the window still counts when it arrives after the request lapsed, because the caller's book keeps the request for `PEER_ASK_GRACE_MS`, another 24 hours, and the caller's daemon keeps the relay link to that machine open while the book keeps it. When a machine runs a Bellwether that predates the request step, its probe answer lacks the step's marker, and the call stops before the write, with the release that brings the step. [model/PeerAsk.tla](https://github.com/elecnix/bellwether/blob/main/model/PeerAsk.tla) checks that a token and a message exist only after both sessions agree, that both books agree on the link once no answer is in flight, and that a target that declined reads a request at most once per window.

A session's address is the one its peer book already uses, or else its child id, or else its registry id. A session's own parent knows it by that child id, so a link doesn't add a name.

### Refusals

`agent_peer` refuses these targets and doesn't write anything:

- the caller's own pane;
- a pane with no agent herdr recognizes;
- an agent whose session never loaded a Bellwether adapter, because nothing on its machine could keep a peer's address or read a peer's message;
- a session that has exited, which herdr no longer shows in any pane;
- an agent on a machine whose Bellwether predates the link, named with the release that brings it.

When an earlier link or a freeing already joined the pair, `agent_peer` returns the pair's address and leaves both books unchanged. It doesn't tell either side again.

### The pair's token

Before it writes anything, `agent_peer` reads two things from the target's machine: the target's address, and the caller's token as the target's book records it. Then it offers one token: the pair's existing token, or a new 256-bit one when neither book has one. Each book keeps the smaller of its stored token and the offered one. Both ends of a pair can link at once. Each end writes the other's book in an order the other can't see. With that rule, both books end with the same token. The next link gives the caller's token back to a pair whose far book no longer exists. [model/PeerLink.tla](https://github.com/elecnix/bellwether/blob/main/model/PeerLink.tla) checks the three cases.

### A target on another machine

The caller's daemon dials the target's machine, as it does for an adoption. It sends `relay-peer`. On that machine, the daemon finds the target's record by the session herdr reports in the pane. It writes the target's side of the pair and tells the target. The caller's book records the target's machine, and the caller's daemon keeps the relay link open while that entry stands, because the target's machine never dials back. A message from the caller crosses as `relay-message` with the pair's token. A message from the target waits in its machine's relay outbox under the caller's registry id, as a freed child's message to its former parent does, and the caller's daemon checks the token when it collects it.

## Messages between peers

A peer message needs an address and a text. Either direction works, and it doesn't matter which side asked for the freeing.

```text
peer_send to=a1b2c3d4e5f60718 text="Is the build green?"
agent_send child=a1b2c3d4e5f60718 text="Is the build green?"
```

Both calls reach the same session by the same route, with the pair's token. `agent_send` finds the peer by the name, child id or pane id that this session freed, and it takes a freed child's former parent in `child`. The reply opens by saying what the target is, `writer is a peer, not your child: it was freed at … (by this session), and its address is …`, and then it reports the delivery in the words `peer_send` uses.

The opening line keeps a reader from taking a peer for a child, whichever tool carried the message.

`agent_send` with `keys` reaches no peer, because keys go into a pane, and a peer's pane is not the sender's. A live child of the same name takes the call, since a caller who names its child means the child.

A message to a freed child enters its session the way a parent's message does. If the session doesn't take it, the daemon types nothing into the pane, since the sender no longer controls that pane. In the other direction, the former parent receives a message as a `peer-message` event at its next turn, and the event explains how to reply.

Each side knows only the addresses its own record lists. No call lists another agent's peers, and a freed child cannot list its former siblings. When a caller gives an address it doesn't hold, the refusal lists only that caller's own contacts.

`peer_send` reads the session's peer book from disk before it refuses, so a restart or an upgrade does not take the relationship away. A session can go by more than one address: a freeing writes the book under its registry id, while an adoption of its pane gives its adapter another child id. The call tries each of them, and sends from the book that lists the target, because the target's own record stores that same address for the pair.

A freeing also gives the session an address it keeps when its adapter's hello had no child id. The daemon writes that address on the session's own registry record as `peerAddress`. A session that reconnects after its daemon rewrites the record finds the address again in the peer book that the freeing wrote on its machine. When no session on the caller's machine answers to the address, `peer_send` asks every machine whose relay link is open before it refuses, and the refusal lists the answer from each one. So a pair still exchanges messages when the freed child runs on a machine of its own.

Once the pair has been quiet past its bound and the relay link has closed, that machine prunes the pair's relay record. The child's peer book stays, and it carries the pair's token and the address of the child's session. A message from the former parent enters that session all the same, and the reply says which machine the child runs on. A refusal that another machine answered says which machine it was, so a reader does not take it for this one's. When the child's machine has no record and no book, the refusal says so.

A message for a session that left waits in its spool, and the reply to `peer_send` says so. It opens with `Held for`, says when that session left or how its pane ended, and never says `Sent`. The session reads the message when it says hello again. On another machine, a daemon from 0.1.43 or earlier still answers `Sent`.

## The peer token

At freeing, the parent's daemon draws a random 256-bit token for the pair, and each side's record stores it. Each message includes its sender's address and the token, and the target's daemon checks that token against the copy its record stores for that sender. A message with a missing or wrong token gets dropped.

When the daemon cannot serve an address itself, it offers the message to each machine whose link is open, and every one of them checks the token against its own record for the pair and refuses a pair that record does not list.

This design follows the sealed relay that [#209](https://github.com/elecnix/bellwether/issues/209) proposes, where holding an address also requires the token.

A first authentication step, the token still leaves these gaps:

- A process of the same user can read the record files.
- A process of the same user can connect to the daemon socket and claim a child id, because the daemon still takes an adapter's identity on trust.
- Someone who captures a message can replay it, since nothing numbers messages.
- No call rotates or revokes a token.

## A child on another machine

Freeing ends the parent's ownership of the child. From then on, the relay connection serves the pair's messages. The parent's daemon is the only one that dials, so it keeps the SSH connection to the child's machine open while a freed child runs there.

When the parent frees, its daemon sends `relay-free` over the link, and it reports success only once that machine answers. That machine writes the child's record and marks its relay record freed. As before, it doesn't store an address for the parent's machine. When the link is down, or that machine does not answer, the free refuses and names the machine, and this session keeps the child: it doesn't write a peer book here, and the child's turns go on starting this session's. A request the relay lost may have reached that machine all the same. Free the child again once the machine answers. A reply that reports success is what a later adoption depends on. The request lists the addresses that name the freeing session, so the child's own registry there also drops that session as a child of its own, and the notices about it stop on that machine as well. The answer lists the records it dropped there, so the parent's machine releases the adoption claims the freed session left on its own panes. A machine whose Bellwether predates that answer keeps the claims, and each pane keeps its holder as it did before.

On the child's side, the machine keeps only its relay record, so it writes the request to its relay outbox as it writes a retirement request. Over the link, the daemon with the child's record collects the request. It then frees the child, writes both records and replies. A child whose own daemon never reaches the parent's daemon still gets the freeing when the link comes back, because the request waits on disk.

The request rides in a field of a relay entry, and an older daemon would read the entry as the report its text describes, freeing nothing. So the child's machine sends the entry only to a daemon that states protocol 5 when it subscribes. For an older daemon it marks the request refused and names the release that serves it, and `bellwether doctor` prints that line. A daemon on protocol 4 keeps its link open.

Once the record shows the freeing, the link serves the pair's messages only. On the child's machine, the daemon refuses a transcript read, a restart, a retirement, a key request, a sealed grant, a revoke and a question about the child's pane for a freed child. Each refusal says when the freeing happened, and gives the child's peer address. That answer comes from the machine that stores the record, so a session that kept the link open hears it too. From its own registry, the former parent's tools refuse the same acts.

Adoption is the path back. `agent_adopt` on a freed child's pane makes it this session's child again under the same child id, not under a new one, because the freeing kept that id as its peer address and the knowledge entry kept its history. Bellwether writes the child's launch files again, because the freeing removed them. Once a machine records the freeing, that record serves the pair's messages alone, so another session can adopt the pane without a cleanup by hand (issue [#564](https://github.com/elecnix/bellwether/issues/564)). The freed child's adapter may go on saying hello from that pane, and nothing there depends on that hello.

Messages cross the link both ways. A message from the parent includes the token, and the daemon there checks it. The child's message waits in its machine's relay outbox, as a report did, and the parent's daemon checks its token on collection.

## Refusals

`agent_free` refuses the following children and leaves everything unchanged, whichever side asks:

- a child that runs on a machine that does not answer, since Bellwether records the freeing there first. The refusal names that machine, and this session keeps the child;
- an adopted session whose harness session herdr has not reported, because its daemon could not find a peer address for it afterwards. Bellwether frees an adopted session whose session is on record like any other, in either direction;
- a child that has exited, since no session remains to receive messages at its address;
- a child that is crossing to another machine;
- a child with a restart or a teleport pending;
- a child that has asked for retirement;
- a child with no record that it has read its newest brief, since no one would deliver that brief afterward;
- a child with a live secret grant, since the record that closes the grant would leave the registry with the freeing. Revoke it with `secret_revoke` first, or wait until its ceiling passes. A child ending its own supervision needs its parent to do the same.

## Freed worktrees

Nobody reaps a freed child's worktree. The daemon retires only a parent's child, so the worktree and branch stay where they are, and the freed child owns them. For that reason, the freed child loses `request_retirement`.

## Doctor

`bellwether doctor` prints one line for each child that a session on the machine freed, and one line for each freed agent whose record the machine stores. Each line says who asked for the freeing: the parent, or the child itself. When a child's own daemon asked and the parent's daemon has not taken the request, or refused it, doctor prints that too, as it does for a pending retirement. No doctor line prints a token.
