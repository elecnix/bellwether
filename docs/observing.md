# Watching the fleet

An observer connection gives a person visibility into fleet changes without the
power to change it. When a session requests observe, the daemon sends its topology
and refuses every other request that would act on the fleet.

The topology records which session holds which child, which child another session
claimed rather than started, which child left its parent to become a peer, which
machine holds which pane, and which relay link is up. Each change arrives on the
stream as it happens. No polling is necessary.

## Make an observer

```sh
bellwether observer add dash            # prints the token once
bellwether observer add dash --out dash.token   # writes the token, mode 0600
bellwether observer list
bellwether observer remove dash
```

An observer's record lives at `~/.bellwether/observers/<name>.json`, mode 0600,
held as only the SHA-256 of the token. When you create the record, the command
prints the token once, then never again. The daemon refuses a name that already
exists, so each token is unique to one observer.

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
| `machine-reachable` | A machine that runs one of this fleet's children answers the relay |
| `machine-lost` | That machine stopped answering, and the link is reconnecting |

Each event specifies the parent session, the child when there is one, the
machine, the pane, and the time when the record says the change happened. The
daemon that holds the parent's record reports a child on another machine, so one
observer sees the whole tree without connecting to each machine.

The stream provides names, ids, harness sessions, hosts, panes, and times.
It does not provide brief text, messages, transcripts, secret values, or names.

## What it refuses

An observer connection accepts the snapshot, the pushes, and `bye`. The daemon
refuses every other request with `observer_cannot_act` before any dispatch.
So an observer cannot spawn, adopt, send, stop, restart, move, teleport, free,
read a transcript, grant or revoke a secret, report, resume, or take part in the
relay. Tests walk every request type and every tool that a session can call,
confirming the daemon refuses each one.

Observing must be the first request on its connection. The daemon refuses an
observe request from a connection that already said hello, joined a relay, or
posted a report. An observing connection serves only this purpose.

A daemon from a release before this one answers `unknown_type`. `bellwether
observe` names the release that brings the request. Every other tool keeps
working.

## Credential security

The daemon's socket is mode 0600. It accepts the session's identity on trust,
as always. The observer token represents a stream. The record enables that stream
to run. Without a valid token, the daemon answers `observer_refused`. The token
does not prevent a process of the same user from opening its own connection and
saying hello, because the socket itself has no controls.

The token establishes a boundary that matters in one direction. A connection that
observes cannot act. A program or account without socket access receives this
credential and cannot drive the fleet.

To let a party on another machine observe, run the command over SSH. Restrict
that key with a forced command, so the far side can run only the observer:

```
command="bellwether observe --observer dash --token-env BELLWETHER_OBSERVER_TOKEN",no-pty ssh-ed25519 AAAA... dash
```

The record must be on the machine that runs the daemon. The relay includes
nothing for an observer. This is intentional. A new relay request could break the
link on a daemon that predates it. An observer does not justify new traffic
between machines.

## Doctor

`bellwether doctor` lists each observer record, whether it currently watches, and
which machines it requested:

```
info  observer dash, added 2026-11-29T05:30:00.000Z, watching since 2026-11-29T05:45:00.000Z machines box
```
