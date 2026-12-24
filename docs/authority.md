# Who may act for a child

Before a parent acts on a child, Bellwether checks whether that parent may act for it. The module `src/core/authority.ts` gives the answer. It reads five fields on the child record: `origin`, `adoptInDoubt`, `claimUnconfirmed`, `farRecordLost` and `replacedBy`. It is the only module that writes them.

## Sources of authority

Bellwether reads a child's holder from these sources:

- **A registry.** Each parent's registry on its own machine lists its children.
- **A claim.** A parent adopting a pane on a second machine leaves a claim in that machine's relay records.
- **A peer book.** Once freed, a child keeps a peer book instead of a parent ([#262](https://github.com/elecnix/bellwether/issues/262)) and leaves its parent's registry, so a parent's act finds it by name only to refuse with the address to use instead.

When two of these sources identify the same pane or child, and Bellwether cannot tell which one is right, it refuses. The refusal lists both sources. Bellwether doesn't pick one.

## Standings

Each child has one standing, read from its record:

| Standing | When |
|---|---|
| started | Bellwether started the child, by a spawn or a resume. An adopted child that a resume relaunched in a tab Bellwether opened counts too ([#256](https://github.com/elecnix/bellwether/issues/256)). |
| adopted | The parent adopted a pane on its own machine. |
| claimed | The parent adopted a pane on another machine, and its claim stands there. |
| stale | The child's machine lost its record of the child, as after a reboot, and nobody else holds the pane there. |
| unconfirmed | The relay lost the answer to an adoption on another machine. Or the relay came back, and since then that machine has not confirmed the claim ([#257](https://github.com/elecnix/bellwether/issues/257)), or that a started child still runs in its pane there ([#298](https://github.com/elecnix/bellwether/issues/298)). |
| contested | The child's machine holds the pane for someone else: another parent, or this parent under another child id. |
| replaced | The child's machine holds the session under another child id. |
| freed | The child has no holding parent any longer. |

## The decision table

Standings label the rows, and the acts a parent requests label the columns. A "yes" records only the authority's answer, since the act's own module can still refuse, such as when the child is moving or has no recorded session.

| Standing | message | restart | resume | move | teleport | retire | free | give | watch |
|---|---|---|---|---|---|---|---|---|---|
| started | yes | yes | yes | yes | yes | yes | yes | yes | yes |
| adopted | yes | yes (1) | yes | no (2) | yes (3) | no (4) | yes (5) | yes (11) | no (10) |
| claimed | yes | yes (1) | yes | no (2) | yes (3) | no (4) | yes (5) | yes (11) | no (10) |
| stale | as its holding row | as its holding row | as its holding row | as its holding row | as its holding row | as its holding row | as its holding row | as its holding row | as its holding row |
| unconfirmed | no (6) | no (6) | no (6) | no (6) | no (6) | no (6) | no (6) | no (6) | no (6) |
| contested | no (7) | no (7) | no (7) | no (7) | no (7) | no (7) | no (7) | no (7) | no (7) |
| replaced | no (8) | no (8) | no (8) | no (8) | no (8) | no (8) | no (8) | no (8) | no (8) |
| freed | no (9) | no (9) | no (9) | no (9) | no (9) | no (9) | no (9) | no (9) | no (9) |

The reasons:

1. A restart quits the harness in the child's own pane and starts the same session there, so it closes nothing a person opened ([#419](https://github.com/elecnix/bellwether/issues/419)). It waits for herdr to report the child idle or done with no dialog and an empty input box before any key goes out.

2. A move closes the pane it leaves, and Bellwether closes only panes it started.

3. A teleport of an adopted or claimed child closes only its source pane, after the copy at the destination passes verification and the checks in `src/core/adopted-pane.ts` pass ([#858](https://github.com/elecnix/bellwether/issues/858)). Those checks require the pane to run the child's session and the harness to be its foreground program. They also refuse an input box with unsent text, and a pane whose tree holds another process beside the harness and its servers. Each refusal specifies the check it failed, and a flag lifts only what the teleport's own reply quotes.

4. Bellwether never removes the worktree of a child it did not start.

5. A freeing leaves the pane open and the worktree where it is, so the rules that keep an adopted child from a move don't apply. Either side may ask for it, provided herdr has reported the session's harness id. The freeing writes the child id, which becomes the peer address, on the session's own record, and that record is what its daemon looks the address up in.

6. Whether this parent or another holds the pane, the record doesn't say. The watcher queries that machine again, and the act waits for the answer.

7. Where the sources disagree, the refusal lists both. Stop the child under the parent that shouldn't hold it, or adopt the pane again once the other holder releases it.

8. An act goes to the child id that now stands for the session.

9. This child has no holding parent. Reach it with `peer_send` at its address.

10. Text from an outside source would enter the child's session, which started under someone else's settings. That session can still add its own watch with `watch_add` ([watches](watches.md)).

11. Giving moves a record between registries on one machine and closes no pane, so it asks no more of a parent than a freeing does. The child keeps how it came, so the recipient holds it as adopted or claimed, and the acts of that row still apply to it there.

This cell carries three conditions of its own. Both sessions have to be on this machine. The child has to have read its brief, and the giver must revoke any live secret grant first, because only the session that asked may revoke one. A child that holds children of its own moves only to a session at the same depth, since a deeper one would change what those children may do.

A recipient can send a child back with `agent_return` and a reason, and only to the session that gave it. Returns are rare and discouraged: a child that does not suit the recipient is usually better freed or given to the session that needs it. A child that came back by a return does not go back again.

Stale rows answer as the row for how the parent holds the child: started, adopted or claimed.

## The landing of a resume on request

A plugin a person trusted can ask the daemon to bring a session back, such as when an answer arrives on a card the session posted before it retired ([plugins](plugins.md#resume-on-request)). The session comes back as a child of whatever holds it now, read from the records on this machine. It never becomes a child of the plugin or of the daemon. A plugin isn't a session and doesn't read reports, so a child of it would report to nobody while it looked supervised ([#596](https://github.com/elecnix/bellwether/issues/596)).

A request whose `by` is `person` comes from a person's own act, such as an answer saved on a card. The daemon takes that field only from a plugin that may resume at all: a granted attached plugin, or a supervised one whose preset sets `mayResume`.

| What the record says | A person asked | Another plugin asked |
|---|---|---|
| a parent that has not retired, running or not | that parent's child | that parent's child |
| a parent that retired, and the adopter its retirement named | the adopter's child | the adopter's child |
| an adopter whose record this machine dropped | a root | `no parent record` |
| a freeing, by a retirement or by a person | a freed session, at its peer address | `no parent record` |
| no parent at all, such as a root session | a root | a root |
| any of these, while the session runs as a consultation | `consulted now` | `consulted now` |

A session target whose own record runs as a child resolves to that child, so it comes back with its parent link rather than as a session of its own. That target also matches a child record's harness session, in a parent's live children, its archive or its freed list, so a child whose own session record the prune removed still resolves to that child.

When the records answer nothing and `by` is `person`, the daemon starts the session as a root from its transcript on this machine, if the request gives this machine in `host` and sets `text` empty (issue #861).

This adds authority: a compromised inbox can start any session whose transcript is on a machine the person approved. Empty text means the inbox says nothing to the session of its own. On that path the daemon refuses a transcript found on a machine outside the person's approval, and its search covers this machine's transcript roots alone. Load, cap, live-copy and consultation guards apply to this path as to every other. A parent that gets a child back without asking hears a `resumed` event that specifies the plugin and the card. The daemon writes it to the parent's spool, so a parent that runs nowhere reads it once it comes back. A person's answer lets a session that lost its parent link come back without one, since a refusal would leave that answer waiting with no session to take it. A consultation refuses every row, because a resume beside it would be a second copy of one transcript. `resumeLanding` in `src/core/authority.ts` holds the table.

## Policies the daemon applies on its own

Some decisions arise without an act from a parent. `heldByAdoption` decides each of them in one line, so a change for an adopted child happens in one place:

- whether Bellwether answers the child's startup dialogs
- whether a start window applies to a harness it hasn't seen yet
- whether another session in the pane ends the child
- whether a harness that quit in its open pane may come back there as the same child
- whether the parent may make the child's claim on its machine again
- whether a session that says hello with no child id is this child, by its pane and session

## Who holds a pane

A pane on one machine can have holders from these places. Parents on that machine list it in their registries. Parents on other machines leave adoption claims there. Children that parents elsewhere started hold it through their live connections. `claimantOf` in `src/core/pane-claims.ts` counts all of them:

- An adoption claim for a session other than the one the pane runs is stale, and it counts for nothing.
- A claim yields to a child that a parent on this machine started, because Bellwether opened that pane after the claim.
- A claim yields to a started child whose adapter now holds a live connection from the pane ([#244](https://github.com/elecnix/bellwether/issues/244)).
- Any other pair of holders is a conflict. `agent_adopt` refuses, a remote adoption refuses, and a session that says hello from that pane doesn't get a parent. Each refusal lists both holders.

One parent can't hold a session in a pane twice. An adoption of a session this parent already has as a child brings that child back under its id, whether Bellwether spawned, resumed or adopted it. A restart that follows a session to another pane first asks who holds that pane. When another parent holds it, or this parent holds it for another session, the restart refuses and closes nothing.

Before 0.1.46, both paths could leave a parent with two records for one session in one pane, and doctor failed the pair. The daemon joins such a pair when it starts:

- The record whose id the last launch gave the harness stays. With no launch on either, the older record stays.
- It takes the other record's messages, briefs, unread events and unread reports, and the schedules and watches that name the other child.
- The daemon's log gets one line with both child ids.

A pair waits for the next daemon start while either child crosses to another machine. Bellwether also leaves the pair alone when the other record has a pending request, such as a retirement, and when a secret grant to it is live. The log says which. Bellwether never joins the records of two parents, so doctor still fails that pane.

## A process that inherits a child's identity

Each spawn puts the child id in `BELLWETHER_CHILD` and the pane in `HERDR_PANE_ID`. When the child runs a headless `claude -p` probe from its shell, the probe inherits both, and so do a `pi -p` run and a desktop app with its own Bellwether plugin. Each loads an adapter, which then says hello as the child, with a harness session of its own ([#849](https://github.com/elecnix/bellwether/issues/849), [#877](https://github.com/elecnix/bellwether/issues/877)).

Only the daemon can read the process table and knows which connections hold the child now, so it judges each hello that claims a child id. Each adapter's hello gives the pid of its harness's process. The daemon refuses the claim when that process runs under another harness process: one that Claude Code's `sessions/<pid>.json` names, or the harness of another connection.

A desktop app has no harness above it, because init adopts it. The daemon refuses its claim while the child itself holds a connection: the app's process runs outside the shell of the child's pane, and another connection runs inside it with the child's own file on its launch line, `--mcp-config=<home>/mcp/<child id>.json`.

The daemon takes each hello first and gives this verdict just after it, once herdr has named the pane's shell, which it may take 2 seconds to do. Until the verdict, an app that says hello can do what the child can: report, retire, and read the child's unread messages. Its launch line and channels also go on the child's record, where they stay until the child's next hello. The verdict undoes none of this and only takes the claim away. If the app reads a message before then, the sender hears that it arrived, although the child doesn't get it.

After an app that claimed the child's id has left, Bellwether can hold a peer's message to the child, and the child's next hello may not fetch it. `peer_send` then answers `Held for`. Send the message again once the child has reconnected, after all its connections closed or on a new session.

An app keeps its claim in these cases, and [issue #980](https://github.com/elecnix/bellwether/issues/980) tracks what remains:

- The child has no connection. The app can then read its messages too, until the child's next hello.
- herdr doesn't answer in time. The next hello for the child brings a new verdict.
- The child runs under tmux, so it is outside its pane's shell itself.
- The child's parent runs on another machine.
- The child is of a kind without that file, such as pi.

A session that differs from the one on the child's record, or from the one herdr reports in the pane, doesn't prove a nested run. A `/clear` changes the session inside the same process, and herdr and the record can go on naming the old one, so the daemon keeps that claim and writes the difference to its log ([#893](https://github.com/elecnix/bellwether/issues/893)). Version 0.1.44 refused such a claim on herdr's report alone.

Refused, a session keeps less than it asked for:

- Its connection, without the child id and without the pane, as a session with no parent.
- None of the child's acts: `parent_report` and `request_retirement` stay with the child, and so do the child's messages.
- One notice in its own conversation that says why. Each refusal also leaves a line in the daemon log.

Where the facts are thin, the daemon keeps the claim:

- After a restart or a resume, the hello matches, because both launch the session named on the record.
- After a `/resume` inside the pane, the hello comes again from an adapter process the daemon accepted before, so it keeps the claim while herdr still reports the old session.
- An adapter older than 0.1.45 leaves the pid out. The daemon then looks it up in the harness's files by the session, and with no answer it takes the claim.
- When the daemon can't read the process table, it takes the claim and writes the failure to its log.
- A child under tmux, or behind a launcher that detaches, runs outside the pane's shell too, so that place alone refuses nobody.

When you resume a child by hand outside its pane while Bellwether's own process still runs there on another session, the one in the pane keeps the id. Once that one has left, the session you resumed gets the id at its next hello.

After a `/clear` in the pane, you can resume the child's earlier session by hand outside it. The verdict on that session can leave the child's id without a session record. `peer_send` to the child then fails with `did not get the message: this machine holds no session that goes by` and the id. Bellwether doesn't keep that message, so the peer has to send it again. The parent's `agent_send` still reaches the child, and the child can still report. A hello on a new session, or one after all the child's connections have closed, ends this.

A child that runs outside its pane also loses the id when its adapter doesn't send a launch line while a process in the pane runs on the child's own MCP file.

To keep an app from ever acting as the child, start it without the inherited identity:

```sh
env $(env | sed -nE 's/^((BELLWETHER|HERDR)_[A-Za-z0-9_]*|CLAUDE_CODE_SESSION_ID)=.*/-u \1/p') my-app
```

`bellwether doctor` prints one `warn  identity:` line for each connected session whose claim the daemon refused, with the child id and the reason.

`src/core/child-identity.ts` gives the rule, and `model/ChildIdentity.tla` checks it with the routing below.

When several records claim one child id, as the records of nested runs did before the daemon refused them, the record that speaks for the id is a connected one, preferring the session on the child's record. With none connected, it is the record of that session, then the newest. A connected claimant comes first because, after a `/clear`, the child's record still names the session that left. Registry listing order never decides. At its hello, the session on the child's record takes the peer messages that wait unread in a stale claimant's spool, each with a note saying where it waited, and the stale claimant loses the id, so the prune can remove it.

## What doctor prints

`bellwether doctor` prints one line for each live child. The line names who holds the child, on which machine, and by what evidence:

```
ok    authority: builder (child c-s) on this machine is started, held by parent pi-a; evidence: the registry of parent pi-a on this machine, which started it in pane w1:p2.
ok    authority: first-mate (child c-c) on machine child-box is claimed, held by parent pi-a; evidence: the registry of parent pi-a on this machine, which adopted pane w1:p2, and the claim it left on machine child-box.
warn  authority: doubtful (child c-u) on machine child-box is unconfirmed, held by parent pi-a; evidence: the registry of parent pi-a on this machine alone: machine child-box has not confirmed the claim since 2026-11-28T08:00:00.000Z.
```

When two sources disagree, doctor prints a `fail` line that lists both, and the failure counts toward doctor's exit code:

```
fail  authority: contested (child c-x) on machine child-box is contested, held by parent pi-a; evidence: Two sources of authority disagree about contested (child c-x): this parent's registry holds it in pane w1:p2 on machine child-box, and that machine's claims answer otherwise since 2026-11-28T08:00:00.000Z: pane w1:p2 is already a child of pi-other.
fail  authority: Pane w1:p2 on this machine is held by two sources of authority that disagree: the registry of parent pi-a on this machine, as child c-a (hand-started) on session S1, and the adoption claim of parent pi-far on another machine, as child c-far (far-held) on session S1. Bellwether does not pick one.
```

A pane on this machine that a parent on another machine holds gets its own line, so one machine's doctor answers for every pane on it.
