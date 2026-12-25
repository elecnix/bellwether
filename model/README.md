# Model of the daemon's state and mutations

A TLA+ model of what the daemon holds and what the acts do to it: machines, sessions, panes, workspaces, children, claims, relay links, briefs, messages, reports, restarts, resumes, moves and retirements.

It exists to answer one kind of question before code is written: **which sequences of steps can leave a child watched by two parents, a session with no pane and no trace, a brief recorded as taken but never read, or a release shipping a change its body never links.** Each of those happened once, on a real fleet, before the model existed.

`everystate` checks it. It is a TLA+ model checker in Rust, so no Java is needed:

```sh
npm install -g everystate     # or: brew install mattzcarey/tap/everystate
./run-all.sh
```

`run-all.sh` runs one configuration per invariant and prints one line each: the exit code, then the invariant's name, the number of distinct states and the action names of the shortest trace. Exit `0` means the invariant holds at that bound, exit `12` means a reachable state breaks it. Set `EVERYSTATE` if the binary is somewhere else.

`run-all.sh` runs each configuration through `check.sh`, which stops the checker once it passes a memory ceiling: 4G by default, or the size in `EVERYSTATE_MEMORY`. `everystate` keeps every state it has seen in memory, so a configuration with no bound on its states grows until the machine swaps. Run one configuration through `./check.sh` too, with the arguments `everystate` takes.

## What each file is

| File | What it models |
| --- | --- |
| `Claims.tla` | Who watches which pane: local and far adoption, a session changing under a pane, resume checks, and the relay's claims |
| `Lifecycle.tla` | Panes, workspaces and worktrees: restarts, crashes during a restart, a far restart that loses its answer, reaping under the child lock, resumes, and the workspace turn |
| `PaneFollow.tla` | A parent session's own pane (issue #479): the pane herdr reports after a move, the pane the adapter's environment names, the pass that writes it, the guarded hello, the session that ends, and the observer that reads the record |
| `Ownership.tla` | Whose worktree a retirement removes, and which requests it records while keeping the worktree: the spawn's claim, a worktree the child makes and names, the shared main checkout, the request that used to be refused with nothing written, the claim a spawn refuses on a main worktree, the claim a move or a session reopened by hand leaves behind, and the inference each replaced (issues #341, #328, #902, #939) |
| `Delivery.tla` | A brief: the push, the adapter's receipt, a stray status, a turn, a read, an ack timeout, a resend, a typed copy, the hello replay, a copy held for a session that connects late, and the turn a typed copy needs |
| `ParentEvent.tla` | A child's event to its parent (issue #77): the daemon's outbox, the adapter's own view of what the parent has not seen, a publish the daemon wrote before it read a receipt, the resend at idle, and the hello replay |
| `Release.tla` | A release: the draft GitHub release as the notes source, both coverage checks, merging pull requests between them, the tag, and the workflow's publish only when the draft and the reviewed release body agree |
| `Crossing.tla` | A move or teleport of a live child to another machine: the copy, the stop, the start at the destination, the rollback, a daemon that stops part way, the next daemon's recovery, and the child's watch plugins that cross with it |
| `Schedule.tla` | The daemon's clock over a scheduled job (docs/design/scheduled-spawns.md, issues #628 and #629): the due time, the lock, the pending mark a spawn writes before the child starts, the three writes of a spawn, the adoption of the child a stopped tick started, the id a tick keeps before its message exists, the coalescing of an unread tick, the hold notice with its receipt, the pause a crash loop earns, the record with its next due time, a daemon that stops at any step, and the pass a starting daemon makes. With `Group` set, two jobs of one session that share one agent and one lock |
| `JobStop.tla` | The stop an hour after a scheduled job's until (issue #631), which takes the job's lock and checks the agent's work before `agent_stop`, with a turn that starts after the check, a replace that brings the job back, and a daemon that stops between any two writes |
| `Watch.tla` | One watch of a `watch/1` plugin ([docs/design/watch-plugins.md](../docs/design/watch-plugins.md), issue #536): emitting, one store call for an event with its cursor, acking within a window, the push, the model's read and its receipt, the replay at a hello, a daemon crash that leaves its plugin running, a hand-over, a plugin crash or stall, the health events, a source that ends, and the removal |
| `ParentCrossing.tla` | A parent session crossing to another machine (issues #235, #383): the reach check and its refusal, the list the destination copies, the children's relay records, the old record's release, the take, the telling of each child machine, and a daemon that stops between any two |
| `ChildList.tla` | The child list of a child that crosses machines (issue #817): the start at the destination, the source's release, the destination's take, a failed step that gives the list back, and a daemon that stops at any step |
| `MovedParent.tla` | A parent's far child after the parent moved to another machine (issue #819): the release, a daemon that keeps collecting for the id it no longer serves, the owner statement in its subscribe and in each answer, a serving daemon connected for a child-list update only, a refusal and a take in either order, and a tombstone that answers nothing |
| `FarSelfRestart.tla` | A child on another machine restarts itself through its parent's daemon (issue #880): the relay outbox entry and its lost acknowledgement, the request recorded with its receipt, a second delivery of the same receipt, the wait on the far pane, the parent's daemon stopping mid-wait or mid-act, and the one restart |
| `LaunchArgs.tla` | Launch arguments a restart adds, removes or replays (issue #884): the plan the record keeps, a request from any caller that waits only on the turn, and the launches that follow |
| `RestartHello.tla` | When a restart counts as done: the act, the new session's hello during or after it, a wait that gives up, the arming a connecting session runs, and a daemon that stops mid-act |
| `Compact.tla` | A session asked to compact (`agent_compact`): the wait for the turn, the take, the pane gate and the typing, a person's draft, the boundary in the transcript, a daemon that stops mid-wait or mid-act, and a far request the relay delivers twice |
| `DeferredTeleport.tla` | A parent teleports a child that is working (issue #398): the ask, the wait for the turn, the cancel, the take, the landing, the bound, and the daemon that stops mid-wait |
| `Load.tla` | What a parent knows about a machine's load, memory and power source, and what one decision may rest on: the age of a reading, a signal the machine cannot read, and a line that repeats inside its window |
| `Burst.tla` | A rented node and the two reapers that must end its bill: the stay clocks and the cap, the label against the record, an orphan, a hold for unsaved work, and a guard that is not running |
| `Secrets.tla` | One child's secret ledger across two adapter processes of its session: the request, the sealed grant, the plaintext, and the refusal, with the hello that ends what the earlier process held |
| `Observer.tla` | A person's observer connection to the daemon (issue #332): the credential's generation, the snapshot, the scheduled read of each change, the removal that ends a stream, and the request that acts |
| `ChannelConfig.tla` | The machine's channel list moving from a text file to the JSON config (issue #572): the daemon's migration and `channels add` as two writers of one document, the lock and the rename they share, the read-back before the text file goes, a crash between the two writes, and the 0.1.25 daemon that still reads the old file |
| `MachineConfig.tla` | The herdr session a machine's daemon watches, in `machine.json` (issue #504): `bellwether machine herdr` and a seeding process as two writers of one file, the lock and the rename they share, starters whose environments name different sessions, a person who removes the file, and the daemon that reads it at each call |
| `HerdrLink.tla` | Where one session's children live on one machine (issue #504): spawns, exits, and a default herdr session that moves under them, as a hello from another pane here or a person's command on a far machine does |
| `Retention.tla` | Where an exited child waits (issue #447): the exit, the grace, the far machine's drain, the prune's archive, a resume that reads either the record or the archive, and the lock the two share |
| `Plugin.tla` | The plugin bus ([docs/design/watch-plugins.md](../docs/design/watch-plugins.md)): supervised and attached plugins, registration and authentication, the event path with its cursor, tools and their list changes, calls in flight, messages and their cap, a drain, a crash, the orphan check, a teleport, an owner restart, and a resume request whose worktree comes back from its recorded head SHA |
| `Give.tla` | One give of a child to another session (issue #600): the child's lock, the recipient's registry written before the giver's, the giver's `given` entry, the relay record renamed after it, the copy a lost answer leaves, and a freeing that runs alongside |
| `PeerLink.tla` | Two links of one pair of running sessions (issue #686): the probe of the target's book, the token each link chooses, the far write, the caller's own write last, and two links that start at the pair's two ends at once |
| `PeerAsk.tla` | A request to link with a session the caller does not hold (issue #836): two sessions that can both ask, the request reserved on the asker's book and written into the target's, a lost reply, the target's accept or decline, the answer that crosses a far machine's relay outbox and names its request, a lost request on the asker's side, and the window and grace both sides count |
| `Inactivity.tla` | The inactivity notice of a quiet child (issue #636): the notice's due time at doubling gaps, an idle child left silent, a notice that waits for another event past the batching point, the record's count across a crash, and a parent that never reads a held notice alone |
| `StuckCall.tla` | The stuck notice for one tool call (issue #693): a call the harness's record shows open, its age from its own start, the one notice past the stuck threshold, the call id the record keeps, and a daemon that crashes between the record and the offer |
| `QuietCall.tla` | A quiet stretch with a call open, or two calls in sequence, where the call's stuck notice and the inactivity steps meet (issue #693): the step the stuck event stands for, the record's two writes before the offer, and a restart between any two of them |
| `FarJudge.tla` | A child judged on its own machine for a parent on another one (issue #693): the hand-over by a `judging` entry with a base turn, the far daemon's entry before its record under a receipt made from what it tells, the parent's turn and call checks, the hand-back under an epoch, the adapter's connection closing, a dropped link and a far restart |
| `Disposition.tla` | What a retirement does with the children its session holds: the refusal without a disposition, the freeing, the hand-over that writes the target first and the source second, the wrong order that loses the child, and the child on another machine that exited before this machine could free it |
| `MissedClose.tla` | A pane herdr closed with no event reaching the watcher: the stuck and inactivity backstops, the check of the pane before an alert, and the record that ends when herdr no longer lists it |
| `ChildIdentity.tla` | Which session holds a child id (issues #849, #877 and #893): a headless run in the child's pane that says hello with the inherited id, the pane's own process changing its session in place, a desktop app no harness runs above, the check of the claim, the check of the app just after each hello, the record that peer routing picks, the reply for a session that left, and the move of what a stale claimant's spool kept unread |
| `CardGate.tla` | The cards a retirement leaves in the person's inbox: the open card, the answer nobody read, the refusal that names them, and the caller's word to orphan them |
| `ResumeLink.tla` | Where a resume on request lands (issue #596): the parent link it reads, a retirement between that read and the act, a request from a person or another plugin, an adopter whose record goes, and a consultation that runs a copy of the same session |
| `ResumeCut.tla` | A plugin's resume request whose daemon ends first (issue [#971](https://github.com/elecnix/bellwether/issues/971)): the request the plugin keeps, the mark on its key, the pane a child's record names before its start command, the harness that names its session later, the look the next daemon takes, which never starts anything, the refusal the daemon gives before that look, a root session's start that ends before herdr shows the session, and one that fails on a question and may leave its pane open. The next start looks at that pane. A rival starts the same session once, and a person closes panes, looks and asks again. A child's record stays stale until a daemon notes the end, and that step is stronger than the code: the real quiet pass goes by herdr's pane list, so it can also end a moved pane (issue [#986](https://github.com/elecnix/bellwether/issues/986)) or one from before a herdr restart, and `OneCopy` doesn't cover either. One key, one session, two daemon stops and four panes |
| `FailedSpawn.tla` | A root session started as somebody's child, through `agent_spawn` with `resume`, whose start fails and leaves its pane open (issue [#1024](https://github.com/elecnix/bellwether/issues/1024)): the child record that goes, the pane the session's own record takes, a session that comes back by itself meanwhile, and the next start |
| `TurnNotice.tla` | The idle notice for the end of a child's turn (issues #481 and #772): herdr's events and the snapshot after a subscription, the classifier state a watcher seeds from the record, the offer before the record write, the outbox that takes each turn once, a pane herdr numbers and one it does not, and a daemon that stops at any step |
| `Consulting.tla` | The marker a consultation leaves on a knowledge entry (issue #501): the entry, the consultation's turn, the exit that clears it, a daemon that stops with it set, and the pass a new daemon makes. Three constants turn one step wrong: a turn that moves `knownAsOf`, an exit that leaves the marker, and a daemon that keeps a marker whose child has gone |
| `Store.tla` | How the home is stored through the declared interface ([docs/storage.md](../docs/storage.md)): the backend `store.json` selects, the JSON files and SQLite behind it, a daemon refusing a selection it lacks, a call that changes one row or several, a crash in the middle, and a switch that copies before it writes the selection |
| `RelayRecord.tla` | One relay record on a child's machine (issue #486): the child's last report in the relay outbox, the acknowledgement the daemon settles in two steps, `relay-cleanup`'s count, read and write, and the resume's `relay-register`, written from a process of their own or through the daemon |
| `Subscribe.tla` | What a parent's daemon puts on the relay wire (issue #465): the child list in its registry, the list the link recorded as sent, the list the other machine keeps, the subscribe in flight, the link's three states, and the reconcile a change and a hello each ask for |
| `FarRegister.tla` | A resume that finds a child alive on another machine whose relay record is gone (issue [#1045](https://github.com/elecnix/bellwether/issues/1045)): the end on the parent's record, the list that follows from it, the prune there, the question that writes a missing record, an answer that gets lost, and another session that adopts the pane |
| `FarLetGo.tla` | Who judges a far child after a resume brought it back (issue [#1045](https://github.com/elecnix/bellwether/issues/1045)): the judge the parent knew when it asked, the answer that says whether a judge there has announced itself, a judge that fails before or after that, an older machine that doesn't say, and entries that arrive in any order |
| `DepthRelay.tla` | A depth grant to a child on another machine (issue #610): the parent's saved grant, the send, the far write that keeps the larger ceiling once per request id, the answer that records the grant, the hello that keeps the larger ceiling, a lost message and a parent daemon that stops, then the freeing and the freed session's raise of its own ceiling (issue #796), and a far child's forward of its own child's request, with the parent's grant or saved refusal and the settle on the child's machine (issue #843) |
| `Workflow.tla` | One workflow ([docs/design/workflows.md](../docs/design/workflows.md), issue #715): the runner's calls, the journal's mark, spawn and record, the settle before the reply, the reattach and the next attempt, an inbox read, the budget and the owner's standing at each dispatch, the end and its event, and a runner or a daemon that stops between any two steps |
| `WorkflowDeparture.tla` | An owner's departure and a workflow that starts during it ([docs/design/workflows.md](../docs/design/workflows.md), issue #717): the check that lists the owner's workflows, the hold the daemon takes with it, the sweep, the retirement's write, a refusal, and a `workflow_start` that arrives between any two of them |
| `RunEnd.tla` | Who may end an agent, close a pane or type into one, written before the code ([the design](../docs/design/ending-agents.md)): one child with its launch handshake, restart, stop, move and resume, beside strangers, background jobs, a wrapper that loops, a resume by hand, and sessions herdr still lists after their agent has ended |
| `<Spec>.cfg` | The full configuration for one spec, used while writing it |
| `<Spec>-<Invariant>.cfg` | One invariant and nothing else, so a run reports that invariant's verdict instead of stopping at the first breach |
| `<Spec><Assumption>-<Invariant>.cfg` | The same invariant with some of the spec's conditions turned off, such as `ClaimsSettled`, to show which conditions a breach depends on |
| `run-all.sh` | Runs every one-invariant configuration |

## The invariants

| Invariant | What it says | Verdict |
| --- | --- | --- |
| `RouteToWatcher` | A pane's reports reach the parent whose record names it | Breaks: `FarAdopt`, `SessionChange`, `WatcherExit`, `SessionChange`; **holds** in `ClaimsSettled` |
| `NoPaneTwoParents` | No pane is watched by two parents | Breaks: `FarAdopt`, `SessionChange`, `LocalAdopt`, in both configurations |
| `PaneOneLiveChild` | A pane holds at most one live child | Breaks, same trace |
| `IdStableBySession` | In one hold by adoption, a child's id does not change while its session stays the same | **Holds** in `ClaimsSettled`, 290,739 states; no breach within 4G in `Claims` |
| `IdStableInPane` | In one hold by adoption, a child's id does not change while its pane and session stay the same | **Holds** in `ClaimsSettled`, 290,739 states; no breach within 4G in `Claims` |
| `OneSessionPerId` | In one hold by adoption, one child id names one session | **Holds** in `ClaimsSettled`, 290,739 states; no breach within 4G in `Claims` |
| `SessionOnePane` | A session runs in at most one pane | Breaks: `LocalAdopt`, `SessionChange`, `ResumeCheck`, `SessionChange`, `ResumeStart`; **holds** in `ClaimsSettled` |
| `FarClaimCurrent` | A far claim names the pane that holds the session | Breaks: `FarAdopt`, `SessionChange`, in both configurations |
| `RouteUnambiguous` | One pane's reports go to one parent | Breaks: `FarAdopt`, `SessionChange`, `WatcherExit`, `ResumeCheck`, `ResumeStart`; **holds** in `ClaimsSettled` |
| `NoPaneTwoParentsCurrent` | No pane is watched by two parents whose records match its session and aren't in doubt | Breaks in both configurations |
| `PaneOneLiveChildCurrent` | The same, for live children | Breaks in both configurations |
| `ClaimHasOwner` | Every claim in `relay` names a live child of the parent it names | **Holds** in `ClaimsFree`, 164,459 states; breaks in 45 states with `KeepsClaim` on |
| `RestartLeavesTrace` | A restart that closes a pane and fails leaves a record | Breaks: `OpenNew`, `LetGo`, `CloseOk`, `Crash` |
| `RecordNamesPane` | A record points at a pane that exists | Breaks: `OpenNew`, `LetGo`, `CloseOk`, `RelayLost`; **holds** for a restart on the parent's machine, and for a restart that keeps the pane it has |
| `OneRestart` | A far child's self-restart request never runs two restarts, though its acknowledgement is lost and the entry arrives again | **Holds** in `FarSelfRestart`, 60 states; breaks on `Ask, Deliver, TurnEnds, Take, Run, AgainDelivered, Take, Run` with `Dedupe` off |
| `RestartWaitsTurn` | A far child is not restarted before herdr reports its turn over | **Holds** in `FarSelfRestart`, 60 states; breaks on `Ask, Deliver, Take, Run` with `WaitForTurn` off |
| `NeverLost` | A far child's restart request waits in the outbox or is on the parent's record | **Holds** in `FarSelfRestart`, 60 states |
| `AnsweredRan` | The parent's record says answered only after the restart ran | **Holds** in `FarSelfRestart`, 60 states |
| `DoubtSettles` | A restart in doubt ends once the relay returns | **Holds** when the far daemon serves `relay-restart-again`; breaks when it does not |
| `LiveWorktreeKept` | The daemon never removes a worktree a live child works in | Breaks: `ReapLock`, `ReapBusy`, `ReapRemove`, `ResumeLock`, `ResumeClear`, with or without the lock's age takeover |
| `LiveWorkspaceKept` | The daemon never removes a workspace holding a live session | Breaks: `OwnerCloses`, `RelList`, `SpawnInto`, `RelClose`; **holds** when every opener takes the workspace turn, and when herdr removes an empty workspace |
| `TakenMeansTurn` | A brief counts as taken only if the model began a turn on it | Breaks: `Push`, `AdapterQueue`, `Enter`, `Read`, `Stray`, `Record`; **holds** without a stray status, with or without a resend |
| `SuccessMeansEntered` | A start reports success only if the brief entered the model's conversation | Breaks in 30 states on `Push`, `Stray`, `TypedEnd`, and in 10 on `Push`, `TypedEnd` without the turn a typed copy needs; **holds** without a stray status, 3,130 states, at this change |
| `EntersOnce` | A brief enters a session once | Breaks: `Push`, `AdapterQueue`, `Replay`, `Enter`, `Enter`; **holds** with one copy and one adapter process |
| `EventEnteredOnce` | A child event enters its parent's conversation once | **Holds** at this change, 21 states; breaks on the replay of a settled entry with `SettleIgnored` on, and on a publish that crossed the receipt with `SettleIgnored` on and `ReplayAllowed` off |
| `ShippedHasLink` | A merged pull request the release carries has a link in its body or the `release-note: none` label | **Holds**, 7,071 states |
| `PublishedMatchesDraft` | A published release had equal draft and release pull request bodies | **Holds**, 7,071 states |
| `NoEmptyReleasePublished` | A published release had a nonempty body | **Holds**, 7,071 states |
| `SessionOnePlace` | A session runs on one machine at a time, counting a harness herdr has not reported yet | Breaks when `OtherResume` starts the session on the source after a crossing up to `CLaunch`, and it **holds** in `CrossingAlone`, 72 states |
| `RecordNeverStranded` | A record that no act is working on always has a pane, an exit, a mark or `crossingFailed` | **Holds**, 127 states at 10c1e32, and 147 with the watch step at this change |
| `CopyAccounted` | A crossing either keeps each file it writes on the destination or lists it before writing it | **Holds**, 127 states at 10c1e32, and 147 with the watch step at this change |
| `LeftPlaceRecorded` | A finished crossing records the place it left | **Holds**, 127 states at 10c1e32, and 147 with the watch step at this change |
| `WatchOnePlace` | A child's watch plugin runs on at most one machine | **Holds** at this change, 491 generated and 147 distinct states; breaks `CStart, CImport, CListFiles, CVerify, CWatchEarly` with `StartBeforeStop` on |
| `NoLoss` | An item a restart would not send again is in the inbox, unread or read | **Holds** at this change, 5,606,379 generated and 883,630 distinct states; breaks `Emit, EarlyAck` with `AckBeforeCommit` on |
| `OnlyOwnerRefuses` | A child hears a relay report refused only from the daemon that serves its parent | **Holds** in `MovedParent`, 28 states; breaks on `StaleMove, Report, RefuseOld` with `FirstAnswerWins = TRUE` |
| `TakenByOwner` | Only the daemon that serves the parent takes a relayed report into its registry, handed the entry or not | **Holds** in `MovedParent`, 28 states; breaks on `StaleMove, Report, TakeOld` with `StaleTakes = TRUE` |
| `OnceRead` | The model reads each watch event at most once | **Holds** at this change, 45,934 states, when no adapter process ends between a push and the model's read; breaks `Emit, Commit, AdapterHello, Push, ModelReads, AdapterDrop, AdapterHello, Push, ModelReads` with `TranscriptCheck` off, and `Emit, Commit, AdapterHello, Push, AdapterDrop, AdapterHello, Push, ModelReads, ModelReads` with `RestartWhileQueued` on |
| `CursorBehind` | The committed cursor never runs ahead of the events on disk | **Holds** at this change, 883,630 states; breaks `Emit` with `CursorFromEmit` on |
| `NoLoss` | No channel entry a writer wrote is in neither the text file nor the config | **Holds**, 444 generated and 156 distinct states; breaks `HandOver, Take, Take, DaemonWrite, DaemonDelete, CommandWrite` with `Unlocked` on |
| `OnceEach` | The config lists an entry once, however many times the migration runs | **Holds**, 156 states; breaks `Take, DaemonWrite, Crash, Take, DaemonWrite` with `NoDedupe` on |
| `LegacyKeptWhileOld` | The 0.1.25 text file stays while a 0.1.25 daemon runs | **Holds**, 156 states; breaks `HandOver, Take, CommandCleanup` with `CommandDeletes` on |
| `DeletedOnlyWhenHeld` | A line leaves the text file only once the config holds it | **Holds**, 156 states; breaks `HandOver, Take, CommandCleanup` with `DeleteEarly` on |
| `OneRunner` | At most one process runs a watch, across a daemon crash and a hand-over | **Holds** at this change, 883,630 states; breaks `DaemonCrash, DaemonStart, Start` with `OrphanCheck` off |
| `NeverSilent` | While a daemon runs it, a watch nobody removed runs, waits out a backoff, or its owner has a health event that specifies its state | **Holds** at this change, 883,630 states; breaks `Stall` with `HealthEvents` off |
| `NoStaleDecision` | A decision compares only readings no older than the freshness window | Breaks: `Read`, `Tick`, `Tick`, `Decide`; **holds** in `LoadSettled`, 71,024 states |
| `MeasuredOnly` | No band reaches the record or a line for a signal the machine cannot read | Breaks: `Read`; **holds** in `LoadSettled`, 13 states |
| `PowerLast` | A machine on battery, or with no reading of its power, is never preferred over a machine on mains that the decision compared | Breaks: `Read`, `Read`, `Decide`; **holds** in `LoadSettled`, 7,681 states |
| `OneLinePerWindow` | Two lines about one machine are at least a window apart | Breaks: `Read`, `Announce`, `Announce`; **holds** in `LoadSettled`, 1,569 states |
| `NoLiveGrantWithoutHolder` | The record keeps a grant only under the process whose key opens it, or while no process said hello since | **Holds** at 112cd16, 45 states; breaks on `Hello` twice with `EndingOnHello` off |
| `FileNeverOlderThanGrant` | A plaintext file never outlives the grant it belongs to | **Holds** at 112cd16, 45 states; breaks on `Hello` twice with `SweepOnStart` off |
| `RefusalNotForgotten` | A refused request's refusal stays with the record until the child's session hears it | **Holds** at 112cd16, 45 states; breaks on `DropTheRefusal`, which is the code before 0.1.15 |
| `ToldOnce` | A refusal reaches a session once | **Holds** at 112cd16, 45 states; breaks when the record hands a told refusal over again |
| `FarListSettles` | When the link is up, no change waits, and no subscribe is on the wire, the other machine's list is the parent's | **Holds** at this change, 172 states; breaks with `RecordOnConnecting` on, 246 states, on `Dial`, `Add`, `FarSaves`, `Reconcile`, `Hello`, `Reconcile` |
| `FarGotWhatWasSent` | The other machine keeps only a list that a subscribe named | **Holds** at this change, 172 states; breaks with `RecordOnConnecting` on, 18 states, on `Add`, `Reconcile` |
| `ForeignWorktreeKept` | A retirement removes only a worktree the child's record says is its | **Holds** at 0bbca8e, 64 states; breaks `Stop, Reap` when the intent is inferred from the recorded cwd (#341) |
| `OwnWorktreeRetired` | A worktree the child made and named is removed with it | **Holds** at 0bbca8e, 64 states; breaks `Make, RequestNamed, Stop, Reap` when the intent is inferred from the recorded cwd (#341) |
| `MainKept` | The shared main checkout is never removed | **Holds** at 0bbca8e, 64 states, before and after: the removal already refused a main worktree, and #328 was the reply that told a person to remove one |
| `SomeHome` | A child that started in the record waits in the record or in the archive, never in neither | **Holds** at 8b27f60, 144 generated and 46 distinct states |
| `HeldNotArchived` | The lock a resume takes keeps the prune off a child the resume read from the record | **Holds** at 8b27f60, 144 states; breaks `ResumeStart, Archive` in `RetentionNoLock` |
| `ArchivedIsSettled` | The prune archives only a child nothing waits on | **Holds** at 8b27f60, 144 states; breaks `WaitsOn, Archive` in `RetentionNoRestartCheck` |
| `RetiredHoldsNothing` | A retired session's registry holds none of the children it held | **Holds** at this change, 8 states; breaks `Retire` in `DispositionNoDisposition-RetiredHoldsNothing` |
| `Somewhere` | A child is always in a registry or freed, never dropped between the two writes of a hand-over | **Holds** at this change, 8 states; breaks `AdoptLost` in `DispositionDropsSource-Somewhere` |
| `FreedHoldsNothing` | A freed child is in no registry | **Holds** at this change, 8 states |
| `NoStall` | A freeing of a child that exited never stops on the answer of a machine that holds no record of it | **Holds** at this change, 24 states; breaks `FreeFarRefused` in `DispositionFarNeedsHolder-NoStall` |
| `RecordedAsk` | A child that asked to be retired has its ask on the record | **Holds** at 6873c8e4 with the change of #939 applied, 10,796 states; breaks `RequestRefused` in `Ownership-RequestRefused-RecordedAsk` |
| `KeptRemovesNothing` | A request that keeps its worktree removes nothing there | **Holds** at 6873c8e4 with the change of #939 applied, 10,796 states |
| `NoAlertForMissingPane` | No alert goes out about a pane herdr no longer lists | **Holds** at this change, 11 states; breaks `AlertOld` in `MissedClose-AlertOld-NoAlertForMissingPane` |
| `AlertAfterCheck` | An alert follows a check of the pane | **Holds** at this change, 11 states; breaks `AlertOld` in `MissedClose-AlertOld-AlertAfterCheck` |
| `OneClaimant` | Once the live session said hello, no nested run claims its child id | **Holds** at this change, 1,890 states, and 990 from a stale start; breaks `HelloLive, HelloProbe` in `ChildIdentityNoCheck-OneClaimant` |
| `NoMisroute` | No peer message lands with a nested run after the live session said hello, nor with a session that left while a connected session claims the id. While the child is connected, none lands with an app either, with two exemptions: the app's last check got no answer from herdr, or a hello came and the app is not judged since | **Holds** at this change, 1,890 states, and 990 from a stale start. Without the displaced rule it breaks `HelloLive, Clear, HelloCleared, HelloApp, JudgeAgain, Send` in `ChildIdentityNoDisplaced-NoMisroute`: the child ran `/clear`, so its record names a session that left, and the app's newer record takes the message from the child's own connected session. With the app judged after its own hello only, it breaks `HelloLive, Clear, HelloApp, HelloCleared, Send` in `ChildIdentityNoAgain-NoMisroute`. It also breaks `HelloApp, Send` in `ChildIdentityOld-NoMisroute`, the code before #877, `HelloLive, Send` in `ChildIdentityStaleNoReclaimNoChoose-NoMisroute`, and `HelloLive, LiveLeaves, HelloApp, Send` in `ChildIdentityRecordFirst-NoMisroute`, the routing of 0.1.44. `ChildIdentityNoCheck-NoMisroute` breaks at `HelloLive, HelloProbe, LiveLeaves, Send`: with routing to a connected claimant first, the claim check is what keeps a probe from being that claimant |
| `NoSentForGone` | No `peer_send` answers Sent for a session that is not connected | **Holds** at this change, 1,890 states, and 990 from a stale start; breaks `Send` in `ChildIdentityNoHeld-NoSentForGone` and `ChildIdentityOld-NoSentForGone` |
| `NothingStranded` | While the pane's session is connected, no peer message waits in a nested run's spool, nor in that of a connected app the daemon judged with herdr's answer | **Holds** at this change, 1,890 states, and 990 from a stale start; breaks `HelloLive` in `ChildIdentityStaleNoReclaim-NothingStranded` and `HelloLive, Clear, HelloCleared, HelloApp, Send, JudgeAgain` in `ChildIdentityNoHandBack-NothingStranded` |
| `NoFalseRefusal` | No hello from the pane's own process is refused, whatever session it names (issue #893) | **Holds** at this change, 1,890 states, and 990 from a stale start; breaks `HelloLive, Clear, HelloCleared` in `ChildIdentityByHerdr-NoFalseRefusal`, the rule of 0.1.44 |
| `NoDisplacedClaim` | While the child is connected, an app that the daemon judged with herdr's answer does not hold the child id (issue #849) | **Holds** at this change, 1,890 states; breaks `HelloLive, HelloApp, JudgeAgain` in `ChildIdentityNoDisplaced-NoDisplacedClaim` and `HelloApp, HelloLive` in `ChildIdentityNoAgain-NoDisplacedClaim` |
| `NoOrphanUnlessSaid` | No card is orphaned unless the caller said it leaves its cards | **Holds** at this change, 19 states; breaks `Retire` in `CardGateNoGate-NoOrphanUnlessSaid` |
| `AnswerNotLost` | An answer the person gave is never lost in silence | **Holds** at this change, 19 states; breaks `Retire` in `CardGateNoGate-AnswerNotLost` |
| `NoRetiredHolder` | A resume never brings a session back under a parent that retired | **Holds** at this change, 50 states; breaks `Ask, Retire, Act` in `ResumeLinkStaleLink-NoRetiredHolder`, where the act uses the link the request read before the worktree came back |
| `LooseOnlyForPerson` | A resume puts a session out as a freed session, or as a root when it had a parent, only on a person's request | **Holds** at this change, 50 states, and 8 states for a session that never had a parent; breaks `Ask, Retire, Act` in `ResumeLinkIgnoreBy-LooseOnlyForPerson`, which reads every request as a person's |
| `OneCopy` | One transcript runs in at most one harness: a resume never starts beside a consultation | **Holds** at this change, 50 states; breaks `Ask, Consult, Act` in `ResumeLinkNoConsultCheck-OneCopy` |
| `OneCopy` (`ResumeCut`) | A repeated key, or a rival for the same session, never starts a second harness on a session that already has one in a herdr pane, after a daemon that stopped anywhere in the first start | **Holds** at this change, 1,172 states for a child and 805 for a root session. Breaks when a repeated key starts again without a look (`ResumeCutNoLook-OneCopy`), when another key's mark stops nothing (`ResumeCutRivalBlind-OneCopy`), when a refusal given before the look replaces the mark (`ResumeCutRootLosesMark-OneCopy`), and when a request counts from its arrival instead of the time the person made it (`ResumeCutRootArrival-OneCopy`). It also breaks when a root session's start doesn't look at the pane on its record (`ResumeCutRootUnnamed-OneCopy`, [#1024](https://github.com/elecnix/bellwether/issues/1024)), and when a failed start doesn't name the pane its undo left open (`ResumeCutRootLeftPane-OneCopy`). The row has four limits. A start as a new child, through `agent_spawn` with `resume`, takes another lock, so a root session's start can run beside it until the child's record has the session, which it gets with its tab and before its harness starts (`FailedSpawn`). When such a start fails and its pane stays open, the session's own record names that pane (`FailedSpawn`). For a session without one, a later start sees the harness only once a process file names the session or its adapter has connected. In the code, a root session's record gets the new pane only after the startup dialogs and the wait for a session name, and a rival here writes it in one step, so a daemon that stops in between isn't covered for a start without a key. A pane that moved, a herdr that doesn't answer and another program in the pane are for the tests |
| `AskAgain` (`ResumeCut`) | A person who looked and found no copy isn't refused over one that no longer runs | Breaks for a child in `ResumeCutStale-AskAgain`, a known limit: its record still names the pane until a daemon notes the end ([#987](https://github.com/elecnix/bellwether/issues/987)). A root session's record can refuse too, while a program that isn't the session runs in its last pane. The model has no such program, so there is no configuration for it |
| `Settles` (`ResumeCut`) | The person hears what a request came to, without asking again | **Holds** at this change, 1,172 states for a child and 805 for a root session; breaks in `ResumeCutForgets-Settles`, exit 13, where the plugin doesn't keep the request, as before this change |
| `OneCopy`, `KeepsHello` (`FailedSpawn`) | After a failed `agent_spawn` with `resume` left its pane open, no later start opens a second copy beside it, and a session that came back by itself keeps the pane its hello wrote | **Hold** at this change, 249 states each. `OneCopy` breaks when the failure doesn't write the open pane onto the session's record (`FailedSpawnUnnamed-OneCopy`), and when the child's record gets the session only once the start is over (`FailedSpawnLate-OneCopy`), and `KeepsHello` when it writes over a record that changed since the look (`FailedSpawnOverwrites-KeepsHello`). A failed restart of a child writes its open pane onto the child's own record under the child's lock, which the next resume by name or restart holds while it reads that record, so no other step comes between. The model has no daemon that stops, and no child whose end nobody recorded. The tests cover that child |
| `NeverThePlugin` | A resumed session's holder is a parent, an adopter, its own peer address or a root, never the plugin that asked | **Holds** at this change, 50 states, by the shape of the landing table |
| `NoPhantomWait` | Between the daemon's steps, no relay record counts a report that the parent's daemon already took | **Holds** at this change, 11 distinct states; breaks `CleanupCount, AckRead, CleanupRead, AckWrite, CleanupWrite` in `RelayRecordOutsideWriter-NoPhantomWait`, the cleanup the issue walks through |
| `RunningRecorded` | A child that runs again has a relay record that does not read retired | **Holds** at this change, 11 distinct states; breaks `CleanupCount, CleanupRead, CleanupWrite, AckRead, Register, AckWrite` in `RelayRecordOutsideWriter-RunningRecorded`, where the daemon's settle removes the record the resume wrote |
| `BackHasRecord`, `RecordStays` (`FarRegister`) | Once a resume says that a far child is back, its machine has the child's relay record, and no list sent earlier can still remove it | **Hold** at this change, 170 distinct states each. `BackHasRecord` breaks when the resume asks nothing (`FarRegisterNoRegister-BackHasRecord`), as before this change, and both break when it asks before it clears the end on the parent's record (`FarRegisterAskFirst-BackHasRecord`, `FarRegisterAskFirst-RecordStays`) |
| `UnconfirmedEnded` (`FarRegister`) | A child whose machine confirmed nothing still counts as ended once the resume is over | **Holds** at this change, 170 states; breaks `Outage, Start, Send` in `FarRegisterKeepCleared-UnconfirmedEnded`, where the resume leaves the end cleared |
| `OneHolder` (`FarRegister`) | A registration never puts a second parent on a pane that another session adopted meanwhile | **Holds** at this change, 170 states; breaks `Adopt, Start, Send, Ask` in `FarRegisterBlind-OneHolder`, where that machine writes the record without a look at the pane's holder |
| `EndedNoDoubt` (`FarRegister`) | A child that ended carries no mark that nobody confirmed it, because every resume is refused while that mark stays and nobody asks about an ended child | **Holds** at this change, 170 states; breaks when the watcher writes the mark without a look at the end (`FarRegisterDoubtEnded-EndedNoDoubt`), and when the resume puts the end back and leaves the mark (`FarRegisterKeepDoubt-EndedNoDoubt`) |
| `SomeoneJudges` (`FarLetGo`) | After a resume brought a far child back, the parent leaves the child only to a judge that is there | **Holds** at this change, 230 states; breaks when the machine there says yes before its judge has announced itself (`FarLetGoSaysFollowing-SomeoneJudges`), and when the parent keeps its judge although an older machine doesn't say (`FarLetGoTrustSilence-SomeoneJudges`) |
| `JudgeHeard` (`FarLetGo`) | The parent hears a judge that announced itself under the record that the question wrote or confirmed | **Holds** at this change, 230 states; breaks when the parent lets go of the epoch its record names once the answer arrives (`FarLetGoLateEpoch-JudgeHeard`). Two cases are left out: an older machine, and a hand-back still under way from a judge the parent never heard of. The parent judges alone in both |
| `NoActingObserver` | No request that acts ever dispatches on a connection that observes | **Holds** at e30b9c7, 1,175 generated and 426 distinct states, one connection, one name, three changes and three record generations; breaks `Add, Attach, Act` when the role is read after the act |
| `SeenOnce` | A change reaches an observer once: in its snapshot or as a push, never both | **Holds** at e30b9c7, 1,175 states; breaks `Add, Change, Attach, Flush` when an attach reads its snapshot ahead of the pending change |
| `SeenAll` | Every change made while an observer's record stands reaches it | **Holds** at e30b9c7, 1,175 states |
| `RevokeEndsStream` | Removing an observer's record ends its stream | **Holds** at e30b9c7, 1,175 states; breaks `Add, Attach, Remove, Change, Flush` when a push trusts the record it read at attach |
| `OneWriter` | One home has at most one daemon serving it | **Holds**, 246 generated and 110 distinct states; breaks `Start, Start` when a daemon starts beside another |
| `PairAtomic` | The rows of one call agree after a crash | **Holds**, 246 states; breaks `Start, MultiCrash` when a call writes its rows one after another |
| `NoLostCommit` | The backend being served contains every committed call | **Holds**, 246 states; breaks `Start, Write, Stop, SwitchToSqlite, Start` when a switch writes the selection without copying first |
| `SelectionKnown` | A daemon serves only a backend it knows | **Holds**, 246 states; breaks `SelectUnknown, StartUnknown` when a daemon serves a selection it lacks |
| `SettledNamesHerdr` | Once no pass is owed, the record names the pane herdr reports for a session that runs | **Holds** at 497bfd8, 290 generated and 75 distinct states; breaks on `Move` when herdr moves a session without reporting it, and on `Move, PassRead, PassFail` when a pass asks a herdr that does not answer |
| `HelloDoesNotUndo` | A hello still naming the pane the record left does not write it back | **Holds** at 497bfd8, 75 states; breaks `Move, PassRead, PassWrite, Hello` with `HelloGuard` off |
| `EndedSettled` | A session herdr reports in no pane, with no connection open, is recorded as ended | **Holds** at 497bfd8, 75 states; breaks `Leave, Disconnect, PassRead, PassWrite` with `RecordsEnd` off |
| `ConnectedNeverEnded` | An open connection keeps a session from reading as ended | **Holds** at 497bfd8, 75 states |
| `NoLoss` | A plugin's position never passes the last event on disk, plus the events in flight | **Holds**, 8,456 states; breaks in `PluginSplitCommit-NoLoss`, 117 states |
| `CursorBehind` | The committed cursor never runs ahead of the events on disk | **Holds**, 8,456 states; breaks in `PluginSplitCursor-CursorBehind`, 37 states |
| `OnceRead` | A session reads an event id at most once | **Holds**, 37,536 states; breaks in `PluginNoDedupe-OnceRead`, 681 states |
| `NoReadLost` | A stored event is in an inbox, read, or superseded | **Holds**, 37,536 states; breaks in `PluginDropEvent-NoReadLost`, 116 states |
| `OneRunner` | At most one process runs a supervised watch | **Holds**, 1,260 states; breaks in `PluginNoSingleRunner-OneRunner`, 37 states |
| `NeverSilent` | A registered watch runs, or its owner has an unread health event, or it ended | **Holds**, 1,260 states; breaks in `PluginNoHealth-NeverSilent`, 40 states |
| `NoGhostTool` | A listed tool belongs to a registered plugin the session may see | **Holds**, 1,260 states; breaks in `PluginNoListPush-NoGhostTool`, 69 states |
| `VisibilityHonored` | An accepted call went to a plugin the caller could see | **Holds**, 6,780 states; breaks in `PluginNoVisibility-VisibilityHonored`, 562 states |
| `AuthSound` | Only an authenticated connection pushes an event or returns a tool result | **Holds**, 8,456 states; breaks in `PluginNoToken-AuthSound`, 67 states |
| `NoEventsAfterDisconnect` | A disconnected attached plugin's events stop | **Holds**, 8,456 states; breaks in `PluginOfflineEvents-NoEventsAfterDisconnect`, 18 states |
| `ToolNameUnique` | An exposed name identifies exactly one plugin | **Holds**, 1,260 states; breaks in `PluginCollide-ToolNameUnique`, 8 states |
| `NoSilentCallLoss` | A pending call's plugin is alive | **Holds**, 6,780 states; breaks in `PluginNoRefusal-NoSilentCallLoss`, 131 states |
| `CallAtMostOnce` | A plugin returns at most one result for a call | **Holds**, 6,780 states; breaks in `PluginAnswerTwice-CallAtMostOnce`, 374 states |
| `MessageAddressed` | A delivered message went to a session the plugin could address | **Holds**, 267,812 states; breaks in `PluginNoVisibility-MessageAddressed`, 135 states |
| `MessageRateBounded` | A plugin sends no more than the cap in one window | **Holds**, 267,812 states; breaks in `PluginNoRateLimit-MessageRateBounded`, 100 states |
| `MessageOnceDelivered` | A session reads a message id once | **Holds**, 267,812 states; breaks in `PluginNoMessageDedupe-MessageOnceDelivered`, 101 states |
| `OneResumePerRequest` | One request key resumes at most one session | **Holds**, 6,300 states; breaks in `PluginDoubleResume-OneResumePerRequest`, 1,649 states |
| `OneLiveCopy` | A resume never makes a second live copy of a session | **Holds**, 6,300 states; breaks in `PluginSecondCopy-OneLiveCopy`, 447 states |
| `RefusedRequestAnswered` | The daemon always returns a reason for a refused request | **Holds**, 4,284 states; breaks in `PluginSilentRefusal-RefusedRequestAnswered`, 200 states |
| `RecoverableResumes` | A resume never refuses a target with a head SHA the daemon can fetch | **Holds**, 6,300 states; breaks in `PluginNoRecovery-ResumeRecovers`, 75 states |

The `Plugin` liveness properties hold in their configurations: `EventsSettle` at 37,536 states, `CallsSettle` at 6,780, `WatchesRecover` at 1,260, `MessagesSettle` at 267,812 and `ResumesSettle` at 6,300. `CallsSettle` breaks in `PluginNoRefusal-CallsSettle`, exit 13: a call whose plugin stops stays pending. Each run is the one-session bound its configuration declares, through `check.sh` under `EVERYSTATE_MEMORY`.

`LiveCheck` stands for every source a start reads, herdr's panes as well as the connections and process files that `src/core/running-session.ts` adds ([#1023](https://github.com/elecnix/bellwether/issues/1023)). That check only reads, and a refusal leaves what any later refusal of a start left before, so it adds no transition and the specs stay as they are. The model takes a session's liveness as known, so it says nothing about a session the sources miss.

Four `Plugin` invariants hold between sessions, so each has a two-session pair at a smaller bound, run under a 10G ceiling on a 12-core Linux machine. `VisibilityHonored` holds in `Plugin-TwoSession-VisibilityHonored` at 483,344 states and breaks in `Plugin-TwoSessionNoVisibility-VisibilityHonored` at 2,226; `MessageAddressed` holds at 175,312 and breaks at 21; `OneLiveCopy` holds at 1,062,864 and breaks at 2,642; `OneResumePerRequest` holds at 87,120 and breaks at 1,922.

Three configurations run past the 4G ceiling without a breach, as their rows say. The ones below show what a breach depends on:

- `ClaimsFree-ClaimHasOwner.cfg` holds on the spec as written, and `ClaimsFreeKeepsClaim-ClaimHasOwner.cfg` breaks in 45 states on the code before the freeing answered with the ids it dropped (issue [#397](https://github.com/elecnix/bellwether/issues/397)).

- `ClaimsSettled-RouteToWatcher.cfg`, `ClaimsSettled-RouteUnambiguous.cfg`, `ClaimsSettled-SessionOnePane.cfg`, `ClaimsSettled-IdStableBySession.cfg`, `ClaimsSettled-IdStableInPane.cfg` and `ClaimsSettled-OneSessionPerId.cfg` need none of the three outside conditions.
- `LifecycleHerdrRemovesEmpty-LiveWorkspaceKept.cfg` needs herdr to remove an empty workspace, and `LifecycleOneDaemon-LiveWorkspaceKept.cfg` needs every tab opener to take the workspace turn.
- `LifecycleLocal-RecordNamesPane.cfg` holds for a restart on the parent's machine, and `Lifecycle-DoubtSettles.cfg` needs the far daemon to serve the question, which is what `LifecycleNoAsk-DoubtSettles.cfg` turns off.
- `LifecycleReuse-RecordNamesPane.cfg` holds at 29aaad8, 5,280 states, for a restart that keeps the pane the child has ([#420](https://github.com/elecnix/bellwether/issues/420)). `LifecycleReuseMarksNew-RecordNamesPane.cfg` breaks in 3 states on `InPlace` when that act's record names a new tab it never started.
- `DeliveryNoStrayNoResend-TakenMeansTurn.cfg` and `DeliveryNoStray-TakenMeansTurn.cfg` need a session that never reports a stray `working`, with one copy or two. `DeliveryNoStray-SuccessMeansEntered.cfg` needs the same condition, and it holds at this change, so a start that succeeds without the brief entering the conversation needs a status the brief did not cause.
- `DeliveryTypedUnchecked-SuccessMeansEntered.cfg` turns off the turn a typed copy needs, which is the code before this change, and `SuccessMeansEntered` breaks there on `Push`, `TypedEnd`.
- `DeliveryNoResendOneAdapter-EntersOnce.cfg` needs one copy and one adapter process.
- `Watch-NoLoss.cfg`, `Watch-CursorBehind.cfg`, `Watch-OneRunner.cfg` and `Watch-NeverSilent.cfg` hold on the spec as written, at three source items, a window of two and a failing count of two. `Watch-OnceRead.cfg` passes only with `RestartWhileQueued` off, as the watch verdicts below explain. `Crossing-WatchOnePlace.cfg` holds on the spec as written.
- `Release-ShippedHasLink.cfg`, `Release-PublishedMatchesDraft.cfg` and `Release-NoEmptyReleasePublished.cfg` hold on the spec as written, and so do `Crossing-RecordNeverStranded.cfg`, `Crossing-CopyAccounted.cfg` and `Crossing-LeftPlaceRecorded.cfg`. Their calibrations are `ReleaseSkipCoverage-ShippedHasLink.cfg`, `ReleaseAllowMismatch-PublishedMatchesDraft.cfg` and `ReleaseAllowEmpty-NoEmptyReleasePublished.cfg`. `CrossingAlone-SessionOnePlace.cfg` turns off the two other starters, and what it holds says the crossing itself no longer runs one session twice.
- `LoadSettled-NoStaleDecision.cfg`, `LoadSettled-MeasuredOnly.cfg`, `LoadSettled-PowerLast.cfg` and `LoadSettled-OneLinePerWindow.cfg` hold on the spec as written, each at the bound its configuration names: a clock of two ticks, two machines, and one signal.
- `Secrets-NoLiveGrantWithoutHolder.cfg`, `Secrets-FileNeverOlderThanGrant.cfg`, `Secrets-RefusalNotForgotten.cfg` and `Secrets-ToldOnce.cfg` hold on the spec as written, each at two adapter processes: the record ends what an earlier process held, the new process sweeps the file, and a refusal waits for a connection.
- `Observer-NoActingObserver.cfg`, `Observer-SeenOnce.cfg`, `Observer-SeenAll.cfg` and `Observer-RevokeEndsStream.cfg` hold on the spec as written, at one connection, one observer name, three changes and three record generations. Each one's calibration turns off the condition the code keeps: `Observer-NoActingObserverUngated.cfg` reads the role after the act, `Observer-SeenOnceUnflushed.cfg` attaches ahead of the pending read, and `Observer-RevokeEndsStreamUnchecked.cfg` trusts the record it read at attach.
- `ChannelConfig-NoLoss.cfg`, `ChannelConfig-OnceEach.cfg`, `ChannelConfig-LegacyKeptWhileOld.cfg` and `ChannelConfig-DeletedOnlyWhenHeld.cfg` hold on the spec as written, at 444 generated and 156 distinct states. Each calibration turns one guard off: `ChannelConfigUnlocked` writes the document without the lock, `ChannelConfigNoDedupe` adds a line the document already holds, `ChannelConfigDeleteEarly` deletes before it reads back, and `ChannelConfigCommandDeletes` deletes while a 0.1.25 daemon still reads the file.
- `PaneFollow-SettledNamesHerdr.cfg`, `PaneFollow-HelloDoesNotUndo.cfg`, `PaneFollow-EndedSettled.cfg` and `PaneFollow-ConnectedNeverEnded.cfg` hold on the spec as written, at 290 generated and 75 distinct states. Each calibration turns one guard off: `PaneFollowSilentMove` has herdr move a session without reporting it, `PaneFollowHelloNoGuard` writes a stale hello back, `PaneFollowRecordsNoEnd` keeps a record at a pane that closed, and `PaneFollowPassFails` asks a herdr that does not answer.
- `Plugin-<Invariant>.cfg` holds on the spec as written at the one-session bound its file declares, and each breaking configuration turns one design condition off: a split commit, a missing dedupe, a stale list, a dropped refusal or a second resume. The four invariants that hold between sessions also have a `Plugin-TwoSession-*` pair at a smaller bound, and `RecoverableResumes` has its own pair. The liveness ones run `SPECIFICATION FairSpec`, and `PluginNoRefusal-CallsSettle.cfg` breaks `CallsSettle` at exit 13.
- `Disposition.cfg` holds on the spec as written, at 8 states. `DispositionNoDisposition-RetiredHoldsNothing.cfg` is the code before the disposition, which retires a session with its child record still pointing at it, and `DispositionDropsSource-Somewhere.cfg` is an adoption that drops the source before writing the target.
- `RelayRecord.cfg`, `RelayRecord-NoPhantomWait.cfg` and `RelayRecord-RunningRecorded.cfg` hold on the spec as written, at 11 distinct states. `OutsideWriter` is the code before #486, where `relay-register` and `relay-cleanup` write the record from processes of their own, and each of its configurations breaks.
- `ChildIdentity.cfg` and each `ChildIdentity-*` and `ChildIdentityStale-*` configuration hold on the spec as written, at four sessions and two sends: the live session, the probe, the session the pane's process runs after a `/clear`, and a desktop app. `Stale` starts from what an older daemon left on disk. Each calibration turns one guard off: `NoCheck` takes every claim, `NoChoose` routes to the first record listed, `NoHeld` answers Sent for any target, `NoReclaim` leaves a stale claimant's spool, `NoDisplaced` never refuses an app, `NoAgain` judges it after its own hello only, `NoHandBack` leaves a refused app's messages in its spool, and `Old` turns off the first six, which is the code before #877. `ByHerdr` holds a claim only for the session herdr reports, and `RecordFirst` routes to the child record's session before a connected claimant, which are the check and the routing of 0.1.44. The model takes the process table as read: a daemon that cannot read it holds every claim, which the model leaves out. It also leaves out a child whose parent runs on another machine and one whose launch line names no file, for which the displaced rule never fires. The adapter process the daemon remembers, whose next hello skips the process table, is not in the model either: `test/integration/claim-bound.test.ts` covers it.
- `MissedClose.cfg`, `CardGate.cfg`, `Ownership-RecordedAsk.cfg`, `Ownership-KeptRemovesNothing.cfg` and `Disposition-NoStall.cfg` hold on their specs as written. Each calibration turns off the change the code keeps: `AlertOld` sends the alert without checking the pane, `NoGate` retires without asking the inbox, `RefuseUndeclared` refuses the request with nothing written, and `FarNeedsHolder` asks a machine that holds no record of the child.
- `Ownership-ForeignWorktreeKept.cfg`, `Ownership-OwnWorktreeRetired.cfg` and `Ownership-MainKept.cfg` hold on the spec as written. `OwnershipParentMisdeclares-MainKept.cfg` and `OwnershipParentMisdeclares-MainNeverClaimed.cfg` hold too, because the spawn refuses the claim on a main worktree whatever the parent says, and `OwnershipSpawnClaimsMain-MainKept.cfg` and `OwnershipSpawnClaimsMain-MainNeverClaimed.cfg` break on the code before that refusal. `OwnershipParentMisdeclares-OwnWorktreeRetired.cfg` and `OwnershipChildNamesOther-OwnWorktreeRetired.cfg` hold too: a parent that claims its own directory, or a child that names one, does not change which worktree the one it made is. `Ownership-MainNeverClaimed.cfg`, `Ownership-SourceStaysClaimed.cfg` and `Ownership-LeftPlacesTaken.cfg` hold. `OwnershipMoveKeepsClaim-*`, `OwnershipReopenKeepsClaim-*`, `OwnershipStopJudgesCwdOnly-LeftPlacesTaken.cfg` and `OwnershipFarNamesCwd-MainKept.cfg` break on the code before #939, and `OwnershipDepartureReadsRecord-SourceStaysClaimed.cfg` breaks on a departure that reads the claim after the move dropped it.

Two of them calibrate the model. `LifecycleHerdrRemovesEmpty-LiveWorkspaceKept` and `DeliveryNoStrayNoResend-TakenMeansTurn` held at 2645cf4, and they still hold. A calibration configuration that starts to break means the model drifted, not the code.

## Verdicts from the model

### Release notes in the GitHub release, at this change

A release used to read its notes from `release-notes/<version>/` in the checkout. The notes now live in the draft GitHub release, and the reviewed release pull request body is what publishes. The draft can change after review, and a pull request can merge after the release pull request opens, so the model checks coverage before the gates, before the tag, and again when the workflow publishes.

The spec has two pull requests, two releases and the draft and pull request bodies. `DraftEdit` changes only the draft after the pull request copied it. `LinkBoth` is the person fixing a late pull request in both bodies. Each calibration turns one guard off.

| Invariant | Calibration | This change | Verdict |
| --- | --- | --- | --- |
| `ShippedHasLink` | Breaks in 852 states with `SkipCoverage` on | **Holds**, 7,071 distinct states | **The body link is checked before the tag and again at publish.** A pull request that merges during the gates stops the tag. A body edited after the tag is checked again before the workflow publishes it. |
| `PublishedMatchesDraft` | Breaks in 531 states with `AllowMismatch` on | **Holds**, 7,071 states | **The workflow compares both bodies.** A draft edit after review leaves the release unpublished, and the refusal names the draft and the pull request. |
| `NoEmptyReleasePublished` | Breaks in 316 states with `AllowEmpty` on | **Holds**, 7,071 states | **A missing or empty draft stops the release before the gates.** The script has no fallback to commit subjects or pull request titles. |

`Release.cfg` runs the three invariants together. Each `Release-<Invariant>.cfg` runs one, and the calibrations are `ReleaseSkipCoverage-ShippedHasLink.cfg`, `ReleaseAllowMismatch-PublishedMatchesDraft.cfg` and `ReleaseAllowEmpty-NoEmptyReleasePublished.cfg`. The model leaves out the FEATURES table, as the earlier one did, so its coverage means a body link or the label. `scripts/release.ts` and `scripts/release-publish.ts` also accept a FEATURES entry under the version.

### The parent's teleport of a working child, at this change

A parent that teleports a child that works cannot carry it at once without cutting its turn short, so the request waits for herdr to report the turn over (issue #398). The parent can withdraw the request while it waits, and the bound ends it when the turn never comes. `DeferredTeleport.tla` came before the code, because the fields the request writes are a mutation, and because the take and the landing are the two steps where two machines can believe they hold the child.

The spec has one parent, one child and two machines. The record names the machine that serves the child, and a machine that runs the child holds it too. Four constants turn one wrong order on each:

- `GuardAfter`: the cancel guard read the ask once, when the daemon armed its wait, and never again.
- `BothArmed`: both services arm the same request, so one ask acts twice.
- `CancelAfterTake`: a cancel reaches a request the crossing already took.
- `FireOnDeadline`: the wait fires on its bound instead of on the turn, which is the poll this design refuses.
- `TellBoth`: the crossing tells both machines how it ended.

| Invariant | Calibration | This design | Verdict |
| --- | --- | --- | --- |
| `NoTwoOwners` | Breaks in 13 states, on `Ask, TurnEnds, Take, SecondAct`, with `BothArmed = TRUE` | **Holds**, 15 distinct states | **One request, one waiter.** Each service arms only the requests it owns: the child's own service takes `by: self`, and the parent's takes `by: parent`. A second waiter would carry the child while the first carries it. |
| `NeverStranded` | Breaks in 10 states, on `Ask, TurnEnds, Take, CancelTaken`, with `CancelAfterTake = TRUE` | **Holds**, 15 states | **The take is what a cancel cannot reach.** Once the turn ends, the daemon claims the request under the child lock, and a cancel after that is refused by name, so the crossing always ends by landing the child or by starting it again on the source. |
| `CancelledNeverMoves` | Breaks in 22 states, on `Ask, CancelUnseen, TakeUnguarded, Cross, Land`, with `GuardAfter = TRUE` | **Holds**, 15 states | **The guard reads the record when the wait ends.** A cancel clears the request and aborts the wait, and the daemon that holds the wait reads the record again before it claims anything. |
| `TurnBeforeMove` | Breaks in 6 states, on `Ask, TakeOnDeadline`, with `FireOnDeadline = TRUE` | **Holds**, 15 states | **The trigger is herdr's event.** The wait subscribes to the pane's status and acts only on `idle` or `done`. A parent's request also takes one snapshot right after it subscribes, because a child that already ended its turn has nothing to wait for, and the deadline reads the status once more rather than polling. |
| `ToldOnce` | Breaks in 6 states, on `Ask, Expire`, with `TellBoth = TRUE` | **Holds**, 15 states | **One machine tells the parent.** The watcher of the parent's machine offers `teleportTell` once and clears it, so a restarted daemon does not repeat it. |

Each of `DeferredTeleport-<Invariant>.cfg` runs one invariant against the design, and each `<Name>-<Invariant>.cfg` turns one wrong order on. `DeferredTeleport.cfg` runs all five together.

### Watch plugins, at this change

A watch runs a plugin the daemon supervises, and the daemon writes each event the plugin emits to the owner's inbox ([docs/design/watch-plugins.md](../docs/design/watch-plugins.md), issue [#536](https://github.com/elecnix/bellwether/issues/536)). `Watch.tla` came with the plugin core, because the cursor, the inbox, the watch state and the health event are a mutation that the supervisor, the store, the adapter and a hand-over each write at a different moment.

The spec has one watch and three source items. Its window is two. The watch reads failing at its second crash. Each constant turns one wrong order on:

- `AckBeforeCommit`: the ack for an event goes before its store call, which is how a plugin that keeps its own cursor resumes past an event the daemon never wrote.
- `CursorFromEmit`: the cursor moves when the plugin emits, not in the store call that writes the event.
- `TranscriptCheck` off: a replay at a hello pushes again without looking for the event in the transcript.
- `OrphanCheck` off: a daemon that starts after a crash starts a plugin beside the one the crashed daemon left.
- `HealthEvents` off: a watch enters failing, stalled or done without telling its owner.
- `RestartWhileQueued`: an adapter process ends after a push, while the harness still keeps that copy for a model that has not read it.

| Invariant | Calibration | This change | Verdict |
| --- | --- | --- | --- |
| `NoLoss` | Breaks in 11 states, on `Emit, EarlyAck`, with `AckBeforeCommit = TRUE` | **Holds**, 883,630 distinct states | **The ack follows the store call.** The store commits each cursor with its event, and a restart resumes there. Every item it skips is on disk. |
| `CursorBehind` | Breaks in 2 states, on `Emit`, with `CursorFromEmit = TRUE` | **Holds**, 883,630 states | **One call writes the event and its cursor.** A crash before the call leaves the old cursor, and the plugin sends the event again, which the inbox drops by its id. |
| `OneRunner` | Breaks in 66 states, on `DaemonCrash, DaemonStart, Start`, with `OrphanCheck = FALSE` | **Holds**, 883,630 states | **A starting daemon ends the leftover first.** The pid file and its start time identify a process a crashed daemon left behind. A hand-over stops its plugin before the old daemon exits. |
| `NeverSilent` | Breaks in 4 states, on `Stall`, with `HealthEvents = FALSE` | **Holds**, 883,630 states | **Each stop the supervisor cannot cure at once raises a health event.** A crash inside the backoff counts as the supervisor acting. Failing, stalled and done each leave an event that specifies the new state. |
| `OnceRead` | Breaks in 1,717 states with `TranscriptCheck = FALSE`, and in 2,086 states with `RestartWhileQueued = TRUE` | **Holds**, 45,934 states, with `RestartWhileQueued = FALSE` | **The transcript check covers a read event, and not a queued one.** On a replay, the adapter marks read any event the transcript already shows. When an adapter process ends after a push and before the model reads it, the transcript lacks that event. The next process pushes it again, and the model reads it twice. `Delivery.tla` finds the same window for a brief, in `EntersOnce`. |

`NeverSilent` reads "has an unread health event" as "has a health event that specifies its current state". An owner who reads the failing event of a watch that still fails already knows, yet the design's wording would break the invariant on that read. `NoLoss` and `CursorBehind` agree for a `watch/1` plugin. A `lines` plugin keeps a cursor of its own, and `AckBeforeCommit` stands for it. The design accepts that gap of one line for a daemon crash. The spec leaves out the inbox cap, `pause` and `resume`, coalescing other than the health key, and `watch_act`.

`Crossing.tla` gains the watch step. `CWatchStop` stops the plugin at the source while the crossing holds the lock, and `CImport` copies only once it has stopped. `WatchArms` starts the watch where the record points once no mark and no lock remain, which is the destination after a commit and the source after a rollback or an undo. `CrossingStartBeforeStop-WatchOnePlace` lets the copy go ahead with the plugin running and starts it on the destination at the verified stage, and `WatchOnePlace` breaks in 21 states. A crossing that ends with `crossingFailed` leaves the watch stopped until the child runs again, because `WatchArms` waits for the record to clear it.

Each `Watch-<Invariant>.cfg` runs one invariant against the design, and each `Watch<Assumption>-<Invariant>.cfg` turns one wrong order on. `Watch.cfg` runs all five together.

### The archive of exited children, at this change

A child left its parent's record only when the parent's record went, and a record that supervised a fleet held hundreds of them (issues [#447](https://github.com/elecnix/bellwether/issues/447) and [#448](https://github.com/elecnix/bellwether/issues/448)). `Retention.tla` came with the change that moves an exited child into the parent's archive, because where a child waits is what a resume and the prune both read, and each of them writes at a different moment.

The spec has one child and one parent. `NoLock` is the code without the prune's `childLockHeld` read, and `NoRestartCheck` is the code without `waitsOnChild`.

| Invariant | Calibration | This change | Verdict |
| --- | --- | --- | --- |
| `SomeHome` | Breaks when a resume drops the archive entry before it writes the record | **Holds**, 144 generated and 46 distinct states | **The record is written first.** A crash between the two writes leaves the child in both places, where every reader prefers the record and the entry expires, and never in neither. |
| `HeldNotArchived` | Breaks `ResumeStart, Archive` with `NoLock = TRUE` | **Holds**, 144 states | **The prune reads the lock.** A resume that read the record holds the child lock, and the prune skips the child while that lock stands. |
| `ArchivedIsSettled` | Breaks `WaitsOn, Archive` with `NoRestartCheck = TRUE` | **Holds**, 144 states | **The prune reads what waits.** A retirement, a restart, a teleport or a crossing that has not settled keeps the child in the record, where the act that ends it looks. |

Each of `Retention-<Invariant>.cfg` runs one invariant against the change, and each `<Assumption>-<Invariant>.cfg` turns one guard off. `Retention.cfg` runs all three together.

### The store, before its code

[#448](https://github.com/elecnix/bellwether/issues/448) and [#446](https://github.com/elecnix/bellwether/issues/446) measured a home whose unit of a write is a whole JSON file: one child's status change rewrote 1.4 MB in 20.42 ms, and every write rebuilt the fleet topology twice. [docs/storage.md](../docs/storage.md) declares a storage interface the daemon talks to, with the JSON files and one SQLite database per home as two backends behind it. Nicolas approved the interface on 2026-11-30. `Store.tla` came before the code, because the selection of a backend and the switch between two of them are mutations, and the window a crash opens during a switch is what a person cannot see.

The spec has one home, two backends behind the interface, a selection in `store.json`, one daemon or two, and a version counter. Four conditions are each a constant that a configuration turns off alone: one daemon serves a home, a call writes its rows together, a switch copies before it writes the selection, and a daemon refuses a selection it lacks.

| Invariant | Calibration | This design | Verdict |
| --- | --- | --- | --- |
| `OneWriter` | Breaks in 6 generated states, on `Start, Start`, with `SoleWriter = FALSE` | **Holds**, 246 states | **The lock and the start marker are what keep it.** A second daemon on one home writes state the first reads and overwrites, and neither can tell. The interface does not replace that arrangement; the daemon that holds the lock is the one that opens the backend. |
| `PairAtomic` | Breaks in 8 states, on `Start, MultiCrash`, with `RowsAtomic = FALSE` | **Holds**, 246 states | **The transaction is what keeps it.** Backend 1 reasons about each two-file act by hand, as the archive and a resume do today. Backend 2 gives every such pair one commit. |
| `NoLostCommit` | Breaks in 45 states, on `Start, Write, Stop, SwitchToSqlite, Start`, with `SwitchCopies = FALSE` | **Holds**, 246 states | **The verified copy is what keeps it.** A selection written before the target holds the records starts a daemon on a backend that has never seen them, and every change since the copy is gone. |
| `SelectionKnown` | Breaks in 10 states, on `SelectUnknown, StartUnknown`, with `RefuseUnknown = FALSE` | **Holds**, 246 states | **The refusal is what keeps it.** A daemon that serves a backend no release implements takes calls and stores them nowhere. |

`StoreOneDaemon-PairAtomic.cfg` runs one invariant against the design, and each `Store<Condition>-<Invariant>.cfg` turns one condition off, with `StoreNoSoleWriter`, `StoreNotRowsAtomic`, `StoreNoSwitchCopy` and `StoreServesUnknown` as the four. `Store.cfg` runs `TypeOK`, `PairAtomic`, `NoLostCommit` and `SelectionKnown` together. The rows above speak for [pull request #476](https://github.com/elecnix/bellwether/pull/476), the design they were written with.

### The parent crossing, before its code

Issue [#235](https://github.com/elecnix/bellwether/issues/235) asked which daemon serves a parent's registry once the parent teleports. The operator chose the destination, and a destination that cannot contact a child machine refuses the whole move ([#383](https://github.com/elecnix/bellwether/issues/383)). `ParentCrossing.tla` came before any code, because the parent's record and each child's standing are a mutation. A daemon on each machine acts on that record, and each of them writes at a different moment.

Getting the order wrong leaves a child with nobody to carry its reports, or two machines serving it at once. Both states outlast the crossing that caused them.

Inside the spec are one parent, a child on its own machine and a child on another machine, and two machines that can serve the parent. Each constant turns one way of getting the order wrong on, alone:

- `PartialMove`: the move goes on when the destination cannot contact a child machine.
- `ReleaseFirst`: the old machine marks its record released before it writes its children's relay records.
- `ReleaseOnAsk`: it releases as soon as the destination asks, with no verified copy there.
- `TakeFirst`: the destination writes its live record before the old machine releases.

| Invariant | Calibration | This design | Verdict |
| --- | --- | --- | --- |
| `NoChildOrphaned` | Breaks in 13 states, on `CStart, CCopy, HRelay, HRelease`, with `PartialMove = TRUE` and a child machine the destination cannot contact. Breaks in 9 states, on `CStart, CCopy, HRelease`, with `ReleaseFirst = TRUE` | **Holds**, 48 distinct states | **The check and the order keep it.** The old machine releases only with a verified copy at the destination, and only after it writes a relay record for each child its registry listed. A destination that cannot contact a child machine ends the move before it copies anything, and `ParentCrossingRefused-ParentUnmoved` walks that path in 8 states. |
| `NoTwoOwners` | Breaks in 9 states, on `CStart, CCopy, DTake`, with `TakeFirst = TRUE` | **Holds**, 48 states | **The release must come before the take.** A second copy that serves leaves two machines watching the same child and answering for it. The mark on the destination's record does not keep them apart, and the old machine's release does. |
| `ParentUnmoved` | Breaks in 6 states, on `CStart, HRelease`, with `ReleaseOnAsk = TRUE` | **Holds**, 48 states | **The release rests on a verified copy.** Without one, a destination that stops after the ask leaves a parent that nothing serves, and children whose records refer to a tree that died with that ask. |

The model does not state the spool or the outbox. It judges the parent record's ownership and each child's standing, which is where the two hazards above live, and the code that moves the spool's entries and the outbox's read flags will keep the order this spec states for the record. A child spawned during a crossing is out of scope, and so is the parent's own session, which follows the record rather than deciding it.

### A crossing child's own list, at f2d64dfb and this change

A child that has children of its own keeps their list in the registry of the machine it runs on. The list follows the session, so the machine that runs the child serves it, and only one machine does.

| Invariant | Calibration | This change | Verdict |
| --- | --- | --- | --- |
| `NoTwoOwners` | Breaks on `Launch, Take` with `TakeFirst = TRUE` | **Holds**, 16 distinct states | **The release comes before the take.** The released record stays on the source's disk, so a daemon that stops between the two reads the same list again. |
| `ServedWhereItRuns` | Breaks with `RecoverForgets = TRUE`, when the next daemon finishes a crossing without the list. Breaks with `UndoKeepsReleased = TRUE`, when it undoes a crossing and leaves the source's record released | **Holds**, 16 states | **Recovery carries the list both ways.** A finished crossing hands it on again, and an undone one gives it back. |

### A moved parent's far child, at 20b266be and this change

A parent session that teleports leaves a record on the machine it left, and the daemon there kept collecting relay reports for its id (issue [#819](https://github.com/elecnix/bellwether/issues/819)). A child on a third machine then heard two answers to one call, and the stale one came first. `MovedParent.tla` states what keeps one daemon from answering for another: only the daemon that serves the parent may refuse for good. A daemon names the parents it serves at its subscribe, and says whether it serves the parent in each answer, so a refusal from any other machine leaves the entry waiting for the daemon that serves the parent, connected or not. That daemon takes an entry whether or not a drain handed it one, because a subscribe that only updates its child list hands over the plain reports that wait and no one-shot request; `test/unit/relay-outbox.test.ts` proves the quiet subscribe delivers a plain report.

The steps are the release, the old machine connecting or dropping, the child's report, the serving daemon's take, the stale record's refusal and its take, and either daemon leaving. Each constant turns one way of getting it wrong on, alone:

- `FirstAnswerWins`: the first answer settles the child's call, whoever gave it.
- `StaleTakes`: the answer of the daemon the parent left settles the child's call, and that daemon keeps the entry.

| Invariant | Calibration | This change | Verdict |
| --- | --- | --- | --- |
| `OnlyOwnerRefuses` | Breaks in 18 states, on `StaleMove, Report, RefuseOld`, with `FirstAnswerWins = TRUE` | **Holds**, 28 distinct states | **A refusal counts only from the owner.** The outbox applies a refusal only from a daemon that says it serves the parent, and otherwise leaves the entry waiting, so the child hears that its report waits until the daemon that serves the parent answers. |
| `TakenByOwner` | Breaks in 18 states, on `StaleMove, Report, TakeOld`, with `StaleTakes = TRUE` | **Holds**, 28 states | **A tombstone takes nothing, and an answer counts only from the owner.** `routeReport` answers a report for a released record with `ParentMovedAway`, the daemon that receives it writes no acknowledgement, and the outbox settles a refusal or an acceptance only from a daemon that says it serves the parent. |

A daemon that serves a release from before the owner fields says nothing about which parents it serves, and the rule counts it as serving none: its refusal leaves the entry waiting rather than refusing the child, which is the cost of the rule on those machines. The code states it where the fields are read.

### The observer connection, at e30b9c7 and this change

An observer watches the fleet and must never act on it, and the credential that
names it must be the only thing that lets one watch. The spec models one
connection, the record it presents a token for, the changes the daemon
schedules, and the read that sends them.

| Invariant | Calibration | This change | Verdict |
| --- | --- | --- | --- |
| `NoActingObserver` | Breaks `Add, Attach, Act` with `Gate = FALSE`, which reads the role after the request ran | **Holds**, 1,175 generated and 426 distinct states | **Code right, and the gate is what keeps it.** The refusal is the first branch of the daemon's request handler, so no request that acts reaches a tool, a relay, a report or a resume from a connection that observes. The integration case walks every request type and every tool, and fails on one that is not refused. |
| `SeenOnce` | Breaks `Add, Change, Attach, Flush` with `FlushFirst = FALSE` | **Holds**, 1,175 states | **Code right.** `settleTopology` reads the pending change before the snapshot, and the snapshot becomes the base of the next read, so a change is never in both. |
| `SeenAll` | Holds with `FlushFirst = TRUE`; an observer whose record stands sees every change | **Holds**, 1,175 states | **Code right, while the record stands.** A removal ends the stream, which is `RevokeEndsStream`. |
| `RevokeEndsStream` | Breaks `Add, Attach, Remove, Change, Flush` with `Recheck = FALSE` | **Holds**, 1,175 states | **Code right.** Each push reads the record again, so a removal ends the stream before the next change reaches it. The generation stands for the token: a record made again under the same name takes a new token, and the old connection no longer verifies. |

### The restart in doubt, at 0bbca8e and this change

A restart on another machine that loses its answer leaves `restartInDoubt`, and until this change only the far daemon's kept answer or a new start of the child cleared it. A far daemon that stopped between closing the old pane and keeping that answer therefore left a doubt nothing ended: the watcher skipped the child on every pass, and doctor's hour-old `fail` line advised a daemon restart that changed nothing (issue #366).

The spec gains `AskAgain`, and the constant `AsksAgain` names a machine whose Bellwether serves `relay-restart-again`. When the relay returns, the parent's daemon asks about that very request, and the far daemon answers from the panes its herdr shows: the session in a new pane, in no pane, or still in the old one. `Learn` still covers the kept answer, which settles the doubt before the question goes out. `DoubtSettles` states the result: a doubt ends when the far daemon kept its answer or serves the question.

| Invariant | At 0bbca8e | This change | Verdict |
| --- | --- | --- | --- |
| `DoubtSettles` | Breaks: `OpenNew`, `LetGo`, `CloseOk`, `RelayLost`, `Crash` | **Holds**, 11,264 states, and 43,906 generated | **Code right, with one limit the model states.** The answer comes from the panes, so a harness herdr has not reported in the new pane yet reads as gone, and the parent records a failed restart that the child may survive. The far machine's own start window makes that unlikely, and nothing closes the pane there. A machine whose Bellwether predates the question leaves the doubt as it was, and `LifecycleNoAsk-DoubtSettles.cfg` shows that breach: asking it to act again could start the session twice. |

`Claims.tla` declares three conditions as constants. When one evaluates to `TRUE`, something goes wrong that the code can't prevent alone:

- `HandResumes`: a person starts a session by hand while a resume of it is waiting.
- `CleanupFails`: `relay-cleanup` fails when a far child exits, as when the relay is down. The adopted claim then stays after its child.
- `AnswersLost`: a `relay-adopt` answer times out after the far daemon saved the claim.

`Claims-<Invariant>.cfg` turns all three on, at three child ids. `ClaimsSettled-<Invariant>.cfg` turns all three off, at two child ids, so a configuration that holds finishes in seconds. At three ids, a settled configuration that holds never finished within 9G. A hold in `ClaimsSettled` means no breach at two ids. Each breach below also occurs at three.

Issue #244 fixed three defects in the code, and the model reflects each fix:

- `decideClaim` answered `held` from a parent's own claim on a session that had left the pane. That parent then gave the old child id to the new session. `Decide` now checks for a stale claim first. The replay is `test/integration/claims.test.ts`.
- The daemon on the pane's machine didn't count a child that a far parent had started, so a parent there could adopt it too. The daemon there now counts that child for as long as its adapter stays connected from the pane. In the model, a started child's adapter connection appears in `relay` with `adopted = FALSE`, and it ends when its pane's session ends. The replay is `test/integration/remote-adopt.test.ts`.
- `comeBack` brought back a local adopted child whose session returned to its pane, even after a far parent had adopted that pane. `ComeBack` now asks `Decide` for a local child too. The replay is `test/integration/claims.test.ts`.

Issue #256 changed how a parent keeps a resumed adopted child. A record's `adopted` field now stands for `heldByAdoption` in `src/core/acquisition.ts`, and a new `byAdoption` field keeps the record's `origin`.

`ResumeStart` clears `adopted`, so `WatcherLearn` takes a `/clear` under the same id. relay-register writes the child's relay record whole, so the far parent's adopted claim under that id gives way to the started child's record. `Earlier` read `byAdoption` then, and a later section below widens it to any child of the parent on that session. An adoption that takes the session up again sets `adopted`. The replays are in `test/integration/spawn-resume.test.ts` and `test/integration/retire.test.ts`.

A resumed adopted child can now take new sessions, so the ghosts take far more values. The settled configurations of the invariants that don't read a ghost declare `VIEW NoGhosts`, which leaves the ghosts out of a state's identity. The ghosts never steer the system, so the view checks the same behaviours. Without it, `ClaimsSettled-RouteToWatcher.cfg` passed a 10G ceiling.

Each configuration of this table ran again at 10c1e32. The code moved under two rows since [#244](https://github.com/elecnix/bellwether/pull/259) wrote them, and this table states where each row stands, not a model step for that move. [#306](https://github.com/elecnix/bellwether/pull/306) confirms each child a far parent started, every time that machine's relay comes back, and [#311](https://github.com/elecnix/bellwether/pull/311) drops a claim answer about a run the record has left. `Claims.tla` has no step for either. Its `relay` records a started child's pane against the adapter connection that [#244](https://github.com/elecnix/bellwether/pull/259) tied it to, and neither later pull request changed that. So the two `Current` rows below give the verdict of that model, and #365 carries the step both need.

| Invariant | All three on | All three off | One condition alone | Verdict |
| --- | --- | --- | --- | --- |
| `FarClaimCurrent` | Breaks | Breaks | Needs none | **Model stricter than the code can keep.** herdr changes a pane's session in one step, and the far parent's watcher responds on its next step. Since #222, that step ends the child and runs `relay-cleanup`, so the lag lasts one step. At 0.1.9, `EMPIRICAL.md` saw a stale claim until the pane closed, because no step ended it then. |
| `NoPaneTwoParents` | Breaks | Breaks | Needs none | **Model stricter**, with the same one-step lag: the far record shows a session the pane no longer runs. `NoPaneTwoParentsCurrent` states what the code can keep. `EMPIRICAL.md` saw this live at 0.1.9, before #222, when the far child never left. |
| `PaneOneLiveChild` | Breaks | Breaks | Needs none | **Model stricter**, as `NoPaneTwoParents`. |
| `NoPaneTwoParentsCurrent` | Breaks | Breaks | Needs none | **Code wrong against the model as written, and unmodelled since.** Since #257 a far parent sends each adopted claim again when its relay comes up (`Reconfirm`), and since #306 it confirms each child it started on that machine too. #311 drops a claim answer that describes a run the record has left. The breach this model finds needs a far parent's started child and an outage. That child's harness ends, and a person then runs the session again by hand in that pane, so `LocalAdopt` adopts it before the relay returns. #306's confirmation is the step whose answer says whether the code still behaves that way, and `Claims.tla` has no step for it. The settled configurations break in 6,946 states and the full ones in 4,703, which count a model without it. |
| `PaneOneLiveChildCurrent` | Breaks | Breaks | Needs none | **Code wrong, on the same model and for the same reason as `NoPaneTwoParentsCurrent`.** |
| `IdStableBySession` | No breach within 4G | **Holds**, 290,739 states | Needs none | **The wording narrowed at #286, and the code follows it.** The ghosts count one hold by adoption. A start ends the hold, so a later hold may give the session another id. The settled configuration holds. The full one reaches the 4G ceiling without a breach. The old wording required the session's first id to hold for the session's whole life, which a resumed adopted child legitimately broke. What the new wording no longer catches: a session that a start moved off one id, and a later hold put on another id. |
| `IdStableInPane` | No breach within 4G | **Holds**, 290,739 states | Needs none | **The wording narrowed at #286, through the same hold as `IdStableBySession`.** A later hold records the id it gives the pane and session. The old wording required the first id ever given to hold, so it also caught a new id after a start, which the code now allows. |
| `OneSessionPerId` | No breach within 4G | **Holds**, 290,739 states | Needs none | **The wording narrowed at #286.** In one hold by adoption, an id stands for one session. A start ends the hold, and the id then follows the process across a `/clear` to another session. The old wording called that second session a breach, which #256 made the code do. What the new wording no longer catches: an id that stood for one session under adoption and another after a start, when no later hold adopts it again. |
| `RouteToWatcher` | Breaks | **Holds**, 127,767 states under `VIEW NoGhosts` | `CleanupFails` breaks it. No breach in 200 s with `HandResumes` or `AnswersLost` alone | **Code wrong only while a failed cleanup waits for its retry.** Since #258 the watcher records a failed `relay-cleanup` and runs it again, on its tick until a deadline and on each relay connection. The breach needs the relay to stay down from the exit until the session runs in that pane again. The model has no step that forces the retry, so the breach stays reachable there. A started child no longer leaves this residue, because its hold ends with its connection. |
| `RouteUnambiguous` | Breaks | **Holds**, 127,767 states under `VIEW NoGhosts` | `CleanupFails` breaks it, through the same residue. `HandResumes` breaks it after the session runs in two panes | **Code wrong after a failed cleanup**, with the same cause as `RouteToWatcher`. Before issue #244, the settled configuration also broke through `ComeBack`. |
| `SessionOnePane` | Breaks | **Holds**, 127,767 states under `VIEW NoGhosts` | `HandResumes` breaks it. No breach in 200 s with `CleanupFails` alone | **Not a code defect.** A person resumes the session by hand between the resume's check and its start. The code takes the session's lock, which a person's shell doesn't take. |

`ClaimsNoHandResume-SessionOnePane.cfg` turned off `HandResumes` alone, at three ids. On 2026-11-27 it filled a 32 GB machine. `ClaimsSettled-SessionOnePane.cfg` replaces it.

### The freeing's claim, at 826f8d7

A freeing ends the parent's supervision of the child, and [#394](https://github.com/elecnix/bellwether/pull/395) took the freed session's own record of the parent out of that session's registry. The claim the freed session left on a pane of the machine that ran the freeing stayed, because no parent of it remained there to end the claim (issue [#397](https://github.com/elecnix/bellwether/issues/397)). That claim kept the pane's holder a parent that supervised nothing. Another parent's `agent_adopt` of the pane was refused by name until the session there ran again, and a `parent_report` from that session waited in the freed session's relay outbox, where no daemon collected it.

`Claims.tla` gains `Free`: a session frees a child it holds, the mirror record that child's registry holds goes, and so does the claim named by the pair of the session's registry id and the dropped child id. `Frees` turns the step on, so each earlier configuration keeps the behaviours it had. `KeepsClaim` restores the code before this change, which drops the mirror and leaves the claim. `ClaimHasOwner` states the result: every claim in `relay` names a live child of the parent it names.

| Invariant | `KeepsClaim` on | This design | Verdict |
| --- | --- | --- | --- |
| `ClaimHasOwner` | Breaks in 45 states on `FarAdopt`, `Next` | **Holds**, 164,459 states and 1,071,239 generated | **The claim goes with the row it names.** `relay-free` answers with the ids of the records it dropped on the freed session's machine, and `releaseClaims` matches both halves of each claim against them. A machine whose Bellwether predates the answer keeps its claims, which is `KeepsClaim`, and there is nothing else to ask it with. |

### A pane whose holder no longer runs, on top of f20d37e

A pane whose recorded holder had ended without retiring stayed unadoptable, and the topology showed its child with no live parent above it. The holder's session answers to nothing, so its record and its children wait for a resume that never comes.

`Claims.tla` gains `alive`, which says whether a local parent session runs, and the steps `ParentEnds`, `ParentReturns` and `TakeOver`. A parent counts as alive while a connection to this machine's daemon is open for it, or while herdr lists a pane that runs its session. Anything unreadable counts as alive too, which is the conservative half: a record with no herdr socket, a herdr that does not answer, a restart the session asked for and a crossing under way each keep the child with its holder. `TakeOver` is the adoption that takes a pane from a holder that ended, and only where the holder's record names the session the pane runs now. The child moves to the adopting parent under its own id, as a retiring parent's children move (`adoptHeld` in `src/core/disposition.ts`), and a far adopting parent writes its claim in the same step. `TakesDead` turns the step on, and `DeadGuard` is the liveness check itself. With `DeadGuard` off, `TakeOver` also takes from a holder that still runs, which stands for the code before this change.

The step is a single write, as the code's is: `src/core/dead-holder.ts` reads the holder's connection once more under the child's lock, with no await between that read and the move. The model does not split the far adoption's second write, the archive of the dead holder's record, from the claim that goes first; a crash between them leaves the child in both places, where `claimantOf` reports a contested pane.

`TakeoverFromDead` states the rule the code keeps: a takeover never takes from a holder that was alive when it took the child. The ghost `takeGuard` records, per pane, whether the holder was alive at the last takeover, so a holder that says hello again afterwards cannot hide a breach.

| Invariant | `DeadGuard` off | This change | Verdict |
| --- | --- | --- | --- |
| `TakeoverFromDead` | Breaks in 12 states | **Holds**, 29,898 states | **Code right.** Every step that takes a child checks the holder first, and the check runs again, on the connection half, with no await before the write. The connection is the half that can change while the call runs; herdr can list the holder's session again only once its harness starts again, which is a separate act on the record the parent keeps. |

`alive` and `takeGuard` enlarge every Claims configuration, and the settled ones that read the ghosts now need the 10G ceiling the earlier rows mention. These rows ran again on top of f20d37e with this change applied. The first column is the same tree with `TakesDead = FALSE`, so the control keeps the new variables and turns the step off:

| Configuration | This tree, with `TakesDead` off | This change |
| --- | --- | --- |
| `ClaimsSettled-OneSessionPerId.cfg` | Holds, 581,478 states within 4G | Holds, 15,794,742 states at the 10G ceiling |
| `ClaimsSettled-IdStableInPane.cfg` | Holds, 581,478 states within 4G | Holds, 15,794,742 states at the 10G ceiling |
| `ClaimsSettled-IdStableBySession.cfg` | Holds, 581,478 states within 4G | Holds, 15,375,046 states at the 10G ceiling |
| `ClaimsTakeDead-TakeoverFromDead.cfg` | Not applicable | Holds, 29,898 states |
| `ClaimsDeadGuardOff-TakeoverFromDead.cfg` | Not applicable | Breaks `TakeoverFromDead` in 12 states |

`Claims.cfg` still stops at its first known breach, `FarClaimCurrent` after `FarAdopt` and `SessionChange`, so the new step changes no row of the table above it. The other configurations reproduce the verdicts the tables above state, and no breach passes through `TakeOver`. `RouteToWatcher`, `RouteUnambiguous`, `SessionOnePane` and `ClaimsFree-ClaimHasOwner` hold. `FarClaimCurrent`, `NoPaneTwoParents` and `PaneOneLiveChild` break in the settled configurations on the same `FarAdopt` and `SessionChange` steps as before. With `KeepsClaim` on, `ClaimHasOwner` breaks in 45 states.

### One record per session a parent holds, at 4e6d32b9

One parent held two live records for one session in one pane, so `claimantOf` refused every act on the pane although no two parents disagreed. Two steps made the pair. An adoption passed over a child that Bellwether had started, and made a second record. A restart of the first child then followed the session to its pane (issue [#643](https://github.com/elecnix/bellwether/issues/643)) without reading who held that pane.

`Claims.tla` gains the step `RestartFollow` and three constants. `ReusesRecord` lets `Earlier` return any child of the parent on that session, and `FALSE` restores the old rule. `Follows` turns the step on. `FollowChecks` makes the step read the pane's holder first, join this parent's other record for the session, and drop a far claim whose session left. `ParentOneRecord` states the rule.

| Invariant | The old rule | This change | Verdict |
| --- | --- | --- | --- |
| `ParentOneRecord` | Breaks in 18,602 states, ending on `LocalAdopt` and `RestartFollow` (`ClaimsFollowOldAdopt`) | **Holds**, 132,967 states | **Code wrong before, right now.** The replays are in `test/integration/claims.test.ts` and `test/integration/restart.test.ts`. |
| `RouteUnambiguous` | Breaks in 1,102 states without `FollowChecks` (`ClaimsFollowNoCheck`) | **Holds**, 132,967 states | **Code wrong before, right now.** A first version of this change kept the stale far claim, and the model found that breach. The replay is in `test/integration/restart.test.ts`. |

The model has no step for the join at the daemon's start. `startDaemon` runs it under the daemon lock, before any service or connection exists, so no other transition can interleave with it. A crash before its last write leaves both records, and the next start finds the pair again.

### Invariants whose wording changed

These invariants now count only adopted claims, since `relay` also records the started children's connections. A connection has no session, and `adoptedParentOf` routes only through adopted claims. A reviewer of the model should read these first, because the change narrows what they say:

- `FarClaimCurrent`: `r.adopted => paneSession[r.pane] = r.session`.
- `RouteUnambiguous`: the candidates from `relay` include only adopted claims.
- `RouteToWatcher`: it applies to an adopted claim only.

Before issue #244, every record in `relay` was an adopted claim. For every state reachable in the earlier model, each invariant says what it said before.

The three id invariants changed at #286, and a reviewer should read them first:

- `IdStableBySession` reads `idsBySess`: the ids whose open hold by adoption gave a session.
- `IdStableInPane` reads `idsByPane`: the ids whose open hold by adoption gave a pane and a session.
- `OneSessionPerId` reads `sessOfId`: the session of each id's open hold by adoption. A start clears the child's entries.

The code paths the new wording covers are the ones that hold a child by adoption or end that hold: `adoptPane` and `backInPane` in `src/core/adopt.ts`, `resumableAdoption` and `Earlier`, the far adoption through `claimPane`, and the resume that sets `launchedAt` and makes `heldByAdoption` false, through `runStarts` in `src/core/incarnation.ts`. Within one hold, a re-adoption keeps the id, and the record names the session and pane the hold gave it. A start ends that hold, and the next hold records its own id.

The wording deliberately stops covering the step #256 added: an id that stood for one session under adoption can stand for another after the child's harness starts, and the session it left can later get a second id. The old wording called both a breach, because it tied the id to the session for the id's whole life. The model now says the id follows the process once the parent starts the child, as the adapter carries it.

## Ownership at 6873c8e4

`Ownership.tla` came before the code that adds `ownsWorktree` to a child record and `owned` to a departure (issues #341 and #328). Issue #902 added the claim a spawn refuses, and issue #939 the claim that a move leaves behind. Every configuration ran again at 6873c8e4 with the change of #939 applied, and the verdicts below are those runs. Retirement had read the recorded cwd as the child's worktree, whoever made it. Two directions of that one inference are in the record.

The spec has one child and four directories: the one it starts in, the one a move takes it to, one it may make itself, and one of its parent's own. `declared` is the spawn's word, `claimed` is what the record says of the directory it names now, and `forChild` is the truth they may or may not match. `InferFromCwd` restores the code before #341, so each invariant shows what it replaces. `byBranch` marks a shared checkout that only its default branch shows as main, and `Switch` is the child checking out a branch of its own there. The request and the reap read what git shows at that moment, `ReadsMain`. `SpawnClaimsMain` restores the code before #902, which took the claim on a main worktree as given.

A crossing takes two steps, because the child can run at the destination and ask to be retired before the move commits. `Cross` names the destination and writes whether the record claims it, `Commit` writes the departure from the crossing's mark, and `Undo` puts back the claim the mark kept. A daemon that recovers a crossing takes the same `Commit` or `Undo`. `answers` is whether the destination's machine can judge the directory. `Reopen` is a person who runs the exited session in the other directory. `MoveKeepsClaim`, `ReopenKeepsClaim`, `StopJudgesCwdOnly` and `FarNamesCwd` each restore one part of the code before #939.

A place in the spec is a worktree, and the code names it by a path. Resolving a subfolder or a missing directory to its worktree adds no step, because the code does it inside one that is already there: before the one write of `Cross` or `Stop`, or under the child's lock in `Reap`. It only decides which place a path stands for, and a place that is gone leaves `Reap` nothing to remove.

| Invariant | Verdict at 6873c8e4, with the change of #939 applied |
| --- | --- |
| `ForeignWorktreeKept` | **Holds**, 10,796 states. Under `InferFromCwd` it breaks in 175 states on `Stop, Reap`: the daemon removed the directory the parent was working in (#341). |
| `OwnWorktreeRetired` | **Holds**, 10,796 states. Under `InferFromCwd` it breaks in 1,474 states on `Make, RequestNamed, Stop, Reap`: a child spawned in a shared checkout retired its parent's directory instead of the worktree it made (#341, second instance; #328). |
| `MainKept` | **Holds**, 10,796 states, and 16,342 states when a parent may misdeclare (`OwnershipParentMisdeclares-MainKept`). Under `SpawnClaimsMain` it breaks in 1,379 states on `Switch, Stop, Reap`: the removal refuses what reads as a main worktree then, and the shared checkout no longer did (#902). Under `MoveKeepsClaim` it breaks in 4,328 states on `Cross, Commit, Switch, Stop, Reap`, and under `ReopenKeepsClaim` in 2,558 states on `Reopen, Switch, Stop, Reap` (#939). Under `FarNamesCwd` it breaks in 3,675 states on `Reopen, Switch, RequestNamed, Stop, Reap`: a child on another machine named the shared checkout it stood in as its own. |
| `MainNeverClaimed` | No record claims a main worktree for its child: where the child runs, where an undo would put it back, or among the places it left. **Holds**, 10,796 states, and 16,342 states when a parent may misdeclare. Under `SpawnClaimsMain` it breaks in the initial state, which is the record the spawn wrote before #902. Under `MoveKeepsClaim` it breaks in 132 states on `Cross`, and under `ReopenKeepsClaim` in 133 states on `Reopen` (#939). |
| `SourceStaysClaimed` | The worktree a spawn claimed stays the child's after the claim is dropped at a destination, so retirement still takes it. A session reopened by hand is the exception. **Holds**, 10,796 states. Under `DepartureReadsRecord` it breaks in 444 states on `Cross, Commit`: the departure read the record after the claim was gone. |
| `LeftPlacesTaken` | However the retirement was asked for, it takes each worktree the child left as its own, also when the directory the child stands in stays. **Holds**, 10,796 states. Under `StopJudgesCwdOnly` it breaks in 1,130 states on `Cross, Commit, Stop`: `agent_stop` in the shared checkout asked for nothing at all. |

The promise rests on two words the code cannot check.

- `ParentMisdeclares` makes a spawn claim its own directory for the child. `ForeignWorktreeKept` breaks in 250 states on `Stop, Reap`, and no proof the daemon can take tells that claim from a true one.
- `ChildNamesOther` lets a child name a worktree of its parent's as its own. `ForeignWorktreeKept` breaks in 685 states on `RequestNamed, Stop, Reap`. Retirement's other conditions still hold: such a worktree goes only when it is clean, carries no stash, has provably merged work, and holds no live child and no process.

## Lifecycle, delivery, release and crossing at 10c1e32

A comparison on 2026-11-28 set the four specs against the code at f3fe3a7. `Lifecycle.tla`, `Delivery.tla` and `Release.tla` still described 2645cf4, so each changed action now follows the code, and its comment points to the pull request. `Crossing.tla` was new.

On 2026-11-29 every configuration below ran again at `origin/main` 10c1e32, and the verdicts are those runs. `Crossing.tla` moved to that commit for #291, #292 and #293, which changed steps it judges (#365). Those pull requests record the destination's tab in the mark before the launch line, keep a resume's record exited until its new tab has a pane, and have an import list its files before writing any. The other three specs already followed f3fe3a7, and later code did not change the actions they describe. Their earlier verdicts stand, and any row whose verdict moved gives the pull request that moved it.

Each invariant keeps its meaning. `EntersOnce` now counts a brief's copies together, as the earlier spec counted its pushes and typed copies together. Every fix behind a changed verdict merged after 0.1.9. The fleet used 0.1.9 in the runs recorded in `EMPIRICAL.md`, so no verdict here contradicts what those runs saw.

### Actions removed, changed and added

- **Restart.** `LetGo` keeps the old pane on the record and sets the closing mark (#213). `CloseOk` names the new pane in the same step as the close. `CloseErr` reads herdr's pane list. A pane still listed undoes the restart. A pane gone continues it. An unreadable list logs `unknown`. `RelayLost` writes `restartInDoubt`, and the new `Learn` clears it using the far daemon's saved answer (#214). The new `ClosingExpires` is the watcher's exit once the closing mark runs out.
- **Reap.** `ReapCheck` became `ReapLock`, which takes the child lock (#225). `ReapRemove` reads the record again first, and the new `ReapFinish` writes the outcome. `ReapDie` is a daemon that stops mid-reap. The lock keeps a dead pid. `ResumeClear` became `ResumeLock` and `ResumeClear`, with the guard that the code applies: it refuses only a worktree recorded as removed that no longer exists.
- **Workspace.** `RelList` and `RelClose` share one turn with every `SpawnInto` in the same daemon (#225). `SpawnInto` opens a new workspace when herdr has none. `UnturnedOpeners` allows an opener that skips the turn.
- **Delivery.** `AckTimeout` no longer types (#217, #221): the copy waits for the hello replay. `ModelTakes` split into `Enter`, `Read` and `ModelTurn`, because a read can arrive with no turn (#176, #246). `Record` needs a read and a turn since that copy's push began (#216). A second copy goes out only when the first copy got its answer and its read never came (#248). New: `Replay`, `Deadline`, `ReadOnly` and `NotTaken` (`BriefNotTaken`). When a copy's session is missing, herdr types it.
- **Delivery at #459.** A copy whose harness has a session path and no session connected is `held`, and `Arrive` is the hello replay that offers it, so `Push` refuses a second copy beside one. `TypedEnd` needs a turn from herdr after the typing, which `TypedLost` refuses as `BriefNotTaken` does, and `NotTaken` covers a held copy whose session stays away. `SuccessMeansEntered` is the invariant those steps keep.
- **Release.** `FinishRelease` became `MergeRelease`, `Stage` and `Approve`. `Stage` is check 2 over the pull requests the release commit contains (#223). Both checks refuse a note under a published version unless that version's release commit contains its pull requests (#260). Trusted publishing renamed `Stage` and `Approve` to `Tag` and `Publish`, because the script pushes the tag after check 2, the release workflow stages it, and the owner's approval on npmjs.com publishes it. The steps and their guards stay the same.
- **Crossing.** All new at f3fe3a7. `CStart` opens the carry with a write that takes the lock and sets the mark, which the steps up to `CCommit` move along. A failed start unwinds them from `RB1` to `RBFail`. `Stop` and `Start` are a daemon that stops and starts, and `RBegin` to `RFail` is the next daemon's recovery of what it left. `Detect` is herdr reporting a harness, and `OtherResume` is the watcher's exit with another starter. A self-teleport (#251, #252) records its request and runs the same carry once its turn ends, so it leaves the step list unchanged.
- **Crossing at #291.** The tab a crossing opens is the step `COpen`, and its `onTab` hook records it in the mark as `launching` before the launch line goes in (`CLaunch`). The recovery's undo gains `RCloseDst`, which closes that tab before anything else happens, and `RCloseFail`, which changes nothing when the tab will not close (`RReadSrc` then waits for the destination to run nothing). A start that fails past its tab rolls back as one past the stop does, because a failed start closes its own tab (`CLaunchFail`).
- **Crossing at #292 and #290.** `CResCheck` and `RResCheck` write `runAwaitsPane`, which leaves the record exited with any `crossingFailed` it carries, and the step that opens the tab clears both (`COpen`, `RResOpens`, `RB4`). The rollback keeps its exit until `RB4` as well.
- **Crossing at #293.** The destination writes its import's own list before the first file, so `CImport` takes the copy straight to `listed`, and `CListFiles` is the read-back of a list the mark's verified stage then names. `CopyAccounted` reads that list, not the mark.

`Claims.tla` stays as it was. The pull requests in the list either changed it already (#222, #230, #236, #237, #259) or do not change what it models. The departures list (#261) and the relay drain from a departure host (#239) change which machine a report comes from, not who claims a pane. The daemon lock's `sshAgent` (#254) only appears in reports, and no decision reads it. Issue [#529](https://github.com/elecnix/bellwether/issues/529) changes when `ComeBack` may fire, not what the step does: a hello from the child's pane can bring the child back before herdr names the session there, and the step still reads the same guard, that the session runs in that pane and that this parent may hold it, so no interleaving changes. The code's extra check, that herdr doesn't run that session in another pane, is that guard against the stale pane a moved session keeps (issue [#479](https://github.com/elecnix/bellwether/issues/479)).

### Verdicts

Two tables, because the four specs do not answer the same question. The first gives the verdicts that #291, #292 and #293 left alone, and each states its reason at 10c1e32, whether or not later code touched what it judges.

| Invariant | Verdict at 10c1e32 |
| --- | --- |
| `RestartLeavesTrace` | **Model stricter than the code's design.** #213 removed the old `CloseErr` trace. A daemon that stops between the close and the start breaks it now. Since #304 the act has a bound, and the record keeps only that wait: nothing re-arms the restart and nothing writes `restartFailed`. The watcher marks the child exited once the closing mark runs out, so the parent hears about an exit and never about a failed restart. |
| `RecordNamesPane` | **Code wrong on the far path only.** On this machine, the record gets the new pane in the same step as the close, so nothing breaks the invariant there. On the far path a lost answer leaves `restartInDoubt`, and since #366 the parent puts that request to the far daemon when the relay returns, so a doubt settles unless that machine predates the question or lost its answer too. |
| `LiveWorktreeKept` | **Code wrong, in a narrow window.** The old trace no longer exists: reap holds the child lock and reads the record again. If a daemon stops after `git worktree remove` and before it writes the outcome, the lock keeps a dead pid. The next resume takes that lock. Its guard reads the retirement's intent as well as its outcome, and the intent gives the removed directory (issue #367). A reap that holds the lock past 5 minutes reaches the same end. |
| `LiveWorkspaceKept` | **Holds within one daemon.** The workspace turn closes the old trace. Some openers stand outside the turn. A far daemon's `restartForRelay` opens a tab there. A second daemon on one home does too. A person can, as well. Real herdr 0.9.5 removes an empty workspace, as `EMPIRICAL.md` shows, so the premise fails there too. |
| `TakenMeansTurn` | **Code permissive, needs a stray status.** The turn signal does not identify a message, and a read can come without a turn. A `working` that the brief did not cause, plus a read, writes `takenAt`. Without a stray status, it holds. In 80 s of idle harnesses, the runs in `EMPIRICAL.md` saw only `idle`. |
| `EntersOnce` | **Code wrong, narrowly, and a resend by design.** A new adapter process says hello while a copy still waits in the harness's queue. It checks the transcript, and it pushes the copy again because the transcript lacks it. Separately, `DeliveryOneAdapterSessionUp` shows the resend that #248 keeps. A copy that entered, but whose read took longer than 20 s, gets a second copy. #248 accepts that trade against `BriefNotTaken`. |

The second table covers the crossing, and its three changes are the verdicts #365 reported. Each breach it used to report at f3fe3a7 now has a trace that needs another starter.

| Invariant | Verdict at 10c1e32 | At f3fe3a7 |
| --- | --- | --- |
| `SessionOnePlace` | Breaks in `Crossing-SessionOnePlace`, `CrossingNoHand-SessionOnePlace` and `CrossingNoHandSessionLock-SessionOnePlace`, and `CrossingAlone-SessionOnePlace` holds in 72 states. **Code wrong, and narrower since #291.** #291 closes the destination's tab before a recovery resumes the child on the source, which ends the trace where no other starter took part. What breaks needs a person, or another parent's `agent_spawn` resume by session id, between the stop and the start at the destination. The carry takes the child lock rather than the session lock, and a session lock would close the window while the daemon runs but not after it stops (`CrossingNoHandSessionLock`). With no other starter at all (`CrossingAlone`), neither window opens. | Broke after a crossing up to `CLaunch` and `OtherResume`, and with no other starter, after `Stop`, `Start` and a recovery up to `RLaunch` |
| `RecordNeverStranded` | **Holds**, 127 states. #292 has a resume keep its record exited, with any `crossingFailed` it carries, until the new tab has its pane, so a daemon stop in between leaves doctor's line and the resume that brings the child back. | Broke after a crossing up to `CLaunchFail`, then `RB1`, `RB2`, `Stop` |
| `CopyAccounted` | **Holds**, 127 states. #293 has the destination write its import list before any file, so a daemon stop between the import and the mark leaves a list the next daemon settles, and the mark's file step is a read-back. | Broke on `CStart`, `CImport`, `Stop` |
| `LeftPlaceRecorded` | **Holds**, 127 states. Both the commit and recovery's finish record the departure in the write that removes the mark. | **Holds**, 239 states |

### The disagreement that matters

`CrossingAlone-SessionOnePlace` used to break without a person or another parent. A carry typed the launch line on the destination, and the daemon stopped before herdr reported the session there. The next daemon's recovery asked the destination whether the session ran there.

A no from the destination turned recovery down the undo path: it pointed the record at the source and resumed the session there. Meanwhile the destination's harness came up too, so the session ran on two machines.

The record listed only the source, and so nobody watched the copy on the destination. Recovery read "herdr has not reported it" as "it doesn't run there". #291 closed this: the carry records the destination's tab before `startHarness`, and recovery closes that tab before it resumes on the source. The model follows both steps now, and `CrossingAlone-SessionOnePlace` passes.

## What the model is not

The specs came from the code by hand, at `origin/main` 2645cf4 and again at f3fe3a7, and `Crossing.tla` once more at 10c1e32, and the checker has not seen a recorded run. `everystate conform -trace FILE.jsonl SPEC.tla` checks a log of the real system against the spec, which answers a different question: not whether a bad state is reachable, but whether what happened was legal. The logs the daemon writes today record outcomes, not steps, so a useful conformance run would need a trace of steps first.

Every invariant that breaks here is a statement about the model. To turn one into a statement about the code, write the test that replays its trace and watch it fail. That failure is the proof, and the model is where it starts.

## Load, before its code

`Load.tla` came before any code that stores a reading, because a reading written on the parent record is a mutation and the model answers what a decision may rest on. [docs/load.md](../docs/load.md) is the design it belongs to, and issue #339 states the problem and the decision an operator still owns. There is no code yet: the configurations check the shape the code must have, and the replays will follow with it.

The spec keeps one reading per machine on the parent record, and gives it an age, a band per signal, and a power source. It does not model what a reading costs, because the three routes that fill it, the machine's own sample, a round trip on the relay link to a machine that runs a child, and one ssh to a machine that runs none, all write the same record. What it does model is the three ways such a record misleads a decision.

- `IgnoresAge` turns off the check that a compared reading is no older than `Freshness`. The breach runs `Read`, two ticks, then `Decide`, which is the shape of preferring a machine that was quiet two minutes ago over one that is busy now.
- `SamplesUnread` lets a sampler report a value for a signal the machine cannot read. The breach is one `Read`, and it is the container whose `/proc` describes the NAS.
- `IgnoresPower` orders machines by band alone. The breach reads two machines, one on mains and one on battery, and prefers the battery one, which is the long job that spends a charge.
- `RepeatsWithinWindow` removes the gap between two lines about one machine. The breach writes two lines in one tick, which is a machine sitting on a threshold.

The bound is two machines, one signal and a clock of two ticks, which is enough for each breach and small enough to finish in seconds. `Signals` takes any set, and the machine band aggregates over it; one signal keeps the state space small, and the container's second signal, its cgroup memory, behaves the same way.

## Burst, before its code

`Burst.tla` came before any code that creates a server, because a server is a mutation on a record and a charge on a card. [docs/burst.md](../docs/burst.md) is the design it belongs to. There is no code yet: the configurations check the shape the code must have, and the tests that replay their traces will arrive with it.

The spec keeps, per node, what the provider bills for, the three stay clocks written into the labels, the cap that bounds them, the record's own copy of the lease, and whether a hold bars the node. The daemon and the enforcer decide from different reads of the same machine, and finding the gap between those reads is what the spec is for.

Its headline answers two questions. A node with nothing running for `QUIET_AFTER` and no live child stops within `QUIET_AFTER` plus two enforcement ticks, and `QuietReapedWhileDaemon` holds that at 30,524 states without a fairness argument. The same statement with the owner allowed to stop mid-burst does not hold, and `QuietReaped` breaks on one trace: a create, the owner stopping, and five ticks. The lease is the only deadline still ahead in that state, which is why the bound in that case is `LEASE_BUDGET` rather than fifteen minutes.

Each condition below makes a node outlive its welcome, and each is a constant that a configuration turns on alone:

- `RENEW_EVERY` above `LEASE_BUDGET` drains the lease between two renewals, so the enforcer deletes a node whose child is live while the daemon runs fine.
- `EnforcerRuns = FALSE` is the guard that survives the laptop, switched off.
- `EnforcerChecksHold = FALSE` deletes a node the daemon held for unsaved work.
- `ClampsHold = FALSE` lets a hold outlive the cap, which rebuilds the forgotten machine the design exists to prevent.
- `OutageRenews = TRUE` reads a failed delete as "still busy", so an outage extends the bill instead of delaying the reap.
- `KeepExtendsCap = TRUE` lets the owner's keep move the cap, and an eight-hour backstop becomes an unbounded one.
- `RecordStale` with `TakesEarlier` hands the record's lagging copy to the reconcile, and a live child's lease drops to a value already in the past.

The last two are the design's own corrections, and they have configurations too. `WithdrawsLease = FALSE` shows why the owner writes the lease back when it holds no live child; without that write, the last burst's lease stands for three quarters of an hour with the daemon healthy. `SecondPass = FALSE` shows the enforcer deleting on a single pass, which leaves one tick in which a hold can arrive after the labels were read.

The bound is one node, one child and a clock of eight ticks, which is enough for each breach and small enough to finish in seconds. Every configuration runs through `check.sh`, and the whole set takes about ten seconds.

### The pane a session follows, at 497bfd8

`PaneFollow.tla` came with the change that reads a parent session's pane back
from herdr (issue [#479](https://github.com/elecnix/bellwether/issues/479)). A
record kept the pane its hello named, which is the pane herdr put in the
adapter's environment at the harness's start, and herdr can move a session
afterwards. A viewer of the fleet then looked for a pane that holds nothing, and
the session's children drew with no parent above them.

The spec has one session, two panes and the pane the environment names. Four
constants turn one way of getting the order or the guard wrong on, alone:

- `HelloGuard`: left out, a hello writes its environment pane back over what herdr reported.
- `RecordsEnd`: left out, a session herdr reports in no pane, with no connection open, keeps a record that names a pane nothing holds.
- `MoveReports`: off, herdr moves a session without reporting it, so no pass follows it.
- `PassFails`: on, the herdr a pass asks does not answer.

| Invariant | Calibration | This change | Verdict |
| --- | --- | --- | --- |
| `SettledNamesHerdr` | Breaks `Move` in 2 states with `MoveReports` off, and `Move, PassRead, PassFail` in 17 states with `PassFails` on | **Holds**, 290 generated and 75 distinct states | **The record follows every move herdr reports.** The daemon asks herdr again at its start, on a hello, on the last connection closing, on an observer connecting, and on an event about the session's own pane, so a record settles on the pane that holds the session. A herdr that moves a session silently leaves the record stale until the next of those moments, and a herdr that does not answer leaves it as it was; the model states both limits, and issue #479 names the move's cause as unknown. |
| `HelloDoesNotUndo` | Breaks `Move, PassRead, PassWrite, Hello` in 37 states with `HelloGuard` off | **Holds**, 75 states | **The hello is guarded.** The adapter reads its pane from the environment herdr set at the harness's start, so a moved session's hello names the pane the record has left. `helloKeepsFollowed` keeps the pane herdr reported for exactly that case, and any other hello writes its own. |
| `EndedSettled` | Breaks `Leave, Disconnect, PassRead, PassWrite` in 37 states with `RecordsEnd` off | **Holds**, 75 states | **A session in no pane, with no connection, is recorded as ended.** The record keeps the pane it last ran in and adds `paneEnd` with `how: missing`, so `bellwether doctor` and the topology say the pane closed. A later hello, or a pane herdr reports again, clears the mark. |
| `ConnectedNeverEnded` | Holds on the spec as written, because a pass records an end only with no connection open | **Holds**, 75 states | **A connected session never reads as ended.** herdr can report no pane for a session that has only started, and the connection is the proof that it runs. |

Each of `PaneFollow-<Invariant>.cfg` runs one invariant against the change, and
each `<Name>-<Invariant>.cfg` turns one guard off. `PaneFollow.cfg` runs all four
together.

### The channel config, before its release

The channel list moved from a text file in Bellwether's home to a JSON document in the operator's config directory, one list per harness (issue [#572](https://github.com/elecnix/bellwether/issues/572)). Two writers touch that document: the daemon moves the old text file into it at its first start, and `bellwether channels add` changes one section. Each reads a copy, changes it, and writes the whole document, so two writers that read the same copy lose one of the two changes.

The spec has two entries, two actors, and one lock. Four constants turn one guard off, alone:

- `Unlocked`: a writer that changes the document without taking the lock.
- `NoDedupe`: a migration that adds a line the document already holds.
- `DeleteEarly`: a migration that deletes the text file from what it meant to write, rather than from what it read back.
- `CommandDeletes`: `channels add` that deletes the text file without handing a 0.1.25 daemon over first.

| Invariant | Calibration | This change | Verdict |
| --- | --- | --- | --- |
| `NoLoss` | Breaks `HandOver, Take, Take, DaemonWrite, DaemonDelete, CommandWrite` with `Unlocked` on, and `HandOver, Take, CommandCleanup` with `DeleteEarly` on | **Holds**, 444 generated and 156 distinct states | **Every writer reads under the lock, and the text file goes only after the document holds its lines.** A command's copy taken before the daemon's write, written back after it, drops the migrated entries, which is the interleaving the lock rules out. |
| `OnceEach` | Breaks `Take, DaemonWrite, Crash, Take, DaemonWrite` with `NoDedupe` on | **Holds**, 156 states | **The move adds an entry only when its section lacks it.** A crash between the write and the delete leaves both files, and the second pass adds nothing. |
| `LegacyKeptWhileOld` | Breaks `HandOver, Take, CommandCleanup` with `CommandDeletes` on | **Holds**, 156 states | **Only a 0.1.26 process deletes the text file.** The daemon's move runs at its own start, which follows the hand-over, and a command hands a running daemon over before it moves the file. |
| `DeletedOnlyWhenHeld` | Breaks `HandOver, Take, CommandCleanup` with `DeleteEarly` on | **Holds**, 156 states | **The delete follows a read-back.** The move writes the document, reads it again, and deletes the text file only when every line it held is there. |

Each of `ChannelConfig-<Invariant>.cfg` runs one invariant against the change, and each `ChannelConfig<Assumption>-<Invariant>.cfg` turns one guard off. `ChannelConfig.cfg` runs all four together. The spec does not model the `unattributed` list, because no launch reads it: its lines never reach a launch line, and `doctor` is what asks a person to file or delete each one.

### The machine's herdr session, at the change for issue #504

Before this change, a daemon took its herdr session from the environment of whichever process started it. One machine could then run two daemons that watched two different sessions ([#504](https://github.com/elecnix/bellwether/issues/504)). `machine.json` now records the session.

A person sets it with `bellwether machine herdr`. A starting daemon, or a client that hands one over, seeds it once, when the file has no `herdr` key. Both writers touch the file, and `MachineConfig.tla` checks the pair. Each starter in the spec seeds a different session, the case that the issue reported.

`Unlocked` is a seed that reads the file without the lock. `SeedOverwrites` is a seed that writes whatever its copy says.

| Invariant | Calibration | This change | Verdict |
| --- | --- | --- | --- |
| `PersonWins` | Breaks `Take, Take, Command, Seed` with `Unlocked` on | **Holds**, 3,108 distinct states, at the commit that adds the spec | **The seed reads its copy under the command's lock.** If a seed read an empty file before the command wrote, then wrote after it, the seed would replace the person's session. |
| `OneSeed` | Breaks `Take, Seed, Take, Seed` with `SeedOverwrites` on | **Holds**, 3,108 states | **A seed writes only when the file has no `herdr` key.** The second starter reads the first one's session and leaves it. Both environments then get one session. |

Each `MachineConfig-<Invariant>.cfg` runs one invariant against the change. Each `MachineConfig<Assumption>-<Invariant>.cfg` turns one guard off. `MachineConfig.cfg` runs both together.

The spec leaves out a line the reader cannot parse. Both writers treat that line as a `herdr` key: the seed leaves it in place, and the command refuses until a person fixes the file.

### One herdr session for one session's children on a machine, at the change for issue #504

herdr numbers panes within each session, so a pane id means one pane only while every live child of one session on one machine runs in the same herdr session. The session a new spawn would take with no live child there can change on its own: a hello from a pane in another session here, or `bellwether machine herdr` on a far machine. `HerdrLink.tla` models that move beside spawns and exits.

`SpawnReadsDefault` is a spawn that takes the default even while a child lives in another session, as a spawn that read the hello's socket or the far file again would.

| Invariant | Calibration | This change | Verdict |
| --- | --- | --- | --- |
| `OneSession` | Breaks `Spawn, Move, Spawn` with `SpawnReadsDefault` on | **Holds**, 30 distinct states, at the commit that adds the spec | **A spawn joins the live children's session.** The function in `src/core/herdr-link.ts` takes the default only when no child of that session lives on the machine, so a moved default reaches the next spawn only after the last child there has ended. |

`HerdrLink-OneSession.cfg` runs the invariant against the change, and `HerdrLinkSpawnReadsDefault-OneSession.cfg` turns the guard off. `HerdrLink.cfg` runs it with `TypeOK`.

### A consultation's marker, before its release

A consultation resumes a retired session as a child of the session that asked, and its turns are answers about the work rather than the work itself (issue [#501](https://github.com/elecnix/bellwether/issues/501)). One end-of-turn event feeds `knownAsOf`, so the only thing that separates the two kinds of turn is the `consulting` marker the resume writes on the entry before the harness starts.

Three steps can go wrong, and each is one constant:

- `ConsultTurnMoves`: a turn that writes `knownAsOf` while the marker stands.
- `ExitLeavesMarker`: an exit that forgets to clear the marker.
- `DaemonKeepsStale`: a first pass that keeps a marker whose child a crash took with it.

| Invariant | Calibration | This change | Verdict |
| --- | --- | --- | --- |
| `KnownAsOfIsWork` | Breaks `Begin, ConsultTurn` with `ConsultTurnMoves` on | **Holds**, 43 generated and 14 distinct states | **No consultation answer moves the last working turn.** The marker goes on before the harness starts, so no turn of the consultation reaches the entry as work. |
| `NoMarkerAfterExit` | Breaks `Begin, Exit` with `ExitLeavesMarker` on | **Holds**, 14 distinct states | **An exit or a stop clears the marker.** The watcher clears it on the same pass that records the exit, so a later start of the same session counts its turns as work. |
| `DaemonClearsStale` | Breaks `Begin, Crash, DaemonStart` with `DaemonKeepsStale` on | **Holds**, 14 distinct states | **A daemon that starts clears a marker whose child no record holds.** A daemon that stopped between a consultation's start and its child's exit leaves a marker nothing else would clear. |
| `MarkerNeedsChild` | Breaks `Begin, Exit` with `ExitLeavesMarker` on | **Holds**, 14 distinct states | **No marker stands over a child that has gone**, once no crash is in flight. |

Each of `Consulting-<Invariant>.cfg` runs one invariant against the change, and each `Consulting<Assumption>-<Invariant>.cfg` turns one step wrong. `Consulting.cfg` runs all four together.

### The give, at 6ee1635

`Give.tla` came with the change that hands a child to another session in one call (issue [#600](https://github.com/elecnix/bellwether/issues/600)). Between the freeing and the adoption it replaces, the child had no parent, and a freeing that raced an adoption could leave it in no registry.

Two registries, one relay record and one report make up its state. The steps are the child's lock, the recipient's write, the giver's drop and `given` entry, the rename on the child's machine, the copy a giver keeps when that machine's answer never comes, and a freeing.

| Invariant | Calibration | This change | Verdict |
| --- | --- | --- | --- |
| `Somewhere` | Breaks `Lock, GiveAway` with `SourceFirst` on | **Holds**, 38 distinct states | **The recipient's registry takes the child before the giver's drops it.** A daemon that stops between the two writes leaves the child in both registries, which the next pass reconciles, and never in neither. |
| `ReportsLand` | Breaks `Lock, TakeRecipient, GiveAway` with `KeepsGiven` off | **Holds**, 38 states | **A report has a parent to take it at every moment.** Either a registry that keeps the child takes it, or, while that machine still says the giver, the giver's `given` entry passes it to the recipient. |
| `SettlesToOne` | Breaks `Lock, TakeRecipient, Release` with `ReleaseEarly` on, and with `KeepsCopy` on | **Holds**, 38 states | **The lock covers both writes and ends after them.** The giver keeps a copy only while the child's machine has not answered, and a second give closes that doubt. |
| `FreedHoldsNothing` | Holds on the spec as written | **Holds**, 38 states | **A freeing removes every entry that points at a registry.** The recipient may free a child another session gave it, and the giver's entry goes with that freeing. |

`Give.cfg` runs all four invariants together. Each `Give-<Invariant>.cfg` runs one, and the calibrations are `GiveSourceFirst-Somewhere.cfg`, `GiveNoGiven-ReportsLand.cfg`, `GiveReleaseEarly-SettlesToOne.cfg` and `GiveKeepsCopy-SettlesToOne.cfg`. The spec checks the give's order on one machine and the relay record beside it. A give, a free and an adoption of one far child at once need three sessions on two machines, so `test/integration/give-remote.test.ts` covers that race.

### The inactivity notice, before its release

`Inactivity.tla` came with the change that repeats the inactivity notice at doubling gaps and holds a late one for another event (issue [#636](https://github.com/elecnix/bellwether/issues/650)). Two hazards live in it. A held notice that goes out alone has defeated the batching, and a notice counted on the record but never handed over is lost when the daemon restarts.

Two children are needed, because a held notice rides only beside another child's fresh event. The steps are the notice's due time, the activity that ends its spell, the idle child that says nothing, the publish that hands entries over, the crash, and the restart that resumes from the record.

| Invariant | Calibration | This change | Verdict |
| --- | --- | --- | --- |
| `HeldBounded` | Holds on the spec as written | **Holds**, 365,608 distinct states | **A held notice waits at most one batch delay.** Its deadline is stamped when the notice is made, and the publish that finds it past its deadline hands it over. |
| `NoLoneNotice` | Breaks `Tick, Tick, Notice, Publish` with `HoldNoGuard` on | **Holds**, 365,608 states | **A held notice never wakes the parent alone.** Past the batching point a notice waits for another event or for its own wait, and the outbox hands out only what is not waiting. |
| `NoLostNotice` | Breaks `Tick, Notice, Publish, Crash, Restart, Notice` with `WriteAfterPublish` on | **Holds**, 365,608 states | **The record's count never gets ahead of the parent.** The count goes on the record before the notice is offered, so a crash between the two leaves the notice to be offered again rather than forgotten. |

Each of `Inactivity-<Invariant>.cfg` runs one invariant against the change, and each `Inactivity<Assumption>-<Invariant>.cfg` turns one guard off. `Inactivity.cfg` runs all three together.

The spec does not model the drop of an unread notice when the child moves. That rule lives in the outbox (`isSuperseded`), and `test/unit/inactivity.test.ts` covers it.

### The turn notice, at 228c3d7

`TurnNotice.tla` came with the fix that makes one watcher function the record's status writer (issue [#481](https://github.com/elecnix/bellwether/issues/481)). A watcher that starts, or subscribes again, doesn't have a classifier state for a child yet, and seeds one from the record. Before the fix, the event handler and the snapshot reconcile wrote the status first, so a turn that ended in that window seeded a state that already read idle.

Its steps are the turn that ends and the one that starts, herdr's event to a subscribed watcher, the drop that loses the watcher's memory, the subscription with its snapshot, the write of an observed status, and the classifier pass. `Numbered` gives each turn a number, as herdr does for most panes, and `WriteFirst` restores main's order.

| Invariant | Calibration | This change | Verdict |
| --- | --- | --- | --- |
| `NoLostTurn` | Breaks on `EndTurn, Subscribe, Observe, Evaluate` with `WriteFirst` on and `Numbered` off | **Holds**, 167 distinct states, and 222 with `Numbered` on | **The parent hears of each turn end the record learns.** The watcher seeds the state from the record before it writes the status, so the pass sees the change from working. With `Numbered` on, `WriteFirst` holds as well, 229 states: a turn number the parent has not heard of tells it whatever the seed read. |
| `NoDoubleTell` | Holds on the spec as written | **Holds**, 167 states, and 222 with `Numbered` on | **The parent hears of one turn end once,** across a drop and a new subscription that reads the same turn again. |

`TurnNotice.cfg` runs `TypeOK` and both invariants together. Each `TurnNotice-<Invariant>.cfg` and `TurnNoticeNumbered-<Invariant>.cfg` runs one, and the calibrations are `TurnNoticeWriteFirst-NoLostTurn.cfg` and `TurnNoticeWriteFirstNumbered-NoLostTurn.cfg`. The spec leaves out a daemon that stops between the write and the pass, so `Drop` waits for the pass. Issue [#772](https://github.com/elecnix/bellwether/issues/772) adds that crash: the watcher offers the idle event before it writes the status. `test/integration/event-noise.test.ts` covers the two windows with a real watcher.

### The turn notice across a daemon crash, at 33e90f9

Issue [#772](https://github.com/elecnix/bellwether/issues/772) changes the order that the section above checks. A status the watcher learns waits in its memory, the pass offers the idle event named by its turn, and one record write follows. The outbox refuses an idle event for a turn it already took, so a daemon that stops between the offer and the write tells the turn once. A start the watcher reads raises an unnumbered pane's count to the outbox's last turn there, because the write that stop lost leaves the record's count a turn behind the outbox.

`DaemonCrash` replaces `Drop` and can happen at any step. `Evaluate` splits into `Offer` and `Write`. Beside `WriteFirst`, `NoDedupe` lets the outbox take a turn twice, and `NoCatchUp` leaves the count where the record put it.

For a pane herdr does not number, a turn that starts and ends entirely while the daemon is down leaves the same record and snapshot as the turn before it, so the parent never hears that turn end. The parent has the earlier idle and the child shows idle, so no reader takes the child for busy. So `NoLostTurn` covers each turn that a live watcher observed: a turn whose start it read, or the turn after the record's last write while the record shows the child working.

| Invariant | Calibration | This change | Verdict |
| --- | --- | --- | --- |
| `NoLostTurn` | Breaks on `EndTurn, Subscribe, Observe, Offer, Write` with `WriteFirst` on, and on `EndTurn, Subscribe, StartTurn, Observe, Offer, DaemonCrash, Subscribe, EndTurn, Observe, Offer, Write, Observe, Offer, Write` with `NoCatchUp` on | **Holds**, 505 distinct states, and 635 with `Numbered` on | **The parent hears of each turn end the live watcher observed,** across a daemon that stops between the offer and the write. |
| `NoDoubleTell` | Breaks on `EndTurn, Subscribe, Observe, Offer, DaemonCrash, Subscribe, Observe, Offer` with `NoDedupe` on, with `Numbered` on or off | **Holds**, 505 states, and 635 with `Numbered` on | **The parent hears of one turn end once.** The seed from the record spares the classifier a re-offer only after the write finished. The outbox's refusal is what tells a turn once. |

`TurnNotice.cfg` runs `TypeOK` and both invariants together. The calibrations are `TurnNoticeWriteFirst-NoLostTurn.cfg`, `TurnNoticeNoCatchUp-NoLostTurn.cfg`, `TurnNoticeNoDedupe-NoDoubleTell.cfg` and `TurnNoticeNoDedupeNumbered-NoDoubleTell.cfg`. With `Numbered` on, `WriteFirst` holds, 524 states. `test/integration/event-noise.test.ts` covers the crash, the start read after it, and a child given to another parent, with a real watcher.

### The stuck notice for one call, at 331d6dd

`StuckCall.tla` came with the change that reads a turn's activity from the harness's own record (issue [#693](https://github.com/elecnix/bellwether/issues/693)). A call that record shows open past the stuck threshold raises one `stuck` event, whatever herdr reports. Two hazards live in it. A call told before its id reaches the record is told again by the daemon that starts after a crash, and an age that keeps the quiet from before the call reports a call that started a moment ago.

The steps are time passing, a call that starts and one that returns, the stuck notice, the record catching up, the crash and the restart that reads the record back. A redraw of the screen is not a step, because it changes nothing the classifier reads. The spec sits beside `Inactivity.tla` and shares no variable with it: the two together passed the checker's 4 GB ceiling.

| Invariant | Calibration | This change | Verdict |
| --- | --- | --- | --- |
| `OneStuckPerCall` | Breaks in 397 states, on `StartCall, Tick, Tick, Stuck, Crash, Restart, Stuck`, with `StuckWriteAfterPublish` on | **Holds**, 2,108 distinct states | **One call is told once, across a restart.** The call's id goes on the record before the event is offered, so the daemon that starts again reads it back. |
| `StuckPastThreshold` | Breaks in 45 states, on `Tick, Tick, StartCall, Stuck`, with `IdleGapCounts` on | **Holds**, 2,108 states | **A stuck event speaks only for a call older than the threshold.** The age counts from the call's own start, so the quiet before a turn is never charged to its first call. |

`StuckCall.cfg` runs both invariants together. Each `StuckCall-<Invariant>.cfg` runs one, and the calibrations are `StuckCallStuckWriteAfterPublish-OneStuckPerCall.cfg` and `StuckCallIdleGapCounts-StuckPastThreshold.cfg`.

### The call's notice beside the inactivity steps, at 283ef80

`QuietCall.tla` composes the two specs above at small bounds, because the classifier's stuck branch also writes the inactivity fields when a step is due in the same pass, and a split spec cannot show that interleaving. When the stuck event for a call comes due together with an inactivity step, the classifier counts that step as spoken, so the stuck event stands for it. The watcher then writes the call's id and the spell's count on the record, each before the offer.

The bounds are one child, one threshold for both rules, two inactivity steps and one restart, with one call open for the whole stretch or two calls in sequence. A call returns only when the next one follows. Its result and the next call's start are activity, so the spell and its step counter start again, and the record keeps the id of the last call a stuck event named.

| Configuration | Invariant | Calibration | This change | Verdict |
| --- | --- | --- | --- | --- |
| One call | `OneNoticePerStep` | Breaks in 63 states, on `Tick, Tick, StuckPass, WriteTold, WriteNotices, Offer, InactivePass, WriteNotices, Offer`, with `StuckNoMark` on | **Holds**, 82 distinct states | **Each step of a quiet stretch gets one notice: a stuck event for the call or an inactive event, never both.** A stuck branch that left the step unmarked would let the next pass repeat the same step as an inactive event. |
| Two calls | `OneNoticePerStep` | Breaks in 121 states, on the same trace, with `StuckNoMark` on | **Holds**, 455 states | **The second call's spell counts its own steps.** The first spell's count does not hold back the second spell's notices, and neither spell tells a step twice. |
| Two calls | `OneStuckPerCall` | | **Holds**, 455 states | **Each call's stuck event goes out once**, across a restart between the record's writes. |
| Two calls | `EachCallTold`, under weak fairness of the passes, the writes and the restart | Fails in 389 states with `ToldByChild` on: the first call is told, `NextCall` opens the second, and its stuck event never comes | **Holds**, 455 states | **The first call's mark does not hold back the second call's stuck event**, because the mark is the call's id and not one per child. |

`QuietCall.cfg` runs both invariants for one call, and `QuietCall-OneNoticePerStep.cfg` runs one. The two-call configurations are `QuietCallTwoCalls-<Invariant>.cfg`, and the calibrations are `QuietCallStuckNoMark-OneNoticePerStep.cfg`, `QuietCallTwoCallsStuckNoMark-OneNoticePerStep.cfg` and `QuietCallTwoCallsToldByChild-EachCallTold.cfg`.

### A child judged on its own machine, at 363bdf59

`FarJudge.tla` covers the daemon on a child's machine that judges the child for a parent on another machine. The far daemon writes the `judging` announcement on the relay record before the outbox, and every other entry on the outbox before the record. It reads that record back after a restart, follows the pane again with no hello, and announces it once more under the same receipt. An entry's receipt comes from what it tells, so an entry appended again after a restart is the same entry. Entries cross in any order, and the parent takes a receipt once. The parent judges the child until it takes the `judging` entry, keeps telling turns up to the base turn that entry names, and keeps the highest base it took. It offers a far `idle` only for a turn newer than the one it told, and a far `stuck` only for a call other than the one it told.

The far judge follows the pane, not the adapter's connection, which opens and closes at will. When herdr refuses it, the far daemon appends a `released` entry under the record's epoch, then raises the epoch. The parent clears its far epoch on that entry and judges again, and it hears no far verdict from an epoch handed back or older than the one it took.

The main bounds are two calls, two turns, one far restart and one dropped link, with no refusal. The hand-back bounds are two turns, no call, one restart and one refusal, or one call and one turn. `EachTurnTold` runs with no call, because its fairness check at two calls passes the memory ceiling, and a call doesn't change who tells a turn.

| Property | Calibration | This change | Verdict |
| --- | --- | --- | --- |
| `OneJudge`: a live far child has a judge on one side, or a hand-back the parent has not taken | Breaks in 524 states with `SilentStop`, on `Follow, FirstWrite, SecondWrite, AdapterDown, Far`: the far side stops when the adapter's last connection closes, and the parent takes its announcement. Breaks in 145 states at the hand-back bounds | **Holds**, 1,981,932 states; 203,886 at the hand-back bounds, 451,628 with a call | **A child is never judged by neither side**, across the connection closing, a restart and a hand-back. |
| `OneStuckPerCall` | Breaks in 558,105 states with `FreshReceipts`, and in 46,036 with `FreshReceipts` and `ParentNoCheck` | **Holds**, 1,981,932 states, also with `ParentNoCheck` alone; 451,628 at the hand-back bounds | **A far restart never tells a call twice.** |
| `OneIdlePerTurn` | Breaks in 3,275 states, on `Follow, EndTurn, FirstWrite, SecondWrite, JudgeIdle, FirstWrite, ParentIdle, Far`, with `BothOffer` on | **Holds**, 1,981,932 states; 203,886 at the hand-back bounds | **One turn end yields one idle at the parent, from one source.** |
| `EachTurnTold`, under weak fairness of every step but the child's, the adapter's and the faults | Fails with `SilentStop`, `SeedAtFollow` and `StopAtJudging`, and at the hand-back bounds with `StrictEpoch`, where a far idle that crosses ahead of its announcement is dropped while the parent has stopped telling that turn. With `RecordBeforeEntry` it now holds, 12,750 states: the announcement a restart repeats names the record's told turn as its base, so the parent tells a turn whose entry was lost | **Holds**, 16,566 states; 203,886 at the hand-back bounds | **No turn goes untold**: the hand-over, the hand-back and a far restart leave none to neither side. |

Each `FarJudge-<Property>.cfg` runs one property at the main bounds, `FarJudgeHandBack-<Property>.cfg` and `FarJudgeHandBackCall-<Property>.cfg` at the hand-back bounds, and the calibrations are `FarJudge<Calibration>-<Property>.cfg`.

### A far child's dialogs and the end of its pane, at 1065982b

`FarJudge.tla` also covers issue [#762](https://github.com/elecnix/bellwether/issues/762), where the daemon on a child's machine tells the end of the child's pane as an `exit` entry and the parent's daemon holds no herdr subscription there. The pane ends once, at any time. The far daemon tells the end of a pane it announced, to a parent that takes ends, with the entry on the outbox before the record's `endTold`, and a daemon that starts again follows no pane whose end the record notes. The parent offers the end once, read from its record first, whether its own subscription or the far entry tells it. It drops that subscription once it holds a far epoch whose announcement covers the end and it has told every turn up to the announcement's base.

`MaxEnds` is 0 and `Ends` is FALSE in every configuration from before this change, so their state spaces and verdicts are the ones in the table above, unchanged. The configurations for the end set `Ends` to TRUE and `MaxEnds` to 1, with no call and two turns, because the default bounds with an end pass the 4G ceiling. Dialogs are not in the model: a `blocked` entry changes no record on the parent's side that another entry reads, and its receipt comes from the pane and herdr's number for the status.

| Property | Calibration | This change | Verdict |
| --- | --- | --- | --- |
| `OneEndPerPane` | Breaks in 85 states with `ParentNoEndCheck`: the parent offers the end each time it hears of it, and its own subscription and the far entry both tell it | **Holds**, 323,982 states | **A pane's end reaches the parent once**, across a far restart, a dropped link and the two sources. |
| `EndTold`, under weak fairness of every step but the child's, the adapter's and the faults | Breaks with `SilentEnd`, the far judge dropping a pane that ended with no entry, in a graph of 173,250 states, and with `RecordBeforeEntry`, which loses the entry across a restart, in 253,494 | **Holds**, 323,982 states | **A pane that ends after the parent dropped its subscription is still told.** |
| `EachTurnTold`, with ends | Breaks with `DropEarly`, where the parent drops its subscription when it takes the announcement, before it has told every turn up to the base | **Holds**, 323,982 states | **Dropping the subscription loses no turn.** A pane that ends before its last turn settles owes that turn no idle, as on one machine: the end speaks for it. |
| `OneJudge`, with ends | | **Holds**, 323,982 states | **A live child still has a judge on one side**, and a pane that ended needs none. |

`FarJudge-OneEndPerPane.cfg`, `FarJudge-EndTold.cfg`, `FarJudgeEnds-OneJudge.cfg` and `FarJudgeEnds-EachTurnTold.cfg` run the properties, and the calibrations are `FarJudgeParentNoEndCheck-OneEndPerPane.cfg`, `FarJudgeSilentEnd-EndTold.cfg`, `FarJudgeRecordBeforeEntry-EndTold.cfg` and `FarJudgeDropEarly-EachTurnTold.cfg`. `test/integration/far-judge.test.ts` covers the code.

A far daemon can also halt while ssh and its socket accept connections. `Hang` leaves the link up and the daemon silent, and `Resume` wakes it. Those actions exist only when `Outage` is TRUE, so every configuration from before this change keeps the state space and verdicts it had, with `Outage` FALSE. A holder with live far children there and no subscription says `unreachable` once, and says `reachable` once when the daemon answers. A wake stays impossible until that notice when the holder has a live far child, because a wake before the watcher's next look would leave the outage unsaid. `OutageTold` and `ReachableTold` carry the liveness, and `OneOutageNotice` and `NoNoticeWhileConnected` the safety. The notices are modelled, not the ping that detects the halt: three missed answers end the link, which is the `link` transition in this model. These outage rows speak for d7bc9bac, where the outage configurations were rerun.

| Property | Calibration | This change | Verdict |
| --- | --- | --- | --- |
| `OutageTold`, under weak fairness | Breaks in 1,656 states with `SilentOutage`, where the watcher says nothing when the daemon halts | **Holds**, 2,376 states | **A holder with a live far child hears that its machine is unobserved.** |
| `OneOutageNotice` | | **Holds**, 2,376 states | **One notice per outage**, not per child or per tick. |
| `NoNoticeWhileConnected` | | **Holds**, 2,376 states | **The current outage notice exists only while the daemon is halted**, and a wake clears it before the answers-again notice. |
| `ReachableTold`, under weak fairness | | **Holds**, 2,376 states | **The holder hears once when the machine answers again**, and the verdicts that waited arrive after it. |

`FarJudgeOutage.cfg` runs the two invariants and the two liveness properties with `Ends` and `MaxEnds` on and no call or turn, and `FarJudgeSilentOutage-OutageTold.cfg` is the calibration. `test/integration/far-judge.test.ts` stops a far daemon with `SIGSTOP` by its recorded pid, with its socket open, and checks one notice, one return notice, and one queued verdict.

### A peer link, at PEERLINK_COMMIT

`PeerLink.tla` came with `agent_peer`, which links two running sessions as peers with no parent or child step between (issue [#686](https://github.com/elecnix/bellwether/issues/686)). A link writes two peer books, the target's on the machine that runs it and then the caller's own, and each machine writes its book under a lock. Nothing orders two links of one pair that start at its two ends at once, one on each machine, and a message passes only when the target's book keeps the sender's token.

Two books, two links and the token each link would mint make up its state. Each link probes the target's book, which writes nothing, chooses a token from what it read, has the target's machine write it, and writes its own book last. Every writer keeps the smaller of the token it holds and the one it is offered.

| Invariant | Calibration | This change | Verdict |
| --- | --- | --- | --- |
| `Agree` | Breaks in 83 states, on `Probe, Choose, Probe, Choose, Ask, Ask, Own, Own`, with `NewestWins` on | **Holds**, 86 distinct states | **Two links that cross leave both books with one token.** A writer that kept the newest token would leave each side with the token its own link minted. |
| `KeepsToken` | Breaks in 13 states, on `Probe, Choose, Ask`, with `NoProbe` on | **Holds**, 18 states | **A link of a pair that has a token keeps it.** The probe reads the token the target keeps, and two books that agree get no write at all. |
| `Heals` | Breaks in 63 states with `NoProbe` on | **Holds**, 58 states | **A pair whose far book was lost gets the caller's token back**, so the caller's own book, and every message it already sent, stays right. |

`PeerLink.cfg` runs all three together from a pair with no link. Each `PeerLink-<Invariant>.cfg`, `PeerLinkLinked-KeepsToken.cfg` and `PeerLinkLost-Heals.cfg` runs one from the start it names, and the calibrations are `PeerLinkNewestWins-Agree.cfg`, `PeerLinkNoProbe-KeepsToken.cfg` and `PeerLinkNoProbe-Heals.cfg`. The spec leaves out the notice and the messages, which change no book; `test/integration/peer-link.test.ts` and `test/integration/peer-link-remote.test.ts` cover them.

### A request to link, at 0bcd990a

`PeerAsk.tla` came with the consent step of `agent_peer` (issue [#836](https://github.com/elecnix/bellwether/issues/836)). Either session of a pair can ask, so two requests can cross. A call on a session the caller neither holds nor is held by reserves the request on the caller's own book under its lock, then writes it into the target's book and tells the target once, and the reply comes back. The reply can be lost after the target's side was written, as a relay answer can, and the reservation stays. The target's accept writes its own side with a token. On this machine the asker's side follows in the same call. For a far asker the answer waits in the target machine's relay outbox, names the request it answers by its time, and only that request takes it. A decline stands on both sides for one window. After the window the asker's book keeps a waiting request through a grace, so a late acceptance made inside the window still finds it, and the asker's book can lose its copy.

| Invariant | Calibration | This change | Verdict |
| --- | --- | --- | --- |
| `TokenAfterConsent` | Breaks in 4 states, on `Reserve, Arrive`, with `NoConsent` on | **Holds**, 3,042 distinct states, and 13,053 with a book that loses its request | **A token exists only after both sessions agreed.** The link that `agent_peer` made at once before the step would write it at the ask. |
| `ConsentFirst` | Breaks in 7 states, on `Reserve, Arrive, Send`, with `NoConsent` on | **Holds**, 3,042 states | **A message from either session reaches the other only after both agreed**, because the receiving daemon checks the token its own book keeps. |
| `Agree` | Breaks in 57 states, on `Reserve, Arrive, LoseReply, Accept, Collect`, with `NoReserve` on; and in 1,001 states, on `Reserve, Arrive, Reply, Decline, Lapse, Reserve, Arrive, Reply, Collect, Accept, Lapse, Collect`, with `AnyRequest` on | **Holds**, 3,042 states far and 621 near | **Once no ask and no answer is in flight, both books agree on whether the pair is linked.** `NoReserve` is the first draft of the step, where the asker wrote its side only from a first reply: a reply lost after the target kept the request left the asker with nothing, so the target's acceptance was refused as an answer to no request. `AnyRequest` takes an answer for whichever request the book keeps, so a decline of an earlier request lands on a later one that the target then accepts. |
| `QuietAfterDecline` | Breaks in 240 states, on `Reserve, Arrive, Reply, LoseAsk, Reserve, Decline, Arrive`, with `NoTargetGate` on | **Holds**, 13,053 states far and 8,378 near, with a book that loses its request | **A target that declined reads no second request inside the window, even after the asker's book lost the decline**, because the target's side keeps the decline and refuses there. |

`PeerAsk.cfg` runs the four with a far target. Each `PeerAsk-<Invariant>.cfg` runs one, `PeerAskNear-Agree.cfg` and `PeerAskNearLost-QuietAfterDecline.cfg` run the target on the asker's machine, and `PeerAskLost-TokenAfterConsent.cfg` and `PeerAskLost-QuietAfterDecline.cfg` add a book that loses its request. The calibrations are `PeerAskNoConsent-TokenAfterConsent.cfg`, `PeerAskNoConsent-ConsentFirst.cfg`, `PeerAskNoReserve-Agree.cfg`, `PeerAskAnyRequest-Agree.cfg` and `PeerAskNoTargetGate-QuietAfterDecline.cfg`. `Agree` leaves out a book that loses its request, because a lost request leaves the target linked by design: the target's acceptance is refused, and the asker's next call heals the link from the target's token. The model takes the grace to outlast any answer in flight, which `wanted()` in `src/daemon/relay-links.ts` keeps true by holding the relay link open through it. The two crossing links of one pair stay in `PeerLink.tla`, which an accepted request then runs. `test/integration/peer-link.test.ts` and `test/integration/peer-link-remote.test.ts` cover the notices and the refusals.

### The schedule clock, at 0189130

`Schedule.tla` covers the clock over scheduled jobs that the daemon keeps (docs/design/scheduled-spawns.md, issues [#628](https://github.com/elecnix/bellwether/issues/628) and [#629](https://github.com/elecnix/bellwether/issues/629)). The due time, the lock, the pending mark, the spawn, the record, the id a tick message keeps, the hold that tells the owner and the pause a crash loop earns are a mutation, and two daemons meet during a hand-over and in the minute a restarted daemon catches up.

Before the child starts, the tick writes the pending mark. Only once the child runs does the record hold its `current`, and it clears the mark in that same write. A daemon that stops between the two leaves a live child under no record, and the mark is what closes that window: the next tick sees it and gives that child the record's name. Before a tick sends its message, the job keeps the message's id. A daemon that stops between the id and the message leaves an id naming nothing, which the next tick reads as nothing unread, so it sends; the reverse order would leave a message no id names, which the next tick would send beside. A hold that reaches its threshold writes the owner's notice under the streak's key before the tick records that it told the owner, so a crash between the two writes the same line, which the spool takes once.

One job, two daemons and three due times make up its state. The steps are the clock moving ahead of the record, the job reaching its end, a tick's begin and its read of the agent, the three writes of a spawn, the mark and the message of a delivery, herdr's refusal of that message, herdr listing a run it detected, the coalescing of an unread tick, a hold, the notice it writes, the pause of a crash loop, the adoption of an orphaned child, the clearing of a stale mark, and the record, plus a removal and a replace from a session or a person, which take no lock. A daemon can stop where it stands or start again, an agent can end, and its model can read the tick messages it holds.

| Invariant | Calibration | This change | Verdict |
| --- | --- | --- | --- |
| `OneLiveAgent` | Breaks in 2,884 states, on `Begin, WriteMark, Spawn, WriteCurrent, Crash, Begin, WriteMark, Spawn`, with `SpawnOnDoubt` on; in 2,704 states, on `Begin, WriteMark, Spawn, Crash, Begin, ClearMark, WriteMark, Spawn`, with `NoAdopt` on; in 4,836 states, on `Begin, WriteMark, Spawn, WriteCurrent, Crash, Begin, WriteMark, Replace, Spawn`, with `ReplaceClearsCurrent` on; and in 6,160 states, on `Begin, WriteMark, Spawn, Crash, Remove, Begin, Replace, WriteMark, Spawn`, with `RemoveClearsMark` on | **Holds**, 3,835,252 distinct states | **A tick spawns only when the read says the agent has ended, and it adopts the child a standing mark names rather than clearing that mark.** `SpawnOnDoubt` starts a child beside a live one. `NoAdopt` clears a mark while a live child runs beside it, then starts a second child, which is the crash window the mark exists for. A replace keeps both the agent `current` names and the mark, and a removal keeps the mark, because a replace can bring an ended job back. `RemoveClearsMark` is the first draft of `cron_remove` (issue [#630](https://github.com/elecnix/bellwether/issues/630)), which dropped the mark: a replace after it started a second child beside the one a crashed tick left. |
| `PendingBeforeSpawn` | Breaks in 10 states, on `Begin, Spawn`, with `SpawnEarly` on | **Holds**, 3,835,252 states | **The pending mark stands before the child starts.** A daemon that stops between the spawn and the record leaves the mark for the next tick, which is what finds the orphan instead of starting a copy. |
| `EndedNoSpawn` | Breaks in 142 states, on `Begin, WriteMark, End, Spawn`, with `IgnoreState` on | **Holds**, 3,835,252 states | **A tick reads the job's state inside its lock**, and a job that has ended doesn't start a child. |
| `PausedNoSpawn` | Breaks in 954 states, on `Begin, Pause, AdvanceClock, Begin, WriteMark, Spawn`, with `IgnoreState` on | **Holds**, 3,835,252 states | **A job a crash loop paused starts no child either**, while a person can still resume it. |
| `HoldKeepsCurrent` | Breaks in 1,311 states, on `Begin, WriteMark, Spawn, WriteCurrent, Crash, Begin, ActHold`, with `HoldMovesCurrent` on | **Holds**, 3,835,252 states | **A hold writes the evidence and the history and leaves `current` alone**, and so does a refused delivery. |
| `OneTickPerDue` | Breaks in 586 states, on `Begin, ActHold, Begin, Record, Pause`, with `NoLock` on | **Holds**, 3,835,252 states | **The job's lock serializes ticks across two daemons**, and a tick records every due time it stands for, so each due time gets one tick. |
| `OneUnreadTick` | Breaks in 32,345 states, on `Begin, WriteMark, Spawn, WriteCurrent, Record, AdvanceClock, Begin, MarkMessage, SendMessage, Crash, Begin, MarkMessage, SendMessage`, with `NoCoalesce` on; in 12,703 states, on `Begin, WriteMark, Spawn, WriteCurrent, Record, AdvanceClock, Begin, SendMessage, Crash, Begin, SendMessage`, with `SendFirst` on; and in 4,493 states, on `Begin, WriteMark, Spawn, WriteCurrent, Crash, Begin, MarkMessage, HerdrLists, RefuseMessage`, with `RefusalKeptUnread` on | **Holds**, 3,835,252 states | **An agent holds at most one unread tick message, with a crash allowed between the id the job keeps and the message it names, and a message herdr refused is never the job's unread tick.** `NoCoalesce` sends beside an unread message. `SendFirst` sends before the job keeps the id, so a daemon that stops between the two leaves a message no id names, and the next tick sends a second. `RefusalKeptUnread` is main before issue [#735](https://github.com/elecnix/bellwether/issues/735): a refusal kept as in doubt, which every later tick coalesced behind. |
| `OneHoldNotice` | Breaks in 92,985 states, on `Begin, ActHold, Record, AdvanceClock, Begin, ActHold, Record, AdvanceClock, Begin, ActHold, Notify, Crash, Begin, ActHold, Notify`, with `NoReceipt` on | **Holds**, 3,835,252 states | **The owner hears of one hold streak once.** The notice carries the streak's key, so the write a crashed daemon repeats is the same line rather than a second one. |
| `ToldAtThreshold` | Breaks in 226,706 states, on `Begin, WriteMark, Spawn, WriteCurrent, Crash, Begin, ActHold, Record, HerdrLists, AdvanceClock, Begin, ActHold, Record, AdvanceClock, Begin, MarkMessage, RefuseMessage, Record`, with `RefusalSkipsNotice` on | **Holds**, 3,835,252 states | **A streak that reaches `HoldNotice` holds, three here, tells the owner, whether its holds came from the read or from a refused delivery.** `RefusalSkipsNotice` is main before issue [#735](https://github.com/elecnix/bellwether/issues/735): the refusal returned before the streak's notice, so the third hold recorded without telling anyone. |
| `NoLossWhileStarting` | Breaks in 2,477 states, on `Begin, WriteMark, Spawn, WriteCurrent, Crash, Begin, MarkMessage, RefuseMessage`, with `RefuseBeforeListed` on | **Holds**, 3,835,252 states | **herdr's refusal takes only a run herdr has listed.** A send to a run still starting waits for `HerdrLists`. `RefuseBeforeListed` refuses before the listing, which loses a brief or a message sent right after a start. |

The state counts come from runs with two workers, and a calibration's count can differ by a few states from one run to the next. Each trace comes from a run with one worker, which finds the shortest.

`Schedule.cfg` runs all ten invariants together. Each `Schedule-<Invariant>.cfg` runs one, and the calibrations are `ScheduleNoLock-OneTickPerDue.cfg`, `ScheduleIgnoreState-EndedNoSpawn.cfg`, `ScheduleIgnoreState-PausedNoSpawn.cfg`, `ScheduleSpawnOnDoubt-OneLiveAgent.cfg`, `ScheduleSpawnEarly-PendingBeforeSpawn.cfg`, `ScheduleNoAdopt-OneLiveAgent.cfg`, `ScheduleHoldMovesCurrent-HoldKeepsCurrent.cfg`, `ScheduleNoCoalesce-OneUnreadTick.cfg`, `ScheduleSendFirst-OneUnreadTick.cfg`, `ScheduleRefusalKeptUnread-OneUnreadTick.cfg`, `ScheduleNoReceipt-OneHoldNotice.cfg`, `ScheduleRefusalSkipsNotice-ToldAtThreshold.cfg` and `ScheduleRefuseBeforeListed-NoLossWhileStarting.cfg`, `ScheduleReplaceClearsCurrent-OneLiveAgent.cfg` and `ScheduleRemoveClearsMark-OneLiveAgent.cfg`. The spec leaves out the words of a tick message and the stop after a job's end, which `JobStop.tla` covers.

The model's `Spawn` needs `current \notin live`, and `askHerdr` in `src/core/schedule-tick.ts` reads that proof from herdr. A session missing from every pane counts only beside the record's own pane: herdr has dropped the pane, or `pane.process_info` shows the shell in its foreground. An agent in that pane counts as live when herdr leaves its session out, and one under another session holds. So a harness that keeps its own store, or a child after `/clear`, never takes the `SpawnOnDoubt` path. A pane where herdr detects no agent while a program holds it goes to delivery, and herdr's refusal there is `RefuseMessage`. The table above speaks for 5a0d7aa, and for ae327efe, where every configuration gave the same verdict.

#### A group of jobs, at ae327efe

With `Group` set, the spec leaves the single job behind and runs two jobs of one session that share one agent, one lock and one `current` (issue [#809](https://github.com/elecnix/bellwether/issues/809)). Both fall due together. Each takes the lock, adopts or clears what a stopped tick left, reads the agent, writes its mark, spawns and records, and a daemon can stop at any of those steps.

| Invariant | Calibration | This change | Verdict |
| --- | --- | --- | --- |
| `GroupOneLive` | Breaks in 140 states, on `GAgentEnds, GBegin, GBegin, GRead, GRead, GWriteMark, GSpawn, GWriteMark, GSpawn`, with `NoGroupLock` on | **Holds**, 144 distinct states | **A group has at most one live agent, and starts one only after one ended.** Without the group's lock, two jobs that fall due together each read the agent as ended, and each starts a replacement. |

`Schedule-GroupOneLive.cfg` checks it, and `ScheduleNoGroupLock-GroupOneLive.cfg` is the calibration. Every other `Schedule` configuration sets `Group` to false.

### The stop after a job's end, at 5b529df

`JobStop.tla` covers the stop an hour after a scheduled job's until (docs/design/scheduled-spawns.md, issue [#631](https://github.com/elecnix/bellwether/issues/631)). During a hand-over, either of two daemons may take the same job's stop.

Each pass takes the job's lock, checks the agent, acts, sends the owner's notice and then records the outcome. The act calls `agent_stop` without force, which refuses an agent in a turn, so a turn that started after the check leaves the agent running. Its receipt comes from the job's end, so a daemon that stops between the notice and the record writes the same line again, which the spool takes once. A replace takes the same lock, so it never brings the job back between the check and the act.

One job, two daemons and one agent make up its state. The steps are the stop's begin, check, act, notice and record, a turn that starts, changes the work and ends, an agent that exits on its own, a replace, the job ending again at a later until, and a daemon that stops where it stands or starts again.

| Invariant | Calibration | This change | Verdict |
| --- | --- | --- | --- |
| `NoTurnCut` | Breaks in 109 states, on `Begin, Check, TurnStarts, Act`, with `Force` on | **Holds**, 6,652 distinct states | **The stop never closes an agent in the middle of a turn.** `Force` calls `agent_stop` with force, which closes the agent whatever its status. |
| `ProofsHonored` | Breaks in 76 states, on `Begin, Check, Act`, with `NoProofs` on | **Holds**, 6,652 states | **The stop never closes an agent whose work its check read as unfinished.** When a turn starts and ends between the check and the act, a closed agent can leave work behind. Retirement's own proofs in `src/core/retire.ts` then keep that worktree, as after a person's `agent_stop`. |
| `ReplaceCancelsStop` | Breaks in 138 states, on `Begin, Check, Replace, Act`, with `NoLock` on | **Holds**, 6,652 states | **A replace waits for the job's lock**, so the stop never closes the agent of a job a replace made active. |
| `OneStopNotice` | Breaks in 1,590 states, on `Begin, Check, Act, Notify, Crash, Begin, Check, Act, Notify`, with `NoReceipt` on | **Holds**, 6,652 states | **The owner hears of one stop once**, with a crash allowed between the notice and the record. |
| `SettledTold` | Breaks in 99 states, on `Begin, Check, Act, Record`, with `RecordFirst` on | **Holds**, 6,652 states | **A settled stop told the owner, whichever way it went.** A record written first leaves a settled stop with no notice when the daemon stops before the notice. |

`JobStop.cfg` runs all five invariants together. Each `JobStop-<Invariant>.cfg` runs one, and the calibrations are `JobStopForce-NoTurnCut.cfg`, `JobStopNoProofs-ProofsHonored.cfg`, `JobStopNoLock-ReplaceCancelsStop.cfg`, `JobStopNoReceipt-OneStopNotice.cfg` and `JobStopRecordFirst-SettledTold.cfg`. The spec leaves out the end at the until and the last message, whose id the tick's `OneUnreadTick` already covers, and the owner's retirement, which ends the jobs and leaves the agent to the retirement's `children` answer. The table above speaks for 5b529df.

### A child's event to its parent, before its release

A child's report reached a Claude Code parent twice, about a minute apart, with one receipt (issue [#77](https://github.com/elecnix/bellwether/issues/77)). The parent's transcript held the same channel notification twice, and nothing in the second copy differed from the first. The watcher offered the entry once. The daemon then handed the adapter that entry again: `publish` gives the adapter every entry the outbox still calls unread, and a publish the daemon wrote before it read the receipt reaches the adapter after it. The adapter keeps its own view of what the parent has not seen, and the channel resends what that view holds once the parent's pane reads idle. A publish that crossed the receipt put the settled entry back in the view, and the resend sent it a second time.

`ParentEvent.tla` came with the fix, because the defect is the interleaving of two messages on one socket: the publish the daemon writes, and the receipt the adapter writes. The steps are the daemon's publish, the adapter reading it, the push into the harness, the model taking the copy, the receipt, the daemon reading it, the idle pane, the resend, and the hello replay of a new adapter process. The fix is the adapter's settled set: a receipt it settled never comes back into its view.

| Invariant | Calibration | This change | Verdict |
| --- | --- | --- | --- |
| `EventEnteredOnce` | Breaks on `Publish, Publish, ReadPublish, Take, ReadPublish, Idle, Resend, Take` with `SettleIgnored` on and `ReplayAllowed` off, and on `Replay, Take, Replay, Take` with `SettleIgnored` on | **Holds**, 21 distinct states | **A settled receipt never brings its entry back.** Both paths into the adapter's view, the crossing publish and the hello replay, refuse an entry whose receipt the adapter settled, so the resend at idle finds nothing to send. |

`ParentEvent-EventEnteredOnce.cfg` runs the invariant against the change, `ParentEvent.cfg` runs it beside `TypeOK`, and the calibrations are `ParentEventNoSettle-EventEnteredOnce.cfg`, `ParentEventCrossing-EventEnteredOnce.cfg` and `ParentEventReplayQueued-EventEnteredOnce.cfg`. `ReplayAllowed` off leaves the crossing publish as the only path into the view, which is what makes the second trace the recurrence itself. The spec leaves out the child's own turn, the outbox's supersede rule and the roster line; `test/integration/report-once.test.ts` covers the first two from the channel server's side.

`QueuedCopySurvivesRestart` stands for the window `Watch.tla` calls `RestartWhileQueued`: a copy the harness still queues when the adapter process ends, and the hello replay that pushes it again because no delivery line reached the transcript yet. `ParentEventReplayQueued-EventEnteredOnce` shows it breaking `EventEnteredOnce` with the fix in place, which is the window this change does not close and `Watch.tla` already names.

### A workflow, before its code

`Workflow.tla` came with the design of workflows ([docs/design/workflows.md](../docs/design/workflows.md), issue [#715](https://github.com/elecnix/bellwether/issues/715)), before any code under `src/`. A workflow's script runs in a runner process, and the daemon writes everything the script causes: the journal, the steps, the budget and the end. The journal's three writes for one dispatch, the settle before the reply, a runner that stops and replays the script, and a daemon that stops between any two writes are a mutation.

One workflow with three calls makes up its state, and the second call reads the workflow's inbox. Each step call has two places, and three step ids, two daemon handlers, a budget of two steps, two at once and one tick of wall time bound it, with at most one stop of the runner or the daemon, or two in the deep run. The steps are the runner's request, a handler's read and mark of the journal under the workflow's lock, the spawn with its checks of the budget and the owner's standing, the journal's record of the step, the step's report or exit, the settle, the reply, the next attempt, a hint, the owner's loss of standing, the owner's retirement, the stop, the end, its notice in the owner's spool and the record that says so, and the event's delivery.

Issue [#716](https://github.com/elecnix/bellwether/issues/716) adds the owner's retirement, `OwnerRetires`. A retirement that names `workflows: 'stop'` stops a running workflow through the path `workflow_stop` takes. Without that disposition, the daemon refuses the retirement until the workflow has ended. The spec picks one of the two at each retirement.

| Invariant | Calibration | This change | Verdict |
| --- | --- | --- | --- |
| `DispatchOnce` | Breaks in 16,504 states, on `Issue, Begin, Spawn, DaemonCrash, DaemonStart, RunnerStart, Issue, Begin, Spawn`, with `SpawnBeforeJournal` on; and in 9,591 states, on `Issue, Begin, RunnerCrash, RunnerStart, Issue, Begin, Spawn, Spawn`, with `NoLock` on | **Holds**, 2,210,516 distinct states by default (11,040,537 generated), and 10,754,956 in the deep run | **The journal marks a place before its step starts, and one lock serves the workflow's requests.** A step started first leaves nothing for the next daemon to find, and two requests for one call from an old runner and a new one each start a step without the lock. |
| `SettledNeverDispatched` | Breaks in 32,716 states, on `Issue, Begin, Spawn, Record, Report, Reply, DaemonCrash, DaemonStart, Retry, Spawn`, with `ReplyBeforeSettle` on | **Holds**, 2,210,516 states, and 10,754,956 in the deep run | **The settle reaches the journal before the runner hears the result and before the step retires.** A reply first leaves a retired step and no settle, which the next daemon reads as a step that failed, and starts again. |
| `ReplayDeterminism` | Breaks in 12,676 states, on `Issue, Issue, Reply, RunnerCrash, RunnerStart, Issue, Issue, HintArrives, Reply`, with `HintLive` on; and in 294,251 states, on `Issue, Begin, Spawn, Record, Report, Reply, DaemonCrash, DaemonStart, Retry, RunnerStart, Issue, Tick, Spawn, Reply`, with `ReplyBeforeSettle` on | **Holds**, 2,210,516 states, and 10,754,956 in the deep run | **A replay gives each call the answer the script first had.** An inbox read answered from the inbox as it stands gives a replay a hint the first run never saw. |
| `StepsHeld` | Breaks in 206 states, on `Issue, Begin, Spawn, RunnerCrash`, with `RunnerHolds` on | **Holds**, 2,210,516 states, and 10,754,956 in the deep run | **The workflow's record holds the steps, not the runner.** |
| `EndedNoLiveStep` | Breaks in 1,701 states, on `Issue, Begin, Spawn, Record, StopWorkflow, EndWorkflow`, with `EndBeforeStop` on | **Holds**, 2,210,516 states, and 10,754,956 in the deep run | **A workflow ends only once no step runs and no dispatch is part way.** |
| `WithinBudget` | Breaks in 1,846 states, on `Issue, Begin, RunnerCrash, Tick, RunnerStart, Spawn`, with `BudgetInRunner` on | **Holds**, 2,210,516 states, and 10,754,956 in the deep run | **The daemon counts the budget from the workflow's start, in the step that writes the child record.** A runner's count and clock start again with each runner. |
| `NoActBeyondOwner` | Breaks in 229 states, on `Issue, Begin, OwnerLoses, Spawn`, with `AuthorityAtStart` on | **Holds**, 2,210,516 states, and 10,754,956 in the deep run | **Each dispatch reads the owner's standing as it is then.** |
| `EndEventOnce` | Breaks in 1,033 states, on `StopWorkflow, EndWorkflow, DaemonCrash, DaemonStart, EndWorkflow`, with `SendBeforeRecord` on; and in 2,032 states, on `StopWorkflow, EndWorkflow, SpoolNotice, DeliverEnd, SpoolNotice, MarkNoticed`, with `NoReceipt` on | **Holds**, 2,210,516 states, and 10,754,956 in the deep run | **The daemon writes the end to the store before its notice, and writes the notice to the owner's spool under a receipt named for the workflow.** A crash drops a push made before the write, and the next daemon pushes it again. A notice written again without the receipt gives the owner two events. |
| `NoWorkflowOfRetiredOwner` | Breaks in 9 states, on `OwnerRetires`, with `RetireIgnoresWorkflows` on | **Holds**, 2,210,516 states, and 10,754,956 in the deep run | **The owner's retirement stops its running workflow or waits for its end.** A retirement that ignores the workflow leaves it running, its runner still starts steps, and nobody hears of its end. |

`Workflow.cfg` runs all nine invariants together with at most one stop of the runner or the daemon, 2,210,516 distinct states, inside `check.sh`'s 4G ceiling, like every config `run-all.sh` runs by default. Each `Workflow-<Invariant>.cfg` uses the same bounds. The calibrations keep two stops, and each breaks in a small space.

The default run gives up the second stop, so it never sees two crashes of the runner, two stops of the daemon, or one after the other.

`Workflow-Deep.cfg` keeps two stops and checks all nine invariants together. An earlier run of it needed about 8 GB, so its first line declares `\* memory: 12G.`, and `run-all.sh` skips it unless asked for it by name, as in `./run-all.sh Workflow-Deep.cfg`, run alone in a `bw-tier` slot. On 2026-12-10, with `SpoolNotice` and `MarkNoticed`, no invariant failed over 10,754,956 distinct states, in five minutes, at a peak of 3.5 GB.

Each `Workflow-<Invariant>.cfg` runs one, and the calibrations are `WorkflowSpawnBeforeJournal-DispatchOnce.cfg`, `WorkflowNoLock-DispatchOnce.cfg`, `WorkflowReplyBeforeSettle-SettledNeverDispatched.cfg`, `WorkflowReplyBeforeSettle-ReplayDeterminism.cfg`, `WorkflowHintLive-ReplayDeterminism.cfg`, `WorkflowRunnerHolds-StepsHeld.cfg`, `WorkflowEndBeforeStop-EndedNoLiveStep.cfg`, `WorkflowBudgetInRunner-WithinBudget.cfg`, `WorkflowAuthorityAtStart-NoActBeyondOwner.cfg`, `WorkflowSendBeforeRecord-EndEventOnce.cfg`, `WorkflowNoReceipt-EndEventOnce.cfg` and `WorkflowRetireIgnoresWorkflows-NoWorkflowOfRetiredOwner.cfg`. The counts speak for `Workflow.tla` with `SpoolNotice` and `MarkNoticed`, the commit on `feat-716-workflow-engine` that adds them.

The spec leaves out steps on another machine and a step's worktree, which [#717](https://github.com/elecnix/bellwether/issues/717) adds, a result's schema and the hash of an edited script, which [#718](https://github.com/elecnix/bellwether/issues/718) adds, and the owner's move and freeing, which refuse or stop the workflow before any of these steps.

### A workflow that starts during its owner's departure

`WorkflowDeparture.tla` came with issue [#717](https://github.com/elecnix/bellwether/issues/717). A retirement or a stop of a session that owns workflows lists them, stops each, and writes the retirement afterwards, so a call from the session can reach `workflow_start` between the list and the write. `Workflow.tla` holds one workflow that already runs, so it cannot show a workflow that did not exist at the check.

The new spec holds the owner's departure in four acts and one start. `Depart` lists the workflows and marks the owner in the same step, `Sweep` stops them, `Record` writes the retirement and releases the mark, and `Refuse` ends a departure that another check refused. `Release` clears the mark when the parent's stop never reached the write, and `Expire` ends it at the bound the parent sends, which is what a parent that stopped leaves. `StartLate` is the call that arrives between any two of them.

| Invariant | Calibration | This change | Verdict |
| --- | --- | --- | --- |
| `NoLateWorkflow` | Breaks in 21 states, on `Depart, Sweep, StartLate, Record`, with `NoHold` on | **Holds**, 120 distinct states | **The mark stands from the check to the write.** A departure that takes none lets a start land after the sweep, and the retirement lands over a workflow that runs. |
| `HoldOnlyInDeparture` | No calibration: it keeps the mark from standing outside a departure | **Holds**, 120 distinct states | **The write, the refusal, the release or the lapse ends the mark.** |
| `HoldWithinBound` | Breaks in 22 states, on `Depart, Tick, Tick, Tick`, with `NoRelease`, `NoEnd` and `NoExpire` on | **Holds**, 120 distinct states | **A mark never passes the bound its parent sends.** Without a release and without the bound, a parent that stopped leaves the owner marked for good. |

`WorkflowDeparture.cfg` runs all three invariants together, `WorkflowDeparture-NoLateWorkflow.cfg` runs the first alone, and the calibrations are `WorkflowDepartureNoHold-NoLateWorkflow.cfg` and `WorkflowDepartureNoRelease-HoldWithinBound.cfg`. The counts speak for commit `65021e39`. `HoldWithinBound` checks the bound as a state invariant; `everystate` reads invariants and not weak fairness, so the liveness half is not a separate check.

The far check of `agent_stop` runs these acts on two machines. The far daemon's `check` marks the owner with the bound the parent sends, its `stop` lists again and stops, and the parent's `release` clears a mark whose stop never reached the write. The state rows above cover both, and `Workflow.tla` keeps the workflow that already runs.

### A depth grant across machines

Issue [#610](https://github.com/elecnix/bellwether/issues/610) lets a parent grant depth to a child that runs on another machine. The parent's daemon keeps the child's record, and the daemon on the child's machine keeps the ceiling the child's next spawn reads, on the child session's own record there. A grant writes both over a relay link that can lose a message either way, and the parent's daemon can stop between any two steps. `DepthRelay.tla` models two grants, the second lower than the first, so a write out of order is one that would lower the ceiling, and a hello that brings the ceiling the spawn put in the environment.

The order the code follows is the order `depth.ts` writes: `farDepthSaved` puts the grant on the child record, `relay-depth` sends it, `acceptFarDepth` keeps the larger ceiling once per request id, and the answer records the grant through `settle` before `farDepthAnswered` drops the saved grant. The service sends each saved grant again when the link comes up.

| Invariant | Calibration | This change | Verdict |
| --- | --- | --- | --- |
| `PendingBeforeFarWrite` | Breaks in 35 states, on `Grant, FarRecord, FarWrite`, with `SendFirst` on | **Holds**, 710,560 distinct states | **The parent saves the grant before it sends it.** While the parent holds the child, every ceiling the far machine holds is recorded at the parent or still saved there, so a crash never leaves a raise the parent doesn't know of. |
| `PendingBeforeFarWrite` | Breaks in 5 states, on `SelfRaise`, with `RaiseUnfreed` on | **Holds**, 710,560 distinct states | **Only a freed session raises its own ceiling.** A session whose parent still holds it can't raise its ceiling past what that parent knows of. |
| `NeverLowers` | Breaks in 378 states, on `Grant, Send, FarRecord, Free, SelfRaise, FarWrite`, with `NoMax` on | **Holds**, 710,560 distinct states | **The far write keeps the larger ceiling.** A grant that arrives late, even after the freeing and a raise of the freed session's own, never takes a level back. |
| `NeverLowers` | Breaks in 155 states, on `Grant, Send, FarRecord, FarWrite, Free`, with `FreeOverwrites` on | **Holds**, 710,560 distinct states | **The freeing keeps the larger ceiling.** When the far machine applies a grant before the parent's record shows it, the freeing doesn't lower the ceiling. |
| `GrantHolds` | Breaks in 357 states, on `Grant, Send, FarRecord, FarWrite, Settle, Hello`, with `HelloLowers` on | **Holds**, 710,560 distinct states | **A hello keeps the larger of its environment's ceiling and the record's.** The parent never records a grant the far machine doesn't hold. |
| `ForwardOnce` | Breaks in 311 states, on `MarkForwarded, Enqueue, RefuseHere, SettleForward, SettleForward`, with `SettleAgain` on | **Holds**, 710,560 distinct states | **The child's daemon settles a request only while its state says forwarded.** The grandchild hears one answer, however often the daemon reads its relay record again. |
| `ForwardWithinFar` | Breaks in 1,233 states, on `MarkForwarded, Enqueue, Deliver, Grant, Send, FarRecord, SettleForward`, with `NoMin` on | **Holds**, 710,560 distinct states | **A forwarded grant takes the smaller of the ceiling asked for and the child's own.** Even when the parent grants fewer levels than its grandchild asked for, that grandchild stays within the child's ceiling, which the top of the tree bounds. |
| `RefusalKept` | Breaks in 641 states, on `MarkForwarded, Enqueue, Deliver, Refuse, SendRefusal, Drop`, with `ForgetRefusal` on | **Holds**, 710,560 distinct states | **The parent keeps its refusal saved until the child's machine answers.** A refusal the link loses goes again, as a grant does. |
| `ForwardAgrees` | Breaks in 1,233 states, on `MarkForwarded, Enqueue, Deliver, Grant, Send, FarRecord, SettleForward`, with `NoGrantCap` on | **Holds**, 710,560 distinct states | **The grandchild hears what its grandparent decided.** It gets a grant only when the parent granted, and a refusal only when the parent refused or never took the forward. A stop after the far machine records a grant and before it raises the child's ceiling leaves that ceiling low, so the settle caps the grandchild at the larger of it and the grant's. |
| `AnswerFindsRequest` | Breaks in 19 states, on `Enqueue, Deliver`, with `EnqueueFirst` on | **Holds**, 710,560 distinct states | **The child's daemon marks the request forwarded before it writes the outbox entry.** An answer always finds the request it settles. A stop between the two steps leaves a forwarded request that nobody asked about, and the next start writes the entry again under the same id. |
| `CoveredGranted` | Breaks in 1,388 states, on `Grant, Send, FarRecord, FarWrite, Settle, Forward2, Refuse2, SettleForward2`, with `NoCover` on | **Holds**, 710,560 distinct states | **The parent grants a forward whose ceiling the child already holds.** A second grandchild's request that an earlier grant covers settles granted, and its grant still crosses, because that grandchild waits for it on the child's machine. |

Issue [#796](https://github.com/elecnix/bellwether/issues/796) adds the freeing, which copies the larger ceiling onto the session's own record and stops the parent's grants, and the freed session's raise of its own ceiling. These rows speak for commit 920cf08b. `DepthRelay.cfg` runs the three invariants together, `DepthRelay-PendingBeforeFarWrite.cfg`, `DepthRelay-NeverLowers.cfg` and `DepthRelay-GrantHolds.cfg` run each one, and the calibrations are `DepthRelaySendFirst-PendingBeforeFarWrite.cfg`, `DepthRelayRaiseUnfreed-PendingBeforeFarWrite.cfg`, `DepthRelayNoMax-NeverLowers.cfg`, `DepthRelayFreeOverwrites-NeverLowers.cfg` and `DepthRelayHelloLowers-GrantHolds.cfg`.

Issue [#843](https://github.com/elecnix/bellwether/issues/843) adds a far child's forward of its own child's request. The child's daemon marks the grandchild's request forwarded and puts the upstream request in its relay outbox. The parent's daemon records it once and grants it as `F`, or refuses it and saves the refusal before it sends it. From its relay record, the child's daemon settles the grandchild's request once. An older parent daemon that can't take the forward never sees it, and the child's machine refuses it there. `depth.ts` follows the same order: `forwardAfar` writes the outbox entry, `farRefusal` saves the refusal in `depthFarGrants` before `relay-depth` sends it, and `settleFarForwards` settles only a request whose state is still `forwarded`. Every row in this section speaks for commit d94625e1, and the counts in the older rows grew with the forward's states. `DepthRelay-ForwardOnce.cfg`, `DepthRelay-ForwardWithinFar.cfg`, `DepthRelay-ForwardAgrees.cfg` and `DepthRelay-RefusalKept.cfg` run each new one, and the new calibrations are `DepthRelaySettleAgain-ForwardOnce.cfg`, `DepthRelayNoMin-ForwardWithinFar.cfg` and `DepthRelayForgetRefusal-RefusalKept.cfg`.

A review of the forward found three more orders. The model splits the forward into `MarkForwarded` and `Enqueue`, and the far write into `FarRecord` and `FarWrite`, so a stop can fall between each pair. It adds a second grandchild, whose request asks for a ceiling that the first grant already gives the child. In `depth.ts`, `forwardAfar` marks the request with `forwardedAs` before it calls the outbox, and `settleFarForwards` with `resend` writes the entry again at the daemon's start. `settleFarForwards` caps the grant at the larger of the session's ceiling and `grantedCeiling`, and `grantDepth` settles a forward that the child's ceiling covers as granted. `DepthRelay.cfg` runs all nine invariants. `DepthRelay-AnswerFindsRequest.cfg` and `DepthRelay-CoveredGranted.cfg` run the two new ones, and the calibrations are `DepthRelayEnqueueFirst-AnswerFindsRequest.cfg`, `DepthRelayNoCover-CoveredGranted.cfg` and `DepthRelayNoGrantCap-ForwardAgrees.cfg`.

### An adopted child's source pane, at this change

Issue [#858](https://github.com/elecnix/bellwether/issues/858) lets `agent_teleport` close the source pane of a child Bellwether adopted, behind the checks in `src/core/adopted-pane.ts`, and closes that pane alone rather than the tab its adoption recorded. The change adds no step to either model. `Crossing.tla` already closes only from the verified copy (`CClose`), and inside `CClose` a pane close and a tab close end the child's run on the source in the same step, so no interleaving changes. On `teleportRequest`, `close_adopted` enters the one write that records a request, as `acceptLoss` does, and the crossing reads it once, so `DeferredTeleport.tla` keeps its steps and its five invariants. Every row below speaks for commit `0d81546d`, run with `./run-all.sh` through `./check.sh`.

| Model | Invariant | This change | Verdict |
| --- | --- | --- | --- |
| `Crossing.tla` | `CopyAccounted` | **Holds**, 147 distinct states | **The copy's account is unchanged.** A crossing that closes the adopted pane alone leaves the same files on the destination as one that closes a tab. |
| `Crossing.tla` | `LeftPlaceRecorded` | **Holds**, 147 distinct states | **The departure is recorded in the write that removes the mark.** Which pane or tab the close ended does not change that write. |
| `Crossing.tla` | `RecordNeverStranded` | **Holds**, 147 distinct states | **A failed start still leaves the record and the resume that brings the child back.** A start that fails after the adopted pane closed restores the child on the source in a new tab, as before. |
| `Crossing.tla` | `SessionOnePlace` | **Breaks**, 63 distinct states, on `CStart, CWatchStop, CImport, CListFiles, CVerify, CClose, CStopCheck, CPoint, CResCheck, COpen, CLaunch, OtherResume` | **Code wrong, narrowly, as before.** A person resuming the session by hand between the close and the start at the destination still makes two copies. Closing the adopted pane alone changes neither the step nor the window. |
| `Crossing.tla` | `WatchOnePlace` | **Holds**, 147 distinct states | **The watch starts where the record points once no mark and no lock remain.** The pane close leaves that order as it was. |
| `DeferredTeleport.tla` | `NoTwoOwners` | **Holds**, 15 distinct states | **One request, one waiter.** The `close_adopted` flag rides the request the one waiter serves and changes no owner. |
| `DeferredTeleport.tla` | `NeverStranded` | **Holds**, 15 distinct states | **The take is what a cancel cannot reach.** The flag is read by the crossing that took the request, never by a waiter. |
| `DeferredTeleport.tla` | `CancelledNeverMoves` | **Holds**, 15 distinct states | **The guard reads the record when the wait ends.** A cancelled request with the flag moves nothing. |
| `DeferredTeleport.tla` | `TurnBeforeMove` | **Holds**, 15 distinct states | **The trigger is herdr's event.** The flag changes nothing about when the wait ends. |
| `DeferredTeleport.tla` | `ToldOnce` | **Holds**, 15 distinct states | **One machine tells the parent.** The flag adds nothing to the record the parent reads once. |

`Crossing.cfg` and each `Crossing-<Invariant>.cfg` run the five Crossing rows, and `DeferredTeleport.cfg` and each `DeferredTeleport-<Invariant>.cfg` run the five DeferredTeleport rows.

### A child restarting itself from another machine

Issue [#880](https://github.com/elecnix/bellwether/issues/880) lets a child on another machine restart itself through its parent's daemon. The daemon on the child's machine holds no registry, so it keeps the request in the relay outbox as a relay report that names `restart`, and the parent's daemon records it on the child's record. `FarSelfRestart.tla` models the entry and its acknowledgement, the request's receipt, a second delivery of the same receipt, the wait on the far pane, and the parent's daemon stopping during the wait or the act.

The parent's record keeps the receipt it took, so a request delivered twice is answered from the record and records nothing. `Dedupe` turns that off: a second delivery after the restart ran records a new request and a second restart, and `OneRestart` breaks. `WaitForTurn` turns off the wait for herdr's report that the turn ended, and `RestartWaitsTurn` breaks. A daemon that stops during the wait leaves the request waiting for the next service, which arms it again; a daemon that stops during the act ends it as stalled, so nothing restarts twice. The outbox entry carries no report text the parent reads as data; it is a request field like `teleport`, and the model needs no change for the other specs.

| Invariant | Calibration | This change | Verdict |
| --- | --- | --- | --- |
| `OneRestart` | Breaks in 70 states, on `Ask, Deliver, TurnEnds, Take, Run, AgainDelivered, Take, Run`, with `Dedupe` off | **Holds**, 60 distinct states | **The receipt ends the request once.** A duplicate delivery after the restart is answered from the record; without the receipt it records a second request and runs a second restart. |
| `RestartWaitsTurn` | Breaks in 37 states, on `Ask, Deliver, Take, Run`, with `WaitForTurn` off | **Holds**, 60 distinct states | **The act reads the turn it waits on.** A bound that fires without the turn cuts it short. |
| `NeverLost` | No calibration | **Holds**, 60 distinct states | **The outbox and the record cover every request.** The entry leaves the outbox only when the record takes it or the receipt is already there. |
| `AnsweredRan` | No calibration | **Holds**, 60 distinct states | **The record answers what ran.** A record that says answered follows one restart (issue #880, commit 54e91681). |

`FarSelfRestart.cfg` runs the four invariants together, and each `FarSelfRestart-<Invariant>.cfg` runs one alone. The calibrations are `FarSelfRestartNoDedupe-OneRestart.cfg` and `FarSelfRestartNoWait-RestartWaitsTurn.cfg`, each run through `model/check.sh`.

Issue [#883](https://github.com/elecnix/bellwether/issues/883) sends the bare harness model the child's last launch named with the `relay-restart` request and the answer, and records it in the write that already records the restart. It alters no interleaving: the field travels inside the same request and answer, changes nothing until the act starts the harness, and no variable or transition of `FarSelfRestart.tla` or `Lifecycle.tla` changes.


### Launch arguments on a restart

Issue [#884](https://github.com/elecnix/bellwether/issues/884) lets a restart add arguments to a session's launch line and remove flags from it, and keeps the plan on the record so every later restart and resume launches the same line. `LaunchArgs.tla` models the plan, one flag, and a request from the session itself, its parent or another session. Bellwether doesn't judge what the flag allows, so every request waits only on the session's turn: the operator's card that a self-restart once waited on, and the parent's own line that once limited what it could give, are gone. `ForgetPlan` makes a restart launch without what the plan added, and `GateSelf` holds a self-restart's add before its turn, as the card did.

The verdicts speak for the change on top of commit `15b8807a`.

| Invariant | Calibration | This change | Verdict |
| --- | --- | --- | --- |
| `PlanSurvives` | Breaks in 4 states on `AskAdd("self"), Take, RunAdd`, with `ForgetPlan` on | **Holds**, 54 distinct states | **Every restart and resume launches the plan's line.** A restart that rebuilt the line without the caller's arguments, as Bellwether did before issue #884, drops what the plan added. |
| `AnsweredRan` | No calibration | **Holds**, 54 distinct states | **The record answers what ran.** |
| `NoGate` | Breaks in 2 states on `AskAdd("self")`, with `GateSelf` on | **Holds**, 54 distinct states | **Nothing but the turn stands between a request and its act**, whoever asks and whatever flag it adds. |

`LaunchArgs.cfg` runs the three invariants together, and each `LaunchArgs-<Invariant>.cfg` runs one alone. The calibrations are `LaunchArgsForgetPlan-PlanSurvives.cfg` and `LaunchArgsGateSelf-NoGate.cfg`, each run through `model/check.sh`.

### When a restart counts as done

`RestartHello.tla` models the act of a restart and the hello that finishes it. `AnswerOnStart` writes the answer once the harness has started, `LiveIsLost` lets a connecting session record a running act as lost, and `WaitAfterStart` begins the wait after the harness started.

The verdicts speak for the change on top of commit `40e99f27`.

| Invariant | Calibration | This change | Verdict |
| --- | --- | --- | --- |
| `AnsweredHeard` | Breaks in 3 states with `AnswerOnStart` on | **Holds**, 12 distinct states | **`restartedAt` follows the new session's hello.** |
| `LiveNeverLost` | Breaks in 3 states with `LiveIsLost` on | **Holds**, 12 distinct states | **A running act is never recorded as lost.** One a stopped daemon left still is. |
| `HelloCounts` | Breaks in 6 states with `WaitAfterStart` on | **Holds**, 12 distinct states | **A hello that comes while the act runs is heard.** |

`RestartHello.cfg` runs the three invariants together, and each `RestartHello-<Invariant>.cfg` runs one alone. The calibrations are the three `RestartHello<Fault>-<Invariant>.cfg` files, each run through `model/check.sh`.

### A session compacting itself, or a parent its child

`agent_compact` puts a request on a record, waits for the session's turn to end, and asks the session to compact. A Claude Code session has no compaction API, so the daemon types `/compact` into its pane. That keystroke is what the spec guards. `Compact.tla` models the ask, the wait, the take, the pane gate and the typing as one step, a person's draft, a turn that starts again, the boundary in the transcript, a daemon that stops mid-wait or mid-act, a far request that the relay delivers twice, and a far act that goes on after the relay lost its answer. A draft that a person starts between the pane read and the keys is outside what Bellwether can see, and outside the model.

A far child's self-compaction crosses as a relay report that names `compact`, as a self-restart does, so it needs the receipt the record keeps (`compactReceipt`). The first version kept that receipt inside the pending request, so a redelivery after the compaction ended would have compacted twice. `Dedupe` off is that version.

The act on a far child runs on its own machine, so it can type after the parent's daemon lost its answer. The first version told that parent the compaction `did not run`. `Unknown` off is that version.

A far daemon that types `/compact` and doesn't see a boundary within its bound says so in its answer, and the parent reads it as unknown (`FarExpire`). A far machine from before that field sends only a reason, for that case and for a refusal alike. `Older` on is such a machine. The parent tells either answer as unknown, and `Unconfirmed` off is the version that told both as not run.

| Invariant | Calibration | This change | Verdict |
| --- | --- | --- | --- |
| `NeverTypesInATurn` | Breaks on `Ask, Deliver, Take, Type`, with `CheckStatus` off | **Holds**, 176 distinct states | **The gate reads herdr's status.** The wait ending is not enough, because another turn can start before the act types. |
| `NeverTypesOverADraft` | Breaks on `Ask, Deliver, TurnEnds, Drafts, Take, Type`, with `CheckDraft` off | **Holds**, 176 distinct states | **The gate reads the input box.** A draft stalls the request with nothing typed. |
| `AtMostOnce` | Breaks with `Claim` off (two acts on one request), with `Resume` off (a new daemon types an acted request again), and with `Dedupe` off (a redelivery) | **Holds**, 176 distinct states | **One take, one keystroke.** The act takes the request first, an act a daemon lost ends as unknown, and the record keeps the receipt. |
| `ReportedOnProof` | Breaks on `Ask, Deliver, TurnEnds, Take, Type, Answer`, with `Proof` off | **Holds**, 176 distinct states | **Only the boundary answers.** A push or a keystroke that returned proves nothing (commit ca4d4c9c). |
| `NotRunOnProof` | Breaks on `Ask, Deliver, TurnEnds, Take, LoseAnswer`, with `Unknown` off | **Holds**, 176 distinct states | **Only an act that typed nothing is told as not run.** A lost answer, a stopped daemon and a bound that passed after the typing end as `unknown` (commit 4d5d7678). |
| `NotRunOnProof`, with `Older` on | Breaks on `Ask, Deliver, TurnEnds, Take, Type, FarExpire`, with `Unconfirmed` off | **Holds** at 9195687e, 176 distinct states | **An answer without an outcome proves nothing.** The parent tells it as unknown, so a refusal by an older machine reads as unknown too. |

`Compact.cfg` runs the five invariants together, and each `Compact-<Invariant>.cfg` runs one alone. `CompactOlder-NotRunOnProof.cfg` is the run with an older far machine. The calibrations are the eight `CompactNo<Name>-<Invariant>.cfg` and `CompactOlderNotRun-NotRunOnProof.cfg` files, run through `model/run-all.sh`.

### Ending an agent, closing its pane and typing into it, before the code

[The design](../docs/design/ending-agents.md) says what Bellwether must know before it signals an agent, closes a pane or types a start line. `RunEnd.tla` models one child, the pane it runs in, a neighbour in the same tab, a pane a person opens later and a tab a resume opens. No code follows these rules yet. The slices in the design's section 9 bring it.

**"Holds" does not mean that no gap exists.** In this spec a look and the act it allows are one step. In the code they are two, and herdr takes no condition with a close or a text, so something can arrive between them. Section 8 of the design lists that gap and the others.

The verdicts speak for the commit that adds the spec, on top of `4afd933f`. Each invariant holds in 907,343 distinct states, 4,691,430 generated, at depth 25.

| Property | Calibration | The design | Verdict |
| --- | --- | --- | --- |
| `StrangerSpared` | Breaks with `ProofBySession` (273 states), `BindPending` (37), `BindTwice` (677), `ListenOn` (249), `ProveAnyone` (756), `ProveByArguments` (800), `PidOnly` (407), and with `ProofBySession` and `KeepOldAfterFork` where strangers open only sessions the child has left (`RunEndOldSession`, 2,279) | **Holds** | **A signal reaches only the process Bellwether started or a person confirmed, by pid and start time.** A session id says which conversation runs, not which process. |
| `EmptyAtClose` | Breaks with `CloseTab` (232 states), `EmptyByPid` (875), `EmptyByChildren` (848), `EmptyWhileBusy` (800), `AcceptAnyJob` (5,855) | **Holds** | **A pane closes only as an empty shell at its prompt,** or, after a move, with the jobs the move listed. |
| `TextToOwn` | Breaks with `StartAfterSignal` (1,136 states), `EmptyByPid` (2,033), `EmptyWhileBusy` (2,015), `RetryTyping` (2,060) | **Holds** | **The start line goes out once, after a look.** |
| `OwnSession` | Breaks in 185 states with `SessionFromPane` | **Holds** | **What a pane shows never becomes the record's session.** |
| `OneRun` | Breaks with `CopyUnproven` (11 states), `MoveBlind` (1,143), `MoveHarnessOnly` (1,143), `NoSecondLook` (2,057), `ResumeBlind` (866), `EndBlind` (357) | **Holds** | **No restart, move or resume starts a session that herdr shows in a pane, or that a wrapper is about to start again.** After its agent has ended, a pane counts as free only once its shell is alone. |
| `NoVainEnd` | Breaks in 145 states with `NoFirstLook` | **Holds** | **An agent isn't ended for a start that another pane already rules out.** The look before the signal is what this row checks. |
| `NoLateStart` | Breaks in 9,252 states with `LateStart` | **Holds** | **Once an act has said that it gave up, it doesn't start anything.** |
| `ActEnds` | Breaks with `WaitForever` | **Holds** | **Every act ends, also behind a program that never leaves the foreground.** The trace of `WaitForever` waits for another pane that shows the session. This is the one liveness property, under fairness for the daemon's own steps alone. |
| `EndedHasEnded` | Breaks with `StopUnlocked` (6,203 states), `ProveUnlocked` (5,815) | **Holds** | **A record that says its agent has ended is right about that, as long as every writer takes the child lock.** It guards the state "agent ended, pane still in use". |
| `SameSession` | Breaks in 1,723 states with `KeepOldAfterFork` | **Holds** | **The record follows what the proven process reports.** Otherwise a restart goes on in the session from before a fork. A resume isn't judged here: a child without proof can come back in that earlier session. |
| `ProofIsChild` | Breaks with `BindTwice` (157 states), `ListenOn` (43), `ProveAnyone` (185), `KeepProofOnFollow` (443) | **Holds** | **The listener takes one connection and closes with its launch, and a record that follows the child to another pane drops the old proof.** The trace of `KeepProofOnFollow` ends on a proof whose process has ended, so that switch does no further harm here. |
| `KillAfterTerm` | Breaks with `KillByRecord` and `StopUnlocked` together (`RunEndKillFresh`, 6,458 states), and with `KillByRecord` and `ProveUnlocked` (`RunEndKillFreshProof`, 5,979) | **Holds** | **Two safeguards keep SIGKILL right, and either one is enough here:** a second look that compares with what the act captured, and the child lock while every writer takes it. `RunEndKillByRecord-AllHold` (907,343 states), `RunEndStopUnlocked-OthersHold` (2,232,769) and `RunEndProveUnlocked-OthersHold` (969,839) turn one off each. This invariant holds in all three. |
| `CallerIsAgent` | Breaks in 140 states with `CallerBelow` | **Holds** | **Holds by definition.** The spec takes the walk from the caller to its agent as given, so this row isn't evidence for that walk. |
| `OnlyLiveBlocks` | Breaks in 59 states with `TrustListing` | **Holds** | **A pane herdr still lists after its agent has ended stops no start,** once its shell is alone at its prompt. |

Read four more rows as definitions. Without their switches, nothing in the spec can break `NoLateStart`, `OwnSession` or `KillAfterTerm`, and `NoVainEnd` repeats the guard of the signal. `TextToOwn`, `EmptyAtClose` and `OnlyLiveBlocks` show that a look asks the right question, not that the code takes the look. The evidence is in the other rows.

Two switches describe the world and show open gaps, so their configurations break on purpose. In `RunEndHiddenBusy-*` a busy shell looks as if it is at its prompt, which breaks `EmptyAtClose` and `TextToOwn`. In `RunEndLeavesTerminal-OneRun` an agent goes on outside its pane's terminal, so the session runs twice.

`RunEndOldSessionFollowed` holds, 597,606 states: with a session as proof, a record that follows a fork spares strangers who open only sessions the child has left.

**The model leaves out** several of the design's rules. Section 7 of the design lists them, and reviews and each slice's tests have to cover them.

A spec that always refuses would keep every rule too. So the 19 configurations `RunEnd-Never*` must break. Each trace shows one thing that can happen: a restart after a fork or after a proof by hand, a stop that closes the pane, a move that closes over listed jobs, a wait that runs out, or a record that says "ended, pane still in use" and settles.

`RunEnd.cfg` runs the invariants with `TypeOK`, and `RunEnd-<Property>.cfg` runs one alone. `RunEnd<Switch>-<Property>.cfg` turns a safeguard off, and `model/run-all.sh` runs them. `OldSession`, `KillFresh` and `KillFreshProof` turn off more than one.
