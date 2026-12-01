# Swapping a machine's daemon

One Bellwether daemon runs on each machine. That process keeps the registry, every outbox, the relay links and every session's connection. Replacing it with another build, or starting it under another environment, has so far waited for a moment when the machine had no child in a turn. On one machine that wait ran for hours, while the daemon it kept read the wrong herdr server.

A restart under a working child loses none of the child's work. A swap is still unsafe today, for reasons that each have a fix. Bellwether takes its herdr server from whichever process started it. A drain also cuts a call that runs past 60 s. The procedure below makes a swap safe with the code as it stands. A change after it takes the herdr server out of the daemon's environment, so a later swap stops needing to set it.

I read the code at `fc82421` and one machine's `~/.bellwether` on 2026-11-30. Writing this restarted nothing.

## State a restart rebuilds

The new daemon reads each item below from disk, or from herdr once a session connects again.

| What | Where it lives | How the new daemon finds it |
| --- | --- | --- |
| Child records, their briefs, the archive of exited children | `~/.bellwether/parents/<id>.json`, `prompts/`, `parents/<id>/exited/` | `readParent` reads every file, and `migrateParent` adds what an older release left out (`src/core/registry.ts:48-73`). An older record reads as it stands. |
| Watch thresholds | `stuckMs` and `inactiveMs`, on the child record | `limitsFor` reads them on the next watcher pass (`src/core/watch.ts`). |
| Turn state | `completionSeq`, `turnNotified`, `lastBusyAt` and `lastStatus`, on the child record | The watcher subscribes, takes a snapshot, and compares herdr's `completion_seq` with the record (`src/core/watcher.ts:998-1060`). A turn that ended while no daemon ran shows as a new number, and `turnNotified` stops the parent hearing one turn twice. |
| Unread events | the outbox file beside each parent record | The hello's answer lists them as `pending` (`src/daemon/client.ts:594-596`). |
| Held and unread messages, a held brief included | `messages` on the child record, or on the relay record for a child of a parent elsewhere | `unreadSessionMessages` picks the held, pushed and unanswered messages (`src/core/delivery.ts:361-365`), and the hello replays them (`src/daemon/server.ts:759-763`, `2100-2104`). The held brief from [#472](https://github.com/elecnix/bellwether/pull/472) reaches the child by this path after a restart. |
| Reports for a parent on another machine | the relay outbox under `~/.bellwether/relay/` | The far daemon deletes its copy after the parent's daemon acknowledges it, so a report written during the gap goes out on the next subscription. |
| Restarts, teleports and crossings in flight | `restartRequestedAt`, `teleportRequest` and `crossing`, on the records | `armPendingRestarts`, `armTeleportFor`, `armPendingTeleports`, `armParentTeleport` and `recoverCrossings` run when the session's service starts (`src/daemon/service.ts:183-216`). |
| Sessions and their tools | each adapter's connection | A dropped connection comes back after 200 ms (`src/daemon/client.ts:29`, `688-694`) and sends its pane watches again (`client.ts:696`). A call the draining daemon refused unrun goes once more on the next connection (`client.ts:327-332`). |
| Relay links this daemon dials | rebuilt from the records, with the last drain and the last connection kept in `relay/hosts.json` | `links.sync()` opens one for each machine that runs a child. |
| The link a parent on another machine keeps to this one | that parent's `ssh … bellwether relay-bridge` | The bridge exits when the daemon socket closes (`src/cli.ts:1060-1066`). The parent's daemon retries after 1 s, and doubles the delay to 5 min after each failure in a row (`src/daemon/relay-links.ts:201-202`, `867`). A link that was up comes back at 1 s. |

A restart drops three things:

- **A call still running 60 s after the drain.** The draining daemon waits for its calls in flight for `DRAIN_GRACE_MS` (`src/daemon/handover.ts:13`) and then closes every socket (`src/daemon/server.ts:1075-1098`). The client rejects the cut call with `the daemon connection closed` (`client.ts:688-694`). A spawn can run past 60 s. Its startup dialogs take up to 30 s (`src/core/spawn.ts:133-138`) and its session gets 30 s to connect (`src/core/send.ts:92`). The brief's copies cost 20 s each (`send.ts:84`). The record, the tab and the held brief stay, so the child usually starts. The parent reads a failed call, and may spawn that child again.
- **An observer's stream.** `bellwether observe` ends with the old daemon's socket, and its reader opens a new one.
- **The daemon's environment.** The next two sections cover why that matters.

## The idle window is a convention

`drainDecision` counts calls in flight and reads nothing else (`src/daemon/handover.ts:81-84`). No drain, hand-over or start reads a child's status. A child in a turn keeps running in its own pane, because herdr runs the pane and the harness runs the turn. Its adapter loses the daemon for well under a second, and a tool call the child makes meanwhile waits in `ensure()` for the new daemon.

One rule does read a turn, and it belongs to `agent_restart`, which refuses to quit a harness mid-turn (`src/core/pane-reuse.ts`). That rule protects a harness, not the daemon.

A log on the machine in question shows three hand-overs on the morning of 2026-11-30, and a `relay-confirm` line follows each one, reporting a far child still running in its pane. Those hand-overs ran under working children, and each child kept its record.

## The daemon's herdr server comes from its starter

A daemon starts with its starter's environment, less the session's identity (`src/daemon/client.ts:81-86`). `HERDR_SOCKET_PATH` and `HERDR_SESSION` pass through unchanged. A client that starts a daemon may be any of these:

- an adapter in a herdr pane, which herdr gave its own session's socket
- `bellwether relay-bridge`, which a parent's daemon on another machine runs over SSH, with neither variable set
- a person's shell

Each parent session's watcher reads the socket its hello named (`src/daemon/service.ts:111`), so a connected parent reads the right server. The daemon's own environment supplies the socket in each of these paths, through `resolveSocketPath` (`src/core/herdr-client.ts:109-117`):

- **The quiet pass** (`src/daemon/server.ts:253-296`, `src/core/quiet-parent.ts:42-70`). At the daemon's start, and each time a session's last connection closes, it lists the panes of "this machine's herdr". It records the exit of every child of an unconnected parent whose pane that list lacks, and an exit starts retirement. A wrong server that answers lists none of the right panes.
- **A relay prune** beside it, which reads the same list to judge whether a relay record's child still runs.
- **`relay-restart` without a session** (`src/core/restart.ts:1179`, `1214`), for a parent daemon that names none.
- **`crossing-take`** (`src/daemon/server.ts:1738`).

The machine in question runs two herdr servers: the default session, and a session with its own name that hosts the agents. The daemon's lock records a relay bridge as its starter, and that daemon's environment sets neither herdr variable, so the daemon resolves the default session. Its first start that morning recorded one child's exit within seconds, citing a missing pane. Whether that pane was in the other session is not proven here.

After `bellwether drain --stop`, the next daemon takes the environment of whichever client reaches the empty socket first. An adapter comes back after 200 ms, and a relay bridge after at least 1 s plus an SSH handshake, so the adapter usually gets there first. In two cases the next daemon ends up on the wrong server: that adapter runs in the default session's panes, or a bridge on a slow day gets there first. A drain without `--stop` starts the daemon from the shell that ran it, so that shell's environment decides.

## A drain starts its own daemon

`handOverDaemon` holds `daemon.starting` from the drain to the new socket (`src/daemon/client.ts:1181-1223`). Its own process then starts the next daemon, with its own environment, while every other client waits. On its own, that path runs only when the client's install carries a higher version by package version, then by protocol (`decideHandOver`, `src/daemon/handover.ts:64-77`). A drain does not wait for that condition.

`bellwether drain` runs those steps with an entry of its own choosing (`drainAndStart`, `src/daemon/client.ts:1729-1743`). It takes the marker whether or not another client holds it, then writes `drained.json` before it drains the daemon. Once the old daemon lets go, it starts whatever entry the record names. The clients that reconnect wait on the marker, so the daemon that answers them is the one the drain started, from the shell that ran the drain. A build that shares the daemon's version takes this path too, because the record and the marker select the code, whatever the version.

Until 0.1.25 the drain started nothing, and `drained.json` fixed the entry while the race above picked both the environment and the code. A client before 0.1.21 doesn't read the record at all, so a session of an old install that reconnected first started its own daemon and the machine flapped back to that build.

The installs on that machine are older than its running daemon, which runs from a copy of a development build. A drain there that leaves `drained.json` out lets the next client start its own install, an older release.

## Measuring the gap

A message in `daemon.log` gives its text without a timestamp, so the log can't say how long a swap took. The code still sets the bounds. A drain with nothing in flight closes on the same tick, at once, and the lock goes before the new socket opens (`src/daemon/server.ts:1171-1182`). Adapters come back within 200 ms, and a far parent's link after a second and one SSH connection, so a swap that cuts no call costs a reader a second at most.

## Swapping under working children today

[docs/upgrading.md](upgrading.md) holds these steps for a person who upgrades, and this page gives the measurements behind them.

1. **Read the state.** Run `bellwether doctor` from the install you are swapping to. Note its `versions:`, `starter:` and `relay` lines, and the number of sessions it lists.
2. **Give the build a higher version.** Set the version above the running daemon's, such as the next prerelease. A hand-over then holds `daemon.starting`, and the new daemon takes its environment only from that client. Never use a bare `bellwether drain` while the adapters on the machine run another herdr session.
3. **Time the swap by calls, not turns.** A child in a turn takes nothing from the swap. A spawn, move or teleport in its first seconds does need waiting, because a drain cuts a call after 60 s.
4. **Name the herdr server in the shell that hands over.** From any shell on the machine:

   ```sh
   HERDR_SOCKET_PATH=~/.config/herdr/sessions/<session>/herdr.sock HERDR_SESSION=<session> \
     <new install>/bin/bellwether relay-bridge < /dev/null
   ```

   The bridge runs the hand-over and connects once. It exits when its input closes.
5. **Read the new daemon's start.** The log ends with `handing over:`, then `drain: N call(s) in flight`, then `listening on … with pid P`. On Linux, read P's herdr variables: `tr '\0' '\n' < /proc/P/environ | rg '^HERDR_'`. Each one must match step 4.
6. **Read the fleet back.** `bellwether doctor` shows the new build on its `versions:` line, the session count from step 1, and every relay connected. On a parent's machine, its doctor shows the relay to this one connected again, and nothing waiting to go out. A child that was in a turn reports `idle` to its parent when the turn ends.
7. **Read the quiet pass.** The new daemon's log names any `exited: this machine's herdr no longer lists pane` line. Run `herdr --session <session> agent list` to confirm that herdr no longer lists each pane.
8. **Look for a cut call.** When step 5 reported calls in flight and the drain ran its 60 s, look in the parent records for a child with `startingUntil` set and no `harnessSeenAt`. Tell its parent before that parent spawns the child again.

To roll back, install a build whose version is above the new one and repeat steps 4 to 7. A rollback through `bellwether drain` works too, because the drain starts the daemon of the install that runs it and doesn't leave a race for the environment. Run it from a shell that specifies the herdr session you want the daemon to read.

## A daemon that reads each record's herdr server

Each pass that reads "this machine's herdr" takes the socket from the record it acts on, as `followPanes` does (`src/daemon/server.ts:311-335`):

- Bellwether's quiet pass groups unconnected parents by `herdrSocket` on the parent record, then lists each socket once. It skips a record whose socket it lacks. A child runs on its parent's herdr server, as `migrateParent` already assumes.
- A relay record keeps the herdr session that the parent's machine profile specifies. `relay-restart` already carries that session (`src/daemon/relay-links.ts:501-504`), and `relay-register` can carry it the same way. The prune then reads that session's agents, and a record without one gets `paneLive: undefined`, which keeps it.
- `crossing-take` and a `relay-restart` that specifies no session read the record's socket too, and fall back to the environment only for a record an older release wrote.
- `bellwether doctor` warns when a socket a record names does not answer.

The starter's environment then stops mattering to which herdr server the daemon reads. A swap stops needing a herdr variable, and a drain's race over the environment stops mattering. A machine with two herdr servers then gets each record read on its own server. At present the daemon settles on one of the two.

This change costs a new optional field on the relay record, `herdrSession`. It is a mutation, so the change lands with its TLA+ model change and a verdict row. These smaller costs come with the change.

- A quiet pass reads one `pane.list` for each distinct socket, in place of one per pass.
- An older parent record without `herdrSocket` loses its quiet-pass reconciliation while its session is away. Doctor names that record.

A second step would give each call its own bound, in place of the flat 60 s. A spawn registers the sum of its startup, session and brief waits, while a move registers its SSH timeouts. Such a drain then closes once those calls finish, or once their bounds pass. A swap during a spawn lasts as long as the spawn, at most a few minutes, and no parent reads a failed spawn that in fact started. The first step gains more, and it's the one to build first.

The code already supports most of the change:

- The records already serve a second daemon. Each daemon reads every record, and the hand-over reconnects every session, so taking the records over needs nothing more.
- The hand-over already picks one starter with `daemon.starting`. Only the bare drain lacks that.
- `herdrOfThisMachine` (`src/daemon/server.ts:253`) is a function called once per pass, so moving from the environment to the record changes its callers, and the daemon's lifecycle stays as it is.
- Parent records already keep `herdrSocket` from the hello (`src/daemon/server.ts:2070`).

## Alternatives that cost more

- **A daemon that binds before the old one steps down.** A second daemon would write the registry beside the first, and `docs/storage.md` promises one writer. The gap it would close is already under a second for adapters.
- **A request that points the running daemon at another herdr socket.** It saves a restart, and it keeps one herdr server per daemon, which can't serve a machine that runs two.
- **A supervisor, such as a systemd user unit, that sets the environment.** It fixes the starter only. Every client that finds an empty socket starts a daemon, so the supervisor races the clients unless each client learns to wait for it. That adds a service per machine to supply what one field on a record supplies.
