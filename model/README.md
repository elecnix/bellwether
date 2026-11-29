# Model of the daemon's state and mutations

A TLA+ model of what the daemon holds and what the acts do to it: machines, sessions, panes, workspaces, children, claims, relay links, briefs, messages, reports, restarts, resumes, moves and retirements.

It exists to answer one kind of question before code is written: **which sequences of steps can leave a child watched by two parents, a session with no pane and no trace, a brief recorded as taken but never read, or a release shipping a change no note mentions.** Each of those happened once, on a real fleet, before the model existed.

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
| `Ownership.tla` | Whose worktree a retirement removes: the spawn's claim, a worktree the child makes and names, the shared main checkout, and the inference each replaced (issues #341, #328) |
| `Delivery.tla` | A brief: the push, the adapter's receipt, a stray status, a turn, a read, an ack timeout, a resend, a typed copy and the hello replay |
| `Release.tla` | A release: both checks, merging pull requests between them, staging, the approval, and the note each merged change needs |
| `Crossing.tla` | A move or teleport of a live child to another machine: the copy, the stop, the start at the destination, the rollback, a daemon that stops part way, and the next daemon's recovery |
| `Load.tla` | What a parent knows about a machine's load, memory and power source, and what one decision may rest on: the age of a reading, a signal the machine cannot read, and a line that repeats inside its window |
| `Burst.tla` | A rented node and the two reapers that must end its bill: the stay clocks and the cap, the label against the record, an orphan, a hold for unsaved work, and a guard that is not running |
| `Secrets.tla` | One child's secret ledger across two adapter processes of its session: the request, the sealed grant, the plaintext, and the refusal, with the hello that ends what the earlier process held |
| `Observer.tla` | A person's observer connection to the daemon (issue #332): the credential's generation, the snapshot, the scheduled read of each change, the removal that ends a stream, and the request that acts |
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
| `RestartLeavesTrace` | A restart that closes a pane and fails leaves a record | Breaks: `OpenNew`, `LetGo`, `CloseOk`, `Crash` |
| `RecordNamesPane` | A record points at a pane that exists | Breaks: `OpenNew`, `LetGo`, `CloseOk`, `RelayLost`; **holds** for a restart on the parent's machine |
| `DoubtSettles` | A restart in doubt ends once the relay returns | **Holds** when the far daemon serves `relay-restart-again`; breaks when it does not |
| `LiveWorktreeKept` | The daemon never removes a worktree a live child works in | Breaks: `ReapLock`, `ReapBusy`, `ReapRemove`, `ResumeLock`, `ResumeClear`, with or without the lock's age takeover |
| `LiveWorkspaceKept` | The daemon never removes a workspace holding a live session | Breaks: `OwnerCloses`, `RelList`, `SpawnInto`, `RelClose`; **holds** when every opener takes the workspace turn, and when herdr removes an empty workspace |
| `TakenMeansTurn` | A brief counts as taken only if the model began a turn on it | Breaks: `Push`, `AdapterQueue`, `Enter`, `Read`, `Stray`, `Record`; **holds** without a stray status, with or without a resend |
| `EntersOnce` | A brief enters a session once | Breaks: `Push`, `AdapterQueue`, `Replay`, `Enter`, `Enter`; **holds** with one copy and one adapter process |
| `ShippedHasNote` | A merged pull request has a note in the release that includes it | **Holds**, 2,757 states |
| `NoNoteUnderPublished` | A note never goes under an already published version | Breaks: `Open`, `StartRelease`, `MergeRelease`, `Merge`, `Stage`, `Approve` |
| `NoReleaseOverStaleNote` | No published release carries a note under an earlier published version from a later pull request | **Holds**, 2,757 states |
| `SessionOnePlace` | A session runs on one machine at a time, counting a harness herdr has not reported yet | Breaks: a crossing up to `CLaunch`, then `OtherResume`; with no other starter, `Stop`, `Start` and a recovery up to `RLaunch` |
| `RecordNeverStranded` | A record that no act is working on always has a pane, an exit, a mark or `crossingFailed` | Breaks: a crossing up to `CLaunchFail`, then `RB1`, `RB2`, `Stop` |
| `CopyAccounted` | A crossing either keeps each file it writes on the destination or names it in a mark | Breaks: `CStart`, `CImport`, `Stop` |
| `LeftPlaceRecorded` | A finished crossing records the place it left | **Holds**, 239 states |
| `NoStaleDecision` | A decision compares only readings no older than the freshness window | Breaks: `Read`, `Tick`, `Tick`, `Decide`; **holds** in `LoadSettled`, 71,024 states |
| `MeasuredOnly` | No band reaches the record or a line for a signal the machine cannot read | Breaks: `Read`; **holds** in `LoadSettled`, 13 states |
| `PowerLast` | A machine on battery, or with no reading of its power, is never preferred over a machine on mains that the decision compared | Breaks: `Read`, `Read`, `Decide`; **holds** in `LoadSettled`, 7,681 states |
| `OneLinePerWindow` | Two lines about one machine are at least a window apart | Breaks: `Read`, `Announce`, `Announce`; **holds** in `LoadSettled`, 1,569 states |
| `NoLiveGrantWithoutHolder` | The record keeps a grant only under the process whose key opens it, or while no process said hello since | **Holds** at 112cd16, 45 states; breaks on `Hello` twice with `EndingOnHello` off |
| `FileNeverOlderThanGrant` | A plaintext file never outlives the grant it belongs to | **Holds** at 112cd16, 45 states; breaks on `Hello` twice with `SweepOnStart` off |
| `RefusalNotForgotten` | A refused request's refusal stays with the record until the child's session hears it | **Holds** at 112cd16, 45 states; breaks on `DropTheRefusal`, which is the code before 0.1.15 |
| `ToldOnce` | A refusal reaches a session once | **Holds** at 112cd16, 45 states; breaks when the record hands a told refusal over again |
| `ForeignWorktreeKept` | A retirement removes only a worktree the child's record says is its | **Holds** at 0bbca8e, 64 states; breaks `Stop, Reap` when the intent is inferred from the recorded cwd (#341) |
| `OwnWorktreeRetired` | A worktree the child made and named is removed with it | **Holds** at 0bbca8e, 64 states; breaks `Make, RequestNamed, Stop, Reap` when the intent is inferred from the recorded cwd (#341) |
| `MainKept` | The shared main checkout is never removed | **Holds** at 0bbca8e, 64 states, before and after: the removal already refused a main worktree, and #328 was the reply that told a person to remove one |
| `NoActingObserver` | No request that acts ever dispatches on a connection that observes | **Holds** at 10c1e32, 1,175 generated and 426 distinct states, one connection, one name, three changes and three record generations; breaks `Add, Attach, Act` when the role is read after the act |
| `SeenOnce` | A change reaches an observer once: in its snapshot or as a push, never both | **Holds** at 10c1e32, 1,175 states; breaks `Add, Change, Attach, Flush` when an attach reads its snapshot ahead of the pending change |
| `SeenAll` | Every change made while an observer's record stands reaches it | **Holds** at 10c1e32, 1,175 states |
| `RevokeEndsStream` | Removing an observer's record ends its stream | **Holds** at 10c1e32, 1,175 states; breaks `Add, Attach, Remove, Change, Flush` when a push trusts the record it read at attach |

The configurations that hold show what a breach depends on:

- `ClaimsSettled-RouteToWatcher.cfg`, `ClaimsSettled-RouteUnambiguous.cfg`, `ClaimsSettled-SessionOnePane.cfg`, `ClaimsSettled-IdStableBySession.cfg`, `ClaimsSettled-IdStableInPane.cfg` and `ClaimsSettled-OneSessionPerId.cfg` need none of the three outside conditions.
- `LifecycleHerdrRemovesEmpty-LiveWorkspaceKept.cfg` needs herdr to remove an empty workspace, and `LifecycleOneDaemon-LiveWorkspaceKept.cfg` needs every tab opener to take the workspace turn.
- `LifecycleLocal-RecordNamesPane.cfg` holds for a restart on the parent's machine, and `Lifecycle-DoubtSettles.cfg` needs the far daemon to serve the question, which is what `LifecycleNoAsk-DoubtSettles.cfg` turns off.
- `DeliveryNoStrayNoResend-TakenMeansTurn.cfg` and `DeliveryNoStray-TakenMeansTurn.cfg` need a session that never reports a stray `working`, with one copy or two.
- `DeliveryNoResendOneAdapter-EntersOnce.cfg` needs one copy and one adapter process.
- `Release-ShippedHasNote.cfg`, `Release-NoReleaseOverStaleNote.cfg` and `Crossing-LeftPlaceRecorded.cfg` hold on the spec as written.
- `LoadSettled-NoStaleDecision.cfg`, `LoadSettled-MeasuredOnly.cfg`, `LoadSettled-PowerLast.cfg` and `LoadSettled-OneLinePerWindow.cfg` hold on the spec as written, each at the bound its configuration names: a clock of two ticks, two machines, and one signal.
- `Secrets-NoLiveGrantWithoutHolder.cfg`, `Secrets-FileNeverOlderThanGrant.cfg`, `Secrets-RefusalNotForgotten.cfg` and `Secrets-ToldOnce.cfg` hold on the spec as written, each at two adapter processes: the record ends what an earlier process held, the new process sweeps the file, and a refusal waits for a connection.
- `Observer-NoActingObserver.cfg`, `Observer-SeenOnce.cfg`, `Observer-SeenAll.cfg` and `Observer-RevokeEndsStream.cfg` hold on the spec as written, at one connection, one observer name, three changes and three record generations. Each one's calibration turns off the condition the code keeps: `Observer-NoActingObserverUngated.cfg` reads the role after the act, `Observer-SeenOnceUnflushed.cfg` attaches ahead of the pending read, and `Observer-RevokeEndsStreamUnchecked.cfg` trusts the record it read at attach.
- `Ownership-ForeignWorktreeKept.cfg`, `Ownership-OwnWorktreeRetired.cfg` and `Ownership-MainKept.cfg` hold on the spec as written. `OwnershipParentMisdeclares-OwnWorktreeRetired.cfg` and `OwnershipChildNamesOther-OwnWorktreeRetired.cfg` hold too: a parent that claims its own directory, or a child that names one, does not change which worktree the one it made is.

Two of them calibrate the model. `LifecycleHerdrRemovesEmpty-LiveWorkspaceKept` and `DeliveryNoStrayNoResend-TakenMeansTurn` held at 2645cf4, and they still hold. A calibration configuration that starts to break means the model drifted, not the code.

## Verdicts from the model

### The observer connection, at 10c1e32 and this change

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

`ResumeStart` clears `adopted`, so `WatcherLearn` takes a `/clear` under the same id. relay-register writes the child's relay record whole, so the far parent's adopted claim under that id gives way to the started child's record. `Earlier` reads `byAdoption`, as `resumableAdoption` reads `origin`, and an adoption that takes the session up again sets `adopted`. The replays are in `test/integration/spawn-resume.test.ts` and `test/integration/retire.test.ts`.

A resumed adopted child can now take new sessions, so the ghosts take far more values. The settled configurations of the invariants that don't read a ghost declare `VIEW NoGhosts`, which leaves the ghosts out of a state's identity. The ghosts never steer the system, so the view checks the same behaviours. Without it, `ClaimsSettled-RouteToWatcher.cfg` passed a 10G ceiling.

| Invariant | All three on | All three off | One condition alone | Verdict |
| --- | --- | --- | --- | --- |
| `FarClaimCurrent` | Breaks | Breaks | Needs none | **Model stricter than the code can keep.** herdr changes a pane's session in one step, and the far parent's watcher responds on its next step. Since #222, that step ends the child and runs `relay-cleanup`, so the lag lasts one step. At 0.1.9, `EMPIRICAL.md` saw a stale claim until the pane closed, because no step ended it then. |
| `NoPaneTwoParents` | Breaks | Breaks | Needs none | **Model stricter**, with the same one-step lag: the far record shows a session the pane no longer runs. `NoPaneTwoParentsCurrent` states what the code can keep. `EMPIRICAL.md` saw this live at 0.1.9, before #222, when the far child never left. |
| `PaneOneLiveChild` | Breaks | Breaks | Needs none | **Model stricter**, as `NoPaneTwoParents`. |
| `NoPaneTwoParentsCurrent` | Breaks | Breaks | Needs none | **Code wrong, during an outage, for a started child only.** Since #257, a far parent sends each adopted claim again when its relay comes up (`Reconfirm`), and a refusal ends the child. The settled breach that remains needs a far parent's started child: `ResumeCheck` and `ResumeStart` for `f1`, its harness ends, the session runs again by hand in that pane, and `LocalAdopt` takes it. During an outage `f1` never sees the harness end, and its record matches the pane again. The pane's machine knows that the child's adapter connection closed, but nothing asks it once the relay is back. |
| `PaneOneLiveChildCurrent` | Breaks | Breaks | Needs none | **Code wrong**, with the same cause as `NoPaneTwoParentsCurrent`. |
| `IdStableBySession` | No breach within 4G | **Holds**, 290,739 states | Needs none | **The wording narrowed at #286, and the code follows it.** The ghosts count one hold by adoption. A start ends the hold, so a later hold may give the session another id. The settled configuration holds. The full one reaches the 4G ceiling without a breach. The old wording required the session's first id to hold for the session's whole life, which a resumed adopted child legitimately broke. What the new wording no longer catches: a session that a start moved off one id, and a later hold put on another id. |
| `IdStableInPane` | No breach within 4G | **Holds**, 290,739 states | Needs none | **The wording narrowed at #286, through the same hold as `IdStableBySession`.** A later hold records the id it gives the pane and session. The old wording required the first id ever given to hold, so it also caught a new id after a start, which the code now allows. |
| `OneSessionPerId` | No breach within 4G | **Holds**, 290,739 states | Needs none | **The wording narrowed at #286.** In one hold by adoption, an id stands for one session. A start ends the hold, and the id then follows the process across a `/clear` to another session. The old wording called that second session a breach, which #256 made the code do. What the new wording no longer catches: an id that stood for one session under adoption and another after a start, when no later hold adopts it again. |
| `RouteToWatcher` | Breaks | **Holds**, 127,767 states under `VIEW NoGhosts` | `CleanupFails` breaks it. No breach in 200 s with `HandResumes` or `AnswersLost` alone | **Code wrong only while a failed cleanup waits for its retry.** Since #258 the watcher records a failed `relay-cleanup` and runs it again, on its tick until a deadline and on each relay connection. The breach needs the relay to stay down from the exit until the session runs in that pane again. The model has no step that forces the retry, so the breach stays reachable there. A started child no longer leaves this residue, because its hold ends with its connection. |
| `RouteUnambiguous` | Breaks | **Holds**, 127,767 states under `VIEW NoGhosts` | `CleanupFails` breaks it, through the same residue. `HandResumes` breaks it after the session runs in two panes | **Code wrong after a failed cleanup**, with the same cause as `RouteToWatcher`. Before issue #244, the settled configuration also broke through `ComeBack`. |
| `SessionOnePane` | Breaks | **Holds**, 127,767 states under `VIEW NoGhosts` | `HandResumes` breaks it. No breach in 200 s with `CleanupFails` alone | **Not a code defect.** A person resumes the session by hand between the resume's check and its start. The code takes the session's lock, which a person's shell doesn't take. |

`ClaimsNoHandResume-SessionOnePane.cfg` turned off `HandResumes` alone, at three ids. On 2026-11-27 it filled a 32 GB machine. `ClaimsSettled-SessionOnePane.cfg` replaces it.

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

## Ownership at 0bbca8e

`Ownership.tla` came before the code that adds `ownsWorktree` to a child record and `owned` to a departure (issues #341 and #328), so each verdict below was taken against 0bbca8e with that change applied. Retirement had read the recorded cwd as the child's worktree, whoever made it. Two directions of that one inference are in the record.

The spec has one child and four directories: the one it starts in, the one a move takes it to, one it may make itself, and one of its parent's own. `declared` and `owned` are the spawn's word; `forChild` is the truth it may or may not match. `InferFromCwd` restores the code before the change, so each invariant shows what it replaces.

| Invariant | Verdict at 0bbca8e, with this change applied |
| --- | --- |
| `ForeignWorktreeKept` | **Holds**, 64 states. Under `InferFromCwd` it breaks in 22 states on `Stop, Reap`: the daemon removed the directory the parent was working in (#341). |
| `OwnWorktreeRetired` | **Holds**, 64 states. Under `InferFromCwd` it breaks in 57 states on `Make, RequestNamed, Stop, Reap`: a child spawned in a shared checkout retired its parent's directory instead of the worktree it made (#341, second instance; #328). |
| `MainKept` | **Holds**, 64 states, and it held before the change too. The removal already refused a main worktree, so #328 is not a state the spec can express: the defect was a reply that told a person to remove one. |

The promise rests on two words the code cannot check.

- `ParentMisdeclares` makes a spawn claim its own directory for the child. `ForeignWorktreeKept` breaks in 40 states on `Stop, Reap`, and no proof the daemon can take tells that claim from a true one.
- `ChildNamesOther` lets a child name a worktree of its parent's as its own. `ForeignWorktreeKept` breaks in 52 states on `RequestNamed, Stop, Reap`. Retirement's other conditions still hold: such a worktree goes only when it is clean, carries no stash, has provably merged work, and holds no live child and no process.

## Lifecycle, delivery, release and crossing at f3fe3a7

A comparison on 2026-11-28 set the four specs against the code at f3fe3a7. `Lifecycle.tla`, `Delivery.tla` and `Release.tla` still described 2645cf4, so each changed action now follows the code, and its comment points to the pull request. `Crossing.tla` is new.

Each invariant keeps its meaning. `EntersOnce` now counts a brief's copies together, as the earlier spec counted its pushes and typed copies together. Every fix behind a changed verdict merged after 0.1.9. The fleet used 0.1.9 in the runs recorded in `EMPIRICAL.md`, so no verdict here contradicts what those runs saw.

### Actions removed, changed and added

- **Restart.** `LetGo` keeps the old pane on the record and sets the closing mark (#213). `CloseOk` names the new pane in the same step as the close. `CloseErr` reads herdr's pane list. A pane still listed undoes the restart. A pane gone continues it. An unreadable list logs `unknown`. `RelayLost` writes `restartInDoubt`, and the new `Learn` clears it using the far daemon's saved answer (#214). The new `ClosingExpires` is the watcher's exit once the closing mark runs out.
- **Reap.** `ReapCheck` became `ReapLock`, which takes the child lock (#225). `ReapRemove` reads the record again first, and the new `ReapFinish` writes the outcome. `ReapDie` is a daemon that stops mid-reap. The lock keeps a dead pid. `ResumeClear` became `ResumeLock` and `ResumeClear`, with the guard that the code applies: it refuses only a worktree recorded as removed that no longer exists.
- **Workspace.** `RelList` and `RelClose` share one turn with every `SpawnInto` in the same daemon (#225). `SpawnInto` opens a new workspace when herdr has none. `UnturnedOpeners` allows an opener that skips the turn.
- **Delivery.** `AckTimeout` no longer types (#217, #221): the copy waits for the hello replay. `ModelTakes` split into `Enter`, `Read` and `ModelTurn`, because a read can arrive with no turn (#176, #246). `Record` needs a read and a turn since that copy's push began (#216). A second copy goes out only when the first copy got its answer and its read never came (#248). New: `Replay`, `Deadline`, `ReadOnly` and `NotTaken` (`BriefNotTaken`). When a copy's session is missing, herdr types it.
- **Release.** `FinishRelease` became `MergeRelease`, `Stage` and `Approve`. `Stage` is check 2 over the pull requests the release commit contains (#223). Both checks refuse a note under a published version unless that version's release commit contains its pull requests (#260).
- **Crossing.** All new: the carry from the lock to the commit (`CStart` to `CCommit`), the rollback (`RB1` to `RB4`, `RBFail`), a daemon that stops and starts (`Stop`, `Start`), the next daemon's recovery (`RBegin` to `RFail`), herdr reporting a harness (`Detect`), the watcher's exit and another starter (`OtherResume`). A self-teleport (#251, #252) records its request and runs the same carry once its turn ends, so it leaves the step list unchanged.

`Claims.tla` stays as it was. The pull requests in the list either changed it already (#222, #230, #236, #237, #259) or do not change what it models. The departures list (#261) and the relay drain from a departure host (#239) change which machine a report comes from, not who claims a pane. The daemon lock's `sshAgent` (#254) only appears in reports, and no decision reads it.

### Verdicts

| Invariant | Verdict |
| --- | --- |
| `RestartLeavesTrace` | **Model stricter than the code's design.** #213 removed the old `CloseErr` trace. A daemon that stops between the close and the start breaks it now. Nothing re-arms that restart, and nothing writes `restartFailed`. The watcher marks the child exited once the closing mark runs out, so the parent hears about an exit and never about a failed restart. |
| `RecordNamesPane` | **Code wrong on the far path only.** On this machine, the record gets the new pane in the same step as the close, so nothing breaks the invariant there. On the far path a lost answer leaves `restartInDoubt`, which `Learn` settles. A far daemon that stops before it keeps its answer leaves the doubt forever, because `restartInDoubt` has no expiry, and the watcher ignores the child while it lasts. |
| `LiveWorktreeKept` | **Code wrong, in a narrow window.** The old trace no longer exists: reap holds the child lock and reads the record again. If a daemon stops after `git worktree remove` and before it writes the outcome, the lock keeps a dead pid. The next resume takes that lock. Its guard read only a worktree that retirement recorded as removed (`resume.ts:158`), so the child resumed into a missing directory. Since this change, the guard reads the retirement's intent as well, which still names the removed directory (issue #367). A reap that holds the lock past 5 minutes reaches the same end. |
| `LiveWorkspaceKept` | **Holds within one daemon.** The workspace turn closes the old trace. Some openers stand outside the turn. A far daemon's `restartForRelay` opens a tab there. A second daemon on one home does too. A person can, as well. Real herdr 0.9.5 removes an empty workspace, as `EMPIRICAL.md` shows, so the premise fails there too. |
| `TakenMeansTurn` | **Code permissive, needs a stray status.** The turn signal does not identify a message, and a read can come without a turn. A `working` that the brief did not cause, plus a read, writes `takenAt`. Without a stray status, it holds. In 80 s of idle harnesses, the runs in `EMPIRICAL.md` saw only `idle`. |
| `EntersOnce` | **Code wrong, narrowly, and a resend by design.** A new adapter process says hello while a copy still waits in the harness's queue. It checks the transcript, and it pushes the copy again because the transcript lacks it. Separately, `DeliveryOneAdapterSessionUp` shows the resend that #248 keeps. A copy that entered, but whose read took longer than 20 s, gets a second copy. #248 accepts that trade against `BriefNotTaken`. |
| `ShippedHasNote` | **Holds.** Check 2 reads the pull requests the release commit contains, so a merge between the checks cannot get into a release unnoted. |
| `NoNoteUnderPublished` | **Model stricter.** The release script checks notes only during a release, so a note can land under a version published between its opening and its merge. `NoReleaseOverStaleNote` holds: the next release refuses it. |
| `SessionOnePlace` | **Code wrong.** A carry takes the child lock and not the session lock, so another parent's `agent_spawn` resume by session id can start the session on the source between the stop and the start at the destination. A session lock in the carry closes that window while the daemon runs, but not after it stops, since the lock then holds a dead pid (`CrossingNoHandSessionLock`). With no other starter at all (`CrossingAlone`), it still breaks. |
| `RecordNeverStranded` | **Code wrong.** A rollback writes the original record, which has no mark, and then `resumeChild` writes `paneId: ""` with no `exitedAt`. Recovery does the same after it deletes the mark. A daemon that stops then leaves a record that has none of a pane, an exit, a mark or `crossingFailed`. The watcher skips a record with no pane (`watcher.ts:366`), so it never repairs the record. The same write in any resume opens the same window. |
| `CopyAccounted` | **Code wrong, a leak.** The import writes files before the mark lists them, so a daemon that stops between the two leaves files that neither a rollback nor a recovery knows about. |
| `LeftPlaceRecorded` | **Holds.** Both the commit and recovery's finish record the departure in the write that removes the mark. |

### The disagreement that matters

`CrossingAlone-SessionOnePlace` breaks without a person or another parent. A carry types the launch line on the destination, and the daemon stops before herdr reports the session there. The next daemon's recovery asks the destination whether the session runs there.

A no from the destination sends recovery down the undo path: it points the record at the source and resumes the session there. Meanwhile the destination's harness comes up too, so the session runs on two machines.

The record lists only the source, and so nobody watches the copy on the destination. Recovery reads "herdr has not reported it" as "it doesn't run there". A fix would record a stage before `startHarness` and have recovery close the destination's tab before it resumes on the source.

## What the model is not

The specs came from the code by hand, at `origin/main` 2645cf4 and again at f3fe3a7, and the checker has not seen a recorded run. `everystate conform -trace FILE.jsonl SPEC.tla` checks a log of the real system against the spec, which answers a different question: not whether a bad state is reachable, but whether what happened was legal. The logs the daemon writes today record outcomes, not steps, so a useful conformance run would need a trace of steps first.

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
