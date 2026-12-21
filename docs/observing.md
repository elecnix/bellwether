# Watching the fleet

An observer connection gives a person visibility into fleet changes without the
power to change it. When a session requests observe, the daemon sends its topology
and refuses every other request that would act on the fleet.

The topology records which session has which child, which child came by adoption
rather than from a spawn, which child left its parent to become a peer, which
machine has which pane, and which relay link is up. Each change arrives on the
stream as it happens, and nobody has to ask again.

## Make an observer

```sh
bellwether observer add dash            # prints the token once
bellwether observer add dash --out dash.token   # writes the token, mode 0600
bellwether observer list
bellwether observer remove dash
```

An observer's record is a file at `~/.bellwether/observers/<name>.json`, mode
0600. It contains only the SHA-256 of the token. `bellwether observer add` prints
the token once and never again, and it refuses a name that already exists, so
one observer never gets another one's token.

Removing the record ends every stream using it. The daemon reads the record
again before each push, so a removed observer receives nothing after removal.

## Watch

```sh
bellwether observe --observer dash --token-file dash.token
```

The command prints the topology as it stands, then one line per change:

```
TOPOLOGY 2 session(s), 3 child(ren), 1 peer(s), 1 machine(s)
  session claude-code-8d935d18 on here, connected, child b5c2...
  child   worker (b5c2...) of claude-code-8d935d18 on box in pane w7:p3, live, spawned
  peer    old-hand (b5c2...) was a child of claude-code-8d935d18, freed ...
  machine box connected since 2026-11-29T05:40:00.000Z
2026-11-29T05:41:02.000Z  child-spawned  child second (d1f3...) of session claude-code-8d935d18 appeared on box in pane w7:p5, running claude
```

`--json` prints the snapshot and each push as one JSON object per line, for
another program to read. Use `--machines box,other` to keep only events from
those machines. The snapshot shows the whole fleet regardless.

Provide the token via `--token-file`, or via the variable that `--token-env`
names. The default variable is `BELLWETHER_OBSERVER_TOKEN`.

## What arrives

| Event | What changed |
| --- | --- |
| `child-spawned` | A session gained a child Bellwether started |
| `child-adopted` | A session took on a child that was already running |
| `child-exited` | A child's harness ended, or its record left without becoming a peer |
| `child-moved` | A child's session moved to another machine, or is moving |
| `crossing-failed` | A move or a teleport failed and the daemon could not restore the child |
| `pane-claimed` | A child's pane changed |
| `pane-lost` | A child's record no longer points to a pane |
| `child-freed` | A child left its parent and is a peer with an address now |
| `session-connected` | A session said hello to the daemon |
| `session-left` | A session's last connection closed |
| `session-moved` | A session's record followed it to the pane herdr reports |
| `session-ended` | herdr reports a session in no pane and no connection is open for it |
| `machine-reachable` | A machine that runs one of this fleet's children answers the relay |
| `machine-lost` | That machine stopped answering, and the link is reconnecting |

Each event specifies the parent session, the child when there is one, the
machine, the pane, and the time when the record says the change happened. The
daemon that holds the parent's record reports a child on another machine, so one
observer sees the whole tree without connecting to each machine.

`agentName` comes from the session's harness. pi reports the name that session
goes by, and the report can arrive after the session said hello. That name goes on
the session's record. When the harness named it nothing, the record has no such
field, so a reader that never looks for it reads the record as it did before.

A session that restarts ends its last connection and opens a new one, so its
`session-left` and `session-connected` events tell the two processes apart. For
one look instead of a stream, `bellwether doctor` says when the session
connected, and adds its restart time when a record on that machine has one
([How to read doctor's upgrade status](upgrading.md#how-to-read-doctors-upgrade-status)).

A session that herdr no longer lists, with no connection open for it, carries
`ended` with the pane it last ran in, and a later hello clears it. A session the
daemon followed to another pane gains `paneFollowed`, with the pane it left, the pane
herdr reported and when.

The stream provides names, ids, harness sessions, hosts, panes, and times. It
does not provide brief text, messages, transcripts, or secret values.

## What it refuses

An observer connection accepts the snapshot, the pushes, and `bye`. The daemon
refuses every other request with `observer_cannot_act` before any dispatch. So an
observer cannot spawn, adopt, send, stop, restart, move, teleport, free, read a
transcript, grant or revoke a secret, report, resume, or take part in the relay.
Tests verify this by walking every request type and tool that a session can call.

Observing must be the first request on its connection. The daemon refuses requests
from a connection that already said hello, joined a relay, or posted a report. An
observing connection serves only this purpose.

Older daemons answer `unknown_type` to this new request. `bellwether observe`
names the release that brings it. Every other tool keeps working.

## When no daemon runs

An observer never starts a daemon. Starting one is an act. When no daemon
answers on its socket, `bellwether observe` prints one line on standard error and
tries again later. Each wait doubles, from a quarter of a second up to 30 seconds.
Once a daemon starts, the observer attaches to it and prints the snapshot again.
So a collector that a service manager runs, for weeks at a time, keeps running
through every restart of the daemon it watches. If someone
removes the Bellwether home, though, there is nothing left to wait for: the
observer prints one sentence and exits with status 1.

## Credential security

The daemon's socket is mode 0600, and the daemon accepts a session's identity on
trust, as it always has. Any process of the same user can open its own connection
and say hello, and the observer token does not close that path.

A party that cannot open the socket still gets a real limit from the credential.
An observer token belongs to one stream, and its record lets that stream run.
Without a valid token the daemon answers `observer_refused`. A connection that
observes cannot act, whatever it sends, so an account that receives the
credential cannot change the fleet through it.

To let a party on another machine observe, run the command over SSH. Restrict
that key with a forced command, so the far side can run only the observer:

```
command="bellwether observe --observer dash --token-file /home/dash/.config/bellwether/dash.token",no-pty ssh-ed25519 AAAA... dash
```

Keep the record on the machine that runs the daemon. No relay data crosses the
link for an observer. By design, a new relay request could break the connection
to a daemon that predates the observer feature. An observer does not justify new
traffic between machines.

## Doctor

`bellwether doctor` lists each observer record, the current watch status, and
machines it requested:

```
info  observer dash, added 2026-11-29T05:30:00.000Z, watching since 2026-11-29T05:45:00.000Z machines box
```
