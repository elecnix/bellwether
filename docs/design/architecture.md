# Architecture

Bellwether grew one feature at a time. Each feature added its own record and queue, and its own verb. This page states what Bellwether is for. It describes the design as built on 2026-12-10 and sets the target: nine concepts and the boundaries between them. The page ends with the test a new feature must pass to come in. It then lists the refactors that reach the target and the tests on real machines that prove each step.

Read it before you propose a feature, triage an issue or review a pull request for design fit. [AGENTS.md](../../AGENTS.md) says how each module works. This page says which modules should exist.

## What Bellwether is for

Bellwether lets an agent in herdr start other agents and supervise them, on this machine or on another. Its jobs are these.

- **It runs sessions.** Bellwether starts, resumes, restarts, moves and stops a harness session in a herdr pane, and it cleans up after one that ends.
- **It carries messages.** A brief, a report, an event about a child and a message between peers each reach the session they are for, once.
- **It keeps relations.** The registry records which session supervises which, and which sessions may write to each other.
- **It runs workflows.** A session submits a script that fans work out across other sessions, and the script runs to its end, across restarts. The operator added this job on 2026-12-09, in [#406](https://github.com/elecnix/bellwether/issues/406).

A feature that serves none of the four does not belong in Bellwether, however useful it is.

## The design as built

A session runs an adapter, either the pi extension or the Claude Code channel server, and an adapter doesn't keep state. Adapters talk to the one daemon on their machine. Only that daemon reads herdr, and it alone should write the home, `~/.bellwether`. Over one SSH connection that it opens itself, a parent's daemon connects to a child on another machine. That connection is the relay. The daemon on a child's own machine judges that child there ([#693](https://github.com/elecnix/bellwether/issues/693)). Until the last of [#762](https://github.com/elecnix/bellwether/issues/762) merges, the parent still subscribes to that machine's herdr for a dialog and for the end of the pane.

That core is sound, and the target keeps it. The field families of [the design matrix](../design-matrix.md) follow the same rule. Under that matrix, each group of fields on a child record got one writer and a gate that fails on a second.

A table below lists what the code stores today.

| Part | What it holds | Owner |
| --- | --- | --- |
| Registry | One record per parent session, with its children inside | `registry.ts`, and the family owners `incarnation.ts`, `delivery.ts`, `authority.ts`, `requests.ts`, `retire.ts`, `placement.ts`, `turn.ts` |
| Events | herdr states turned into `idle`, `blocked`, `stuck`, `inactive` and `exited`, with each turn's activity read from the harness's own events and transcript, on the child's own machine for a far child | `watcher.ts`, `relay-judge.ts`, `classifier.ts`, `turn-clock.ts`, `transcript-cursor.ts`, `outbox.ts` |
| Reports | A child's `parent_report`, appended to its parent's spool | `report.ts` |
| Life cycle | Spawn, resume, restart, compaction, stop, retirement, disposition of children | `spawn.ts`, `resume.ts`, `restart.ts`, `compact.ts`, `retire.ts`, `disposition.ts` |
| Relations | Adoption, freeing, giving, peer links, depth | `adopt.ts`, `free.ts`, `give.ts`, `peer-link.ts`, `peers.ts`, `pane-claims.ts`, `depth.ts` |
| Other machines | The relay, relay records, move and teleport | `relay-links.ts`, `relay.ts`, `relay-records.ts`, `carry.ts`, `move.ts`, `teleport.ts`, `parent-crossing.ts` |
| Launch | Harness entries, routes, channels, read sets, startup dialogs | `harnesses/`, `routes.ts`, `channels.ts`, `reads.ts`, `startup-dialogs.ts` |
| Workflows | A workflow's record, its journal, its budget and each step's place | `workflow-types.ts`, `workflows.ts`, `workflow-engine.ts`, `workflow-supervisor.ts`, `workflow-tools.ts` |
| Outside sources | Watches, plugin tools, attached plugins, schedules | `watches.ts`, `plugins.ts`, `plugin-tools.ts`, `schedules.ts` |
| Memory | Knowledge entries, search, consultation | `knowledge.ts`, `agent-search.ts` |
| Secrets | A request, a grant and a sealed value | `secrets.ts` |
| Views | Observers and the topology stream | `observers.ts`, `topology.ts` |

The code under `src/` comes to about 64,000 lines, and the tests to as many again. A session sees about thirty tools.

### Where it carries more than it needs

At four places, the code stores one idea in several forms. Most open defects trace to one of them.

1. **A session has six names.** A child id, a peer address, a pane id, a name, the harness's own session id and the signing handle each identify it somewhere, and each lookup resolves them its own way. A freed session that a person resumes comes back under none of the names its peers hold ([#643](https://github.com/elecnix/bellwether/issues/643)). A spawned child resumed by hand keeps its record on a dead connection ([#562](https://github.com/elecnix/bellwether/issues/562)).
2. **A relation has five stores.** The `children` list, the `freed` list, the peer books, the adoption claims and the relay records each say who relates to whom. A change must update each of them on two machines. Missing one store leaves a pane nobody can adopt ([#483](https://github.com/elecnix/bellwether/issues/483)).
3. **A session has five queues.** The outbox stores events for a parent, and the spool stores reports. The child record stores messages to a child. A watch has an inbox, and the relay has an outbox on the far machine. Each has its own cursor, its own receipt and its own failure ([#485](https://github.com/elecnix/bellwether/issues/485), [#486](https://github.com/elecnix/bellwether/issues/486)).
4. **The tool list grew by one verb per attribute.** Depth, watch thresholds and the knowledge paragraph each have a tool. The tool list has two verbs that move a session to another machine, and two tools that search.

## The target

The target has nine concepts that cover what Bellwether does. Each has one owner, one store and one set of verbs.

### 1. Machine

A machine runs one daemon, with one home and one herdr session. The daemon is the only writer of the home, through the interface in [storage](../storage.md). Its configuration is under `~/.config/bellwether`, beside the routes and the channel lists, and it says which herdr session the daemon watches. It also says which binaries the daemon runs. A daemon started by a service unit behaves the same as one started by a session.

### 2. Session

A session is one harness conversation, identified by its harness kind and its session id. That pair is its identity for as long as its transcript exists. Any other name is an alias. A child id, a peer address, a pane, a label and the signing handle each resolve to a session through one resolver. A hello from an adapter binds by session before anything else.

### 3. Run

A run is one stay of a session in one pane on one machine. Spawn and resume start a run, stop ends one, a restart ends one and starts the next in the same pane, and a move ends one here and starts the next elsewhere. The incarnation, placement, turn and request families describe a run and what the caller asked of it. A run's turn state comes from what the harness records, its status events and its transcript, and the screen is a last resort.

### 4. Link

A link relates two sessions, and it has one of two kinds. A `holds` link is supervision. The holder hears the events of the held session and may act on its runs. It also sets its depth. A `peer` link lets two sessions write to each other and nothing more. Adopt, free, give, return, link and the disposition at retirement are transitions of a link. `authority.ts` decides each of them.

Each end of a link stays on the machine of its session. The holder's side is the record, and the far side is a copy that the holder's daemon can rebuild at any time.

### 5. Message

A message is anything that enters a session. Briefs, a parent's messages, a child's reports, events about a child, a peer's messages, notices, ticks and watch events are messages. Each session has one inbox, and each message goes through one delivery state machine, the one `delivery.ts` already keeps, with one receipt that proves the message entered the conversation. A message for a session on another machine waits in that inbox until the relay delivers it.

### 6. Source

Sources stand outside the sessions and put messages in one session's inbox. A watch plugin and an attached plugin are sources. So is a schedule, whose events come from a clock. Code that talks to an outside system, such as GitHub, Slack or an inbox service, is always a plugin. The core has one built-in source, the schedule, because its tick needs the authority to spawn, and it doesn't admit a second one.

### 7. Launch

A launch is how a run starts on a machine. It covers the harness entry, the route, the channels, the read set and the model. The machine where the run starts resolves each part from its own files.

### 8. Knowledge

Knowledge is what a session leaves for a later reader. Each session has one entry, keyed by the session, and the entry contains a paragraph the session wrote. One search finds a session, live or ended, and a consultation resumes one so that a caller can put questions to it.

### 9. Workflow

A workflow is one execution of a script that Bellwether runs for a session. The workflow is a holder in its own right. Each step it starts is an ordinary session under a `holds` link, and a step's report is a message in the workflow's inbox. So a workflow uses the links, messages and launches that a session uses. It adds three parts of its own.

- **A runner.** The script runs in a process of its own, which the daemon supervises the way it supervises a plugin: a process group, a scrubbed environment and a memory ceiling. The runner is a client of the daemon and writes nothing to the home. A script that loops, crashes or exhausts its memory ends its runner, and the daemon keeps serving its sessions.
- **A journal.** The daemon records in the store each call a script dispatched and each result that settled. A workflow that resumes replays its script. For a call that already settled, the daemon returns the journal's result, so nobody pays twice for finished work.
- **A budget.** The daemon checks a workflow's limits when it dispatches a step: how many steps, how many at once and how long.

A workflow's artifacts are files under the home. A board that steps share is state of the script, and a replay rebuilds it from the journal. A person or a session writes to a workflow as to any other inbox. The script's read of that inbox is in the journal too, so a hint can enter in the middle of a search and a replay finds it at the same place.

First, the design has to serve a search through an unknown state space, in the manner of [Cairn](https://github.com/oritera/Cairn). Its steps read a shared board of facts and intents, decide what to explore, and write back what they found.

### What is not a concept

The relay is transport. It carries links, messages and run operations between two daemons, and it doesn't keep any fact of its own beyond a delivery cursor. A relay link exists while a live run, a waiting message or a peer link needs it, and it closes when none does.

An observer is a view. It reads what the daemon knows and can never act.

A secret is a message whose text the sender seals for one recipient. It keeps its own module, because the sealing is its own problem, and it follows the message's path.

## Boundaries

- **Adapter and daemon.** The adapter sends its identity with each call and doesn't keep state. Any new feature must not add state to an adapter.
- **Daemon and herdr.** The daemon is the only herdr client. It uses an API before a pane, and it types only into a pane it started.
- **Core and plugin.** The core knows sessions, runs, links, messages and launches. It doesn't include any detail of an outside service.
- **Machine and machine.** The parent's daemon dials out, and the child's machine waits. Each fact has one machine that owns it. The other machine may cache it and must be able to lose the cache.
- **Daemon and script.** A script never runs in the daemon's process, and a runner reaches the home only through the daemon.
- **Bellwether and the caller.** Bellwether acts on what a caller names. It does not choose a machine, build a worktree, map a path between machines or decide what work to do.

## What comes in

A change comes in when it passes the five tests below.

1. It serves one of the four jobs.
2. It fits the nine concepts, and it doesn't add a new name for a session, a new store for a relation or a new queue into a session.
3. Its state has one writer, with an ownership gate, and its transitions have a model.
4. A person can test it on two real machines, including the failure that the change guards against.
5. It leaves the tool list no longer than it found it, or it says which tool it replaces.

A change that fails the second test waits for the refactor that makes room for it. The project declines a change that fails the first or the fifth test, or the change becomes a plugin.

These stay outside:

- **Rented machines.** [Burst nodes](../burst.md) is a study. Bellwether supervises sessions on machines that exist, and renting one belongs to a tool of its own.
- **Placement by load.** [Load](../load.md) defines a reading that a parent may request. The parent chooses the machine.
- **Worktrees and paths.** A caller names the directory. Bellwether removes a worktree it can prove safe to remove. It builds one in one case: a workflow step that asks for a worktree of its own, which the workflow then owns and retires under the same proofs.
- **Mirrors.** A machine doesn't keep a copy of another machine's knowledge or registry. The search queries each machine it can contact and reports the ones it could not.

## The refactors, in order

Each step removes a duplication above or completes what the target needs. The order puts safety first, then identity, then the two steps that depend on identity.

1. **The store.** Finish the change so that only the daemon writes. Put the relay verbs behind the daemon. Make the files private. A torn append can no longer join two reports. Then add the SQLite backend from [storage](../storage.md), so a change to one child costs the size of one child.
2. **Machine configuration.** The daemon reads its herdr session and its binaries from the machine's configuration. A first start may take them from the environment of its starter, once. Doctor names both.
3. **Activity from the turn.** The classifier reads when a turn started, which tool call is open and what the turn last produced, from the harness's own events and transcript. The child's machine computes a turn's outcome and sends it with the status. A redraw resets nothing.
4. **One resolver for a session's names.** Every lookup by child id, peer address, pane, name or session id goes through one function, and a hello binds by session. A resumed session answers to every address it had.
5. **One link record.** `children`, `freed`, the peer books and the adoption claims become one table of links with `authority.ts` as the only writer. Depth and the right to move a session become columns of the decision table, on this machine or another.
6. **One inbox.** The outbox, the spool, the messages on a child record, the watch inbox and the relay outbox become one journal per session behind the store interface. A notice from a job or a peer stops appearing as a child's event.
7. **The tool list.** `agent_patch` replaces the three attribute verbs, as [agent metadata](agent-metadata.md) designs it. One verb carries a session to another machine. One search covers live agents and knowledge entries.
8. **The relay's lifetime.** A link opens for live work and closes when no live work needs it. Any failed attempt discards what it inherited, and the record keeps the last success apart from the last attempt.

The project has finished steps 2, 3 and 8. Of step 1, only the SQLite backend remains ([#448](https://github.com/elecnix/bellwether/issues/448)). `agent_patch` completes most of step 7. Its one move verb ([#697](https://github.com/elecnix/bellwether/issues/697)) and one search ([#698](https://github.com/elecnix/bellwether/issues/698)) remain. Steps 4, 5 and 6 stack in that order, and the move verb waits for steps 4 and 5.

## Workflows, in order

Workflows are new work beside the refactors. They started on the registry as it stands and move to the link record and the inbox when those steps merge.

1. **The design and the model.** A design page revises [#406](https://github.com/elecnix/bellwether/issues/406) to the three parts above. A TLA+ spec states what a workflow guarantees. Both merge before any code.
2. **The engine.** A runner, the journal, steps on this machine, a resume after a crash, and the tools that start, list and stop a workflow.
3. **Other machines and isolation.** Steps on another machine, and a step in a worktree of its own.
4. **Structure and accounting.** Results checked against a schema, a follow-up turn on a step, artifacts, the shared board, token use and saved scripts.
5. **Cairn, three ways.** The same search runs as a Bellwether workflow, as a Claude Code workflow and as a pi workflow, and a page compares what each needed.

The project has finished steps 1 and 2. Work on step 3 is under way ([#717](https://github.com/elecnix/bellwether/issues/717)), and steps 4 and 5 follow.

## Proof on real machines

Fake herdr and fake SSH prove the logic, but they cannot prove that a real harness, a real herdr and a real network behave as the fakes say. So each refactor step ends on the lab. It has two machines, hawthorne and one other, and each runs its own herdr. Both machines run real pi and Claude Code sessions at the cheapest model tier. The lab needs a baseline first ([#700](https://github.com/elecnix/bellwether/issues/700)). Machine configuration has merged, so the lab has nothing to wait for.

The lab covers the failures a fleet meets, each as a scenario with a written expected outcome.

- **A dead pane.** A pane closes, or someone kills its harness in the middle of a turn.
- **A lost link.** The SSH connection drops while reports wait, and comes back.
- **A resumed session.** A person resumes a spawned child, an adopted child and a freed peer by hand.
- **A freed peer.** A person frees a child on the other machine, a third session adopts it, and both sides write to it.
- **A daemon that changes.** A daemon restarts or hands over to a newer one while children run on both machines.
- **A crossing.** A large session moves to the other machine and back, with its route and its channels.
- **A quiet child.** A tool call hangs, a watch waits, and a counter ticks on the screen.
- **A retirement.** A branch that never moved, a session outside any worktree, and a machine without `gh`.

A scenario that fails becomes an issue before the step that exposed it merges.

## Keeping this page true

A pull request that adds a store, a queue, a name for a session, a tool or a concept changes this page in the same pull request. The pull request also says which of the five tests it met. A triage comment that accepts or declines an issue cites the section it rests on.
