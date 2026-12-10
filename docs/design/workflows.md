# Workflows

A session writes a script, and Bellwether carries it out. Steps start on any machine Bellwether can reach, and each result returns to the script, which decides what comes next. Plan and intermediate results stay in the script, out of every context window, and the owner hears once, when the script ends.

The operator accepted [issue #406](https://github.com/elecnix/bellwether/issues/406) in full on 2026-12-09. That design ran the script on a worker thread inside the daemon. Its own list of unknowns asked whether a worker contains a script that exhausts its memory. The daemon serves every session on its machine, so the script moves out of it, into a process of its own. Everything else in #406 stands unless a section below changes it.

Running workflows becomes Bellwether's fourth job and its ninth concept. The [architecture](architecture.md) page gains both in a pull request of its own, together with the one worktree Bellwether builds, for a step with `isolation: 'worktree'`.

`workflow_start`, `workflow_list` and `workflow_stop`, described under [The tools](#the-tools), pass the fifth test of [what comes in](architecture.md#what-comes-in) because they serve a new job the operator accepted.

[`model/Workflow.tla`](../../model/Workflow.tla) checks the design before any code exists. [The model's verdicts](#the-model-and-its-verdicts) give what it found.

## Terms

- **Script.** A JavaScript program that calls `agent`, `parallel`, `pipeline`, `phase`, `log`, `args`, `budget` and `hints`. A **saved script** is a script stored by name under `~/.config/bellwether/workflows/`.
- **Workflow.** One execution of a script. It has an id, a record, a journal and a budget. It is a holder: its steps are its children.
- **Owner.** The session that called `workflow_start`. A workflow belongs to its owner and to the owner's machine.
- **Step.** One call to `agent` that the daemon started as a child of the workflow, through the spawn path a session uses.
- **Runner.** The process that runs one workflow's script. The daemon starts it and supervises it.
- **Place.** An entry in the journal that records a call's position in the script, its hash and its attempt. A retry of a failed step is a new place.

The architecture calls its third concept a run: one stay of a session in one pane. Here, workflow always means one execution of a script, and run never names it.

## What changes from #406

1. **Scripts run in a runner.** The earlier design, #406, rejected a separate process for each run, because it added a second writer to the registry, yet the runner here doesn't write to the home. It connects as a client, like an adapter, and every write it causes goes through the daemon, so that objection no longer applies, and the runner protects the daemon from the script.

2. **Workflows hold their steps.** Under #406, each run already was a parent. Here the workflow's record lists every step, and `authority.ts` decides what the workflow may do, from its owner's standing at the moment it acts.

3. **The journal and the budget stay in the daemon.** The runner asks, and the daemon replies.

4. **Script state holds Cairn's board.** The script keeps it in its own variables. A replay rebuilds it from the journal's results, so the daemon doesn't keep a board, and steps don't get a board tool. #718 item 3 changes to match.

5. **Hints are messages to the workflow.** A person or a session sends one with `agent_send` to the workflow's id, and the script reads its inbox with `hints()`, a journaled call.

6. **Departing owners need a decision.** #406 refused a move. Retiring or stopping the owner now needs a disposition, as for children, and it covers the owner's workflows.

## The runner

Each running workflow gets one runner, started by the daemon. Inside that runner, the script loads into a `vm` realm with a clock, randomness, a module loader, a filesystem and a network all absent, as the reference extension does. Between the script and the daemon stands the runner. Only the process is a security boundary, not the realm.

The daemon supervises the runner with the code that supervises a watch plugin today, in `src/daemon/watch-supervisor.ts`, not a second copy:

- **A process group of its own,** so stopping the runner stops anything it started.
- **A scrubbed environment,** with provider keys, tokens and `SSH_AUTH_SOCK` removed.
- **A memory ceiling.** The supervisor has none today. #716 adds one there, so a watch plugin gains it too, and the runner gets a heap limit beside it.
- **A restart after a wait that doubles,** and a pause after repeated crashes, as for a plugin.
- **A pid file,** so that a daemon starting after a crash ends the runner an earlier daemon left running.

A token, given at start, lets the runner connect to the daemon's socket. The hello includes the workflow's id. That connection is its only channel: it sends `call` with a place and receives `result`, and it also sends `log`, `phase` and `return`. It never reads or writes a file under the home, and it exits when the connection closes.

A script that loops forever or exceeds its ceiling ends its runner and nothing else, and so does a script that throws. The daemon records the cause and waits. It then starts a new runner, which replays the script from its first call. A script that fails the same way three times in a row ends the workflow with that cause.

## A workflow is a holder

Each workflow has a record of its own under the home, behind the store interface, as a parent record has. The record keeps the owner's registry id and machine, the script's hash, the arguments, the budget, the state and the steps.

A step is an ordinary child of the workflow, started through `spawn.ts` on the step's machine. Its brief goes through a file, and its record exists before its tab. A step on another machine reaches the workflow through the relay. A step's `parent_report` goes to the workflow, because the workflow's record lists the step as its child.

When a step ends a turn without a report, the daemon takes the last message of that turn from its `idle` event, as #406 has it. The owner sees one line per workflow in `agent_list`, not the steps as children, and one event when the workflow ends. `agent_read` reaches a step, and `bellwether doctor` prints one line per running workflow.

Should a runner stop, every step keeps the workflow's record as its holder, and the next runner finds them there. A runner is never a holder.

## Authority

`authority.ts` decides each act of a workflow. It reads the owner's standing at the moment of the act, never a copy from the start. At each dispatch, the daemon checks three of the owner's facts:

- **Depth.** A step counts as a child of the owner for depth, and a workflow doesn't add a level. So no script can start a step below the owner's ceiling. A step starts its own children only under the usual depth rules.
- **Machines.** A step may run only on a machine the owner could spawn a child on.
- **Standing.** An owner that lost its standing, such as one whose holder retired it, can't start a step. Its workflow can't either.

Each refused dispatch settles its call with the refusal, which the script reads as a value.

The owner may stop its workflow and read any step or the journal. It may not message or stop a step directly.

A direct `agent_stop` would leave the script waiting on a step that no longer exists, and a direct `agent_send` would change the input of a place the journal already keeps. The refusal names `workflow_stop` as the working call, and this rule doesn't bind a person who closes a step's tab. Then the step exits, and the script gets a failure.

### Changes to the owner

- **Freed or given.** Freeing and giving change who holds the owner, but not the owner, so the workflow stays as it was.
- **Retired or stopped.** The owner's retirement needs a disposition for its workflows, as it does for its children. The disposition either stops them, or the retirement refuses and lists their ids.
- **Moved or teleported.** The daemon refuses a move or a teleport of the owner while a workflow of the owner runs. The refusal lists each workflow.
- **No verb gives a workflow away.**

## The journal

The workflow's journal records each place. Only the daemon writes it, through the store interface, with an ownership gate like the other families. An entry has two kinds:

- **dispatch** keeps the place, the call's hash, the step's child id once it exists, and the time.
- **settle** keeps the place, the hash, the result and the time.

The order of the writes is the design. The model's calibrations show what each order breaks.

1. **Mark the place before the step starts.** The daemon first writes a dispatch entry. Next, the spawn writes a child record with a workflow id and a place, and the child id joins the entry.

2. **Settle before anyone hears.** The daemon writes a settle entry before answering the runner or retiring the step. So the journal records every result the script saw.

3. **One lock per workflow.** A request for a place reads and marks the journal under the workflow's lock. So a new runner's request waits behind the old runner's open requests in the daemon.

If the daemon stops between two steps of the first write, a resume finds a place with no child id. It looks the child up by that place and reuses the step it finds, so no second step starts.

A request from the runner has one of four answers:

| Journal at the place | Answer |
| --- | --- |
| Settled, same hash | The journal's result, with no step |
| Dispatched, the step still runs | Wait for that step's result: a reattach |
| Dispatched, the step ended without a result | A new place for the next attempt, or `null` once the attempts run out |
| Nothing, or a different hash | A new step |

A replay ends at the first place whose hash differs, as in #406. Every call after that point runs live.

A read of the workflow's inbox is a call too. `hints()` settles with what the daemon read from the inbox, and a replay gets the same hints at the same place. The script's next `hints()` call reads a hint that arrives later.

## The budget

Counts that a restart would lose stay out of the runner. The daemon checks the budget when it dispatches, in the same step as the write of the child record:

- **Steps.** The number of steps the workflow started, all attempts counted.
- **Concurrency.** The number of steps running at once. A call past this waits for a step to end.
- **Wall time.** Measured from the workflow's start, not the runner's.

A replay doesn't count against the budget, because it doesn't start any step. A step or wall-time refusal settles the call with the refusal. Caps come from `~/.config/bellwether/workflows.json` and the start request. The daemon takes the lower of the two, as #406 has it. A script cannot raise a cap. #718 adds a soft token limit read from transcripts.

## The script's surface

The script's calls are #406's, so a script written for Claude Code or for the pi workflow extension runs with its calls intact.

- `agent(prompt, options)` starts one step and returns its result, a value checked against `schema`, or `null` for a failure the script can recover from. `machine` and `harness` choose where and what. #717 adds `isolation: 'worktree'`, and #718 adds `schema`.
- `parallel(items, fn)` and `pipeline(items, fn)` run one step per item, in parallel or as a pipeline, within the concurrency cap.
- `phase(name)` and `log(text)` label progress for `workflow_list` and doctor.
- `args` holds the arguments from `workflow_start`, and `budget` holds the caps in force.
- `hints()` returns what the workflow's inbox received since the last call, as a journaled call.

### Cairn's needs

[Cairn](https://github.com/oritera/Cairn) is the first use, and #719 reproduces it.

| Cairn needs | Script calls give |
| --- | --- |
| A board of facts, intents and hints that every task reads | Script state: the script keeps the board in a variable and writes it into each step's prompt. A replay rebuilds it from the journal. |
| A loop whose next steps come from the last results | Given: the script awaits results and decides what to start next. |
| A hint from a person to a running search | Added: `agent_send` to the workflow's id, read by `hints()`. |

## The tools

The job adds these tools, and no others:

- **`workflow_start`** takes a script or a saved script's name, the arguments and the caps, and returns the workflow's id.
- **`workflow_list`** returns the owner's workflows, each with its state, phase, steps and budget used, and the journal of one workflow on request.
- **`workflow_stop`** stops a workflow. It stops the runner first, then each step, and writes the end event last.

A workflow ends when its script returns. It also ends when it hits its budget limit, when its owner calls `workflow_stop`, or when its owner's retirement stops it. The daemon then stops every step, and only then writes the end. One store call writes the end and puts the end event in the owner's outbox, so the owner hears of the end exactly once, whatever stops in between. The event contains the script's return value or its error.

## The phases of #406

| #406 phase | What changes here | Issue |
| --- | --- | --- |
| Phase 1, the engine and the journal | The engine is a runner the daemon supervises. It replaces a worker thread. The tools are `workflow_start`, `workflow_list` and `workflow_stop`, and `workflow_resume` goes, because the daemon resumes a workflow on its own. Authority reads the owner live. | [#716](https://github.com/elecnix/bellwether/issues/716) |
| Phase 2, other machines and isolation | Unchanged, apart from the worktree. The step's machine builds the worktree from the workflow's base. The workflow claims the worktree, and retirement removes it under the usual proofs. | [#717](https://github.com/elecnix/bellwether/issues/717) |
| Phase 3, structure and accounting | The board is script state, not a daemon store, and a hint is a message read by a journaled call. Carrying a workflow with its owner to another machine drops out, because the daemon refuses a move instead. | [#718](https://github.com/elecnix/bellwether/issues/718) |
| Cairn, three ways | New. | [#719](https://github.com/elecnix/bellwether/issues/719) |

## The model and its verdicts

The model covers one workflow. It has three calls, one of them an inbox read. Each call has two attempts, and the model has three step ids. A budget of two steps, two at once and one tick of wall time bounds the workflow.

Up to two stops of a runner or the daemon can happen. The daemon can serve requests through two handlers at once.

| Invariant | What it says | The calibration that breaks it |
| --- | --- | --- |
| `DispatchOnce` | A place starts at most one step | `SpawnBeforeJournal`, which starts the step before it marks the place, and `NoLock`, which lets an old runner's request and a new one's pass together |
| `SettledNeverDispatched` | A resume never starts a step for a call that settled | `ReplyBeforeSettle`, which replies and retires the step before journaling the settle |
| `ReplayDeterminism` | A replay gives each call the answer it first got, a hint read included | `HintLive`, which answers `hints()` from the inbox as it stands, and `ReplyBeforeSettle` |
| `StepsHeld` | A running step keeps a holder in every state the model checks, whatever became of the runner | `RunnerHolds`, which records the runner as the holder |
| `EndedNoLiveStep` | A workflow that ended has no step running | `EndBeforeStop`, which writes the end first |
| `WithinBudget` | A step starts only while the steps, the concurrency and the wall time allow it | `BudgetInRunner`, which counts in the runner and restarts its clock with it |
| `NoActBeyondOwner` | A step starts only at a moment when the owner could start it | `AuthorityAtStart`, which copies the owner's standing at the start |
| `EndEventOnce` | The owner hears of the end once | `SendBeforeRecord`, which pushes the event before it writes the end |

[model/README.md](../../model/README.md#a-workflow-before-its-code) gives the state counts and the traces.

## Out of scope

- A nested workflow. A script that starts a workflow multiplies every cap, so the daemon refuses `workflow_start` from a step.
- A workflow that follows its owner to another machine.
- A repository-local saved script, which waits for a decision, as #406 says.
- Any change to what a step is. A step is a child and can do whatever a child can do.
