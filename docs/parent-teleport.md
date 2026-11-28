# Teleporting a parent session

`agent_teleport` carries a child to another machine under the same child id, and it refuses a parent session. The refusal is about ownership, not about a missing field: the session's daemon keeps state that belongs to the machine it runs on. Ownership is the question. This page gives the two daemons that could own that state after a parent crosses. A cost list for each follows, then a recommendation. This page sets out a design that the code does not yet follow, and `agent_teleport` keeps refusing a parent until it does ([#235](https://github.com/elecnix/bellwether/issues/235)).

## The state a parent's daemon keeps

A parent record describes the session and its herdr pane and machine. It lists the children and how far into the child spool the parent has read. The record's id comes from the harness and the session, so the same session on another machine computes the same id there. The file is under `~/.bellwether/parents/`.

Beside that record, the daemon keeps three things:

- the spool of reports the children appended, and the outbox of events with one read flag per entry;
- one SSH connection to each machine that runs a child, which collects that machine's relay outbox;
- the herdr subscriptions, and remote herdr bridges, that watch the children's panes.

The parent's adapter, the pi extension or the Claude Code channel server, connects to that daemon. Because a parent is not a child of anyone, its hello omits the child id.

## Owner one: the daemon at the destination

On the destination machine, the daemon takes the record, the spool and the outbox, and serves the parent from then on. Its source daemon runs the carry, because it holds the record and already dials the destination's machine for children there.

A child's crossing gives the order. It copies the state to the destination and checks the copy. At the destination, the parent's session starts with the same harness and session, so its hello computes the same parent id and finds the record. Once the adapter's hello arrives, the destination dials every machine that runs a child and starts watching their panes. Then the source stops the parent's service and closes its links and watches. It removes or marks its copy. On the record, the mark gives the step, and the next daemon on either machine finishes or undoes the transfer.

This arrangement keeps several things worth the work. A daemon still serves only the sessions on its own machine. Every connection still starts at the parent's machine, now to the child machines rather than away from them. Restart, resume, self-teleport and doctor work on the parent's pane, because the daemon that serves the parent runs on the machine with that pane. Children do not change. Their relay records use the parent id, and their adapters still talk to the daemon on their own machine.

The transfer itself breaks, and the operator's access breaks.

- The wire needs a parent transfer request and answer, with a protocol bump and a feature entry. No daemon today accepts another parent's state.
- The destination needs SSH access to every child machine, with the operator's configuration and keys. A borrowed machine often has neither. Without a fallback, a teleport puts the parent on a machine where its relays fail.
- An in-flight report or event can go to the source after the destination took over. The copy and the mark must make that a replay, so neither a loss nor a second copy follows.
- An older destination must refuse the transfer by version, as every relay request does.
- A daemon that stops between the copy and the proof leaves two candidate owners. The mark and the recovery say which daemon serves the parent. A lock must keep both from serving the parent id at once.

For the SSH problem, one narrow fallback exists. Here the source keeps one connection open for the destination and forwards relay traffic, while the destination daemon writes the record. The source never serves the parent's tools or events.

## Owner two: the daemon at the source

Here the source daemon keeps the record, the spool, the outbox and the relay links. A resumed parent connects back to it from the destination through an SSH stdio proxy, so the parent's machine still opens the connection. Only the parent's host and pane change on the record.

This is much less code at the start, and it keeps every child connection where it already is. Its cost is permanent.

- The source machine now serves a session that no longer runs there. Sleep, a reboot, a disk loss or a decommission ends the parent, although the person moved away from that machine on purpose.
- Several acts touch the parent's own pane and assume the daemon's herdr:
  - restarting the caller;
  - resuming a parent whose pane has gone;
  - the pane-fate lines in `agent_list` and doctor;
  - a teleport of the parent itself.

  Each one needs a remote herdr path, and that pane belongs to the person.
- A daemon hand-over on the source, after an upgrade, must move the parent's proxy across it. A routine upgrade now crosses a machine boundary.
- Doctor on the destination does not find a parent record. Doctor on the source reads a session that is not there.
- A dropped SSH connection is indistinguishable from a session that quit. Tool calls cross a network hop, and a timeout is a failed call rather than a slow one.

## The refusal, and a fresh parent

The third answer keeps the refusal. A person starts a new parent at the destination, with a fresh registry, and the old parent keeps its children where they are. The tree, the event history, the children's depth ceilings and their records do not cross. Re-adopting the children under the new parent would collide with the old parent's claims and records, so the two parents cannot share them.

The refusal is already in place. It is also the only answer until one of the other two exists.

## Recommendation

Build owner one, as a parent crossing beside the child crossing. The order matters for recovery.

1. Model it first, in `Crossing.tla` or a new spec. The steps are the copy, the start at the destination and the adapter's hello. Cover the stop at the source and a daemon that stops on either side. The invariants are that one daemon serves a parent id, that the record and the machine that serves the parent agree, and that no report or event goes missing or arrives twice.
2. Add the transfer to the relay protocol, with a feature and a version check, so an older destination refuses it by name. The source dials the destination, as it dials a child's machine today.
3. Move the parent record with its `spoolOffset`, the spool, the outbox with its read flags, and the peer books of freed children. Check the copy, then start the session at the destination under the same harness and session.
4. Take the links at the destination after the adapter's hello proves the parent is there.
5. Check the destination's SSH access before the copy, and refuse the teleport when a machine does not answer, with the machine named. Offer the source as a relay only, never as the owner, and leave the registry with the destination daemon in every case.

Until that works, `agent_teleport` keeps refusing a parent. The refusal should identify the daemon on the session's machine as the keeper of the registry, the outbox and the relay links. It should also say that no daemon has taken them at a destination yet.
