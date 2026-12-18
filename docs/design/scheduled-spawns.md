# Scheduled spawns

Any agent in the fleet can request a reminder through `elecnix/pi-schedule`. `schedule_add` writes a due time and a text to the calling session's own file, `~/.pi/agent/schedules/<session-id>.json`, and the pi process delivers the text when the time comes.

A timer inside that one pi process delivers once and stops when the session ends.

Bellwether has no timer of its own. `agent_spawn`, `agent_send`, `request_retirement` and the watch plugins run only when a caller invokes them, and no daemon task runs at a set time.

The operator asked for a job that spawns an agent on a schedule. Each tick reuses the agent started by the last tick, if that agent still runs, and starts a new one only when it doesn't. The agent leaves when its brief says it should, in his words "Please retire when X happens."

That request joins two things that live apart today: a clock, and the part of Bellwether that starts and finds agents. Below, the decisions settle which side runs the clock and what a job records. They also settle how a tick chooses between a message and a spawn, and how it delivers that message. Two more decisions cover what ends an agent that never retires and which tool an agent calls.

## Terms

- **Job.** A scheduled spawn. Its record contains the name, schedule, spawn spec, brief, end, and the agent its last spawn started.
- **Owner.** The session that created the job, by its registry id `<harness>-<session>`. A spawned agent is a child of the owner.
- **Tick.** One due time of a job.
- **Current agent.** The child that the job's last spawn started, by the child id that spawn returned.
- **Spawn spec.** What `agent_spawn` needs to start the agent: kind, machine, route or model, working directory, workspace.
- **Target.** Which agent a job ticks: a child the job spawns, or the session that set the job.
- **Group.** Every job one session set for itself. A group has one current agent.

## Decisions

1. **The daemon runs the clock.** The Bellwether daemon already keeps the records, the spawn path and the liveness evidence that a tick needs. It also runs as a systemd user unit or a launchd job on the machines that matter.

2. **Each job is one JSON file.** Writes go through the store interface to one JSON file per job under `~/.bellwether/schedules/`, mode 0600. Each record keeps the child id returned by its spawn. A job never finds its agent by name, so two jobs never share an agent. The child id is the only handle a job has on its agent.

3. **A tick spawns only with proof that the current agent ended.** Every tick needs that proof before it spawns, because a spawn beside a live agent costs more than a missed one. A recorded exit or a retirement is such proof. So is a herdr reply that no longer lists the child's pane, or shows its shell in the foreground there, while no pane holds the session and no adapter of that session connects to the daemon. An answer of "cannot know" holds the tick, and the tick doesn't spawn.

4. **A tick message gives its due time and the job's tick text, and a job keeps at most one unread tick.** A per-job lock and a `pending` mark written before each spawn stop two ticks from starting two agents.

5. **The brief specifies the retirement condition, and Bellwether enforces the end.** A job needs an `until`, which is any future date or `never`. When the date passes, Bellwether sends the agent a last message and stops the agent an hour later, unless the agent still holds work. When three spawns in a row end without a report, the daemon pauses the job.

6. **Three built-in tools, `cron_add`, `cron_list` and `cron_remove`, plus `bellwether cron` for a person.** `cron_add` refuses a machine the daemon has no route to, a job with no end, a period under five minutes, and a caller that may not spawn.

7. **An agent can set a job for itself, and a flag says whether a replacement follows it.** The operator added this on 2026-12-12 ([#809](https://github.com/elecnix/bellwether/issues/809)). With `target: "self"` on `cron_add`, the calling session becomes its job's current agent. All such jobs of one session form a group with one current agent. With `respawn`, a tick that has proof the agent ended starts one replacement for the whole group.

The sections below give each decision its reason and its cost.

## Options for the clock

Each placement in the table gets three tests: a daemon restart, a machine reboot and an owning-session end.

| Shape | Daemon restart | Machine reboot | Owning session ends |
|---|---|---|---|
| A schedule inside the Bellwether daemon | Jobs reload from disk; one catch-up tick per job that came due while it was down | Runs again once the daemon's unit starts it | Jobs keep running; reports wait in the owner's outbox |
| A systemd user timer per job | Unaffected, but each tick has to call a daemon to spawn | Runs again with the user manager, and `Persistent=true` catches up | Unaffected |
| pi-schedule jobs re-armed by a resident keeper session | Unaffected, but the keeper's spawn call fails until the daemon is back | Stops until someone resumes the keeper | Stops with the keeper |

**The choice is the daemon.** Each tick checks an agent's liveness and then acts on it. The daemon already keeps the records, the spawn path and the liveness evidence that a tick needs. Every step runs inside the daemon, against records that only the daemon writes. A clock outside the daemon would make a call for each step, and the answer could be out of date before the next call.

A systemd timer also belongs only to Linux. The Mac would need a launchd job per scheduled spawn, and each one would mean a unit file to name, write, load and remove. A unit left behind by a removed job is one more thing a person cleans by hand.

Building the keeper costs least, since pi-schedule already has a store and a timer. But it adds a session whose only purpose is to keep running, and pi-schedule has no repeating job: the keeper would re-arm each tick by hand. Its timer ends with that session. The operator wants to leave that failure behind.

**What the choice costs.** Without a service manager, the daemon runs only while a session stays connected. The first connection from a session starts the daemon, and the daemon exits once every session disconnects. On such a machine, jobs tick only while a session stays connected.

`bellwether doctor` names every job on a machine whose daemon has no service manager, using `serviceJobOf` in `src/daemon/service-unit.ts`, and `cron_add` says the same in its reply. A daemon that runs jobs stays up without any session.

A daemon restart, from an upgrade or a crash, doesn't lose any job.

On start, the daemon reads every job file. For each job whose due time passed while the daemon was down, the daemon runs one tick. That tick's text says how many due times it missed and since when. The daemon computes the next due time from now.

A per-job lock in the tick section keeps the old and the new daemon from both running one tick during an upgrade hand-over (`docs/daemon-swap.md`).

pi-schedule keeps its own role: a reminder to the session that set it. It does not grow a repeating job or a spawn.

## The job record

Writes go through the store interface in `src/core/store/`, which saves each job to `~/.bellwether/schedules/<job id>.json`, one file per job. The files backend is the only one today, and the job cases go in the shared conformance suite, so a later backend inherits them. With the file backend, the directory gets mode 0700 and each file mode 0600, whatever the umask, because a brief can carry repository names and a route can point at a key file. Issue [#487](https://github.com/elecnix/bellwether/issues/487) was the same fault for parent records, outboxes and spools, and they now take the same modes.

```json
{
  "version": 1,
  "id": "j-7c2d10aa",
  "name": "nightly-triage",
  "owner": "pi-01a21a27-7c4f-7700-b9d6-5ed4a695d25a",
  "createdAt": "2026-12-04T15:00:00Z",
  "schedule": { "cron": "0 7 * * 1-5", "zone": "America/Toronto" },
  "until": "2026-12-31T23:59:00Z",
  "spawn": {
    "kind": "pi",
    "machine": "hawthorne",
    "via": "claude-tier",
    "model": null,
    "cwd": "/home/nicolas/Source/bellwether/main",
    "workspace": "new",
    "workspace_label": "triage"
  },
  "brief": "Triage the issues opened since your last tick ...",
  "retireWhen": "the issue list holds no untriaged issue",
  "tickText": "Triage what arrived since the last tick.",
  "current": { "childId": "c-41", "session": "01a2...", "spawnedAt": "2026-12-04T12:00:03Z", "tick": 3 },
  "pending": null,
  "nextDueAt": "2026-12-05T12:00:00Z",
  "unreadTick": null,
  "coalesced": 0,
  "spawnsWithoutReport": 0,
  "state": "active",
  "history": [
    { "tick": 3, "dueAt": "2026-12-04T12:00:00Z", "action": "spawned", "childId": "c-41", "evidence": "exited" }
  ]
}
```

- `name` matches `[a-z0-9-]{1,32}` and is unique among the owner's jobs. Spawned children get the name `<name>-<tick>`, so they are unique among the owner's children too.
- `schedule` is either a five-field cron expression with a time zone, or `{ "every": "15m" }`. Computing `nextDueAt` falls to the daemon, which writes it, so a reader never parses cron to learn when a job fires next.
- `spawn` takes the same names `agent_spawn` takes, and nothing outside them. For a route, set `via` with an optional `model` tier, or set a bare `model` together with its `provider`. Where a route needs `key_file`, the job keeps only the path. Each spawn reads the file, as `agent_spawn` does.
- `current` is the only link between a job and an agent: it holds the child id the last spawn returned.
- A spawn in flight leaves its mark in `pending`, described in the tick section.
- `history` keeps the last 50 ticks, each recording its action and the evidence for that decision.
- `state` takes one of `active`, `paused` or `ended`. An ended job remains readable for seven days, then the prune removes it, as it does for archived children.

**Each job links to one agent.** A job finds its agent by `current.childId` and by nothing else. Names are only labels. Two of an owner's jobs can't share a name. Jobs of different owners spawn children under different parent records, so neither reaches the other's agent.

A person who resumes or adopts a job's child elsewhere breaks the link on purpose. When the child record moves, the job's next tick finds the id under no record. The tick reads that as "cannot know" and holds rather than spawning a second copy.

## Each tick

A tick runs in five steps, inside the job's lock.

1. **Lock.** The daemon takes `withChildLock` from `src/core/child-lock.ts` under the key `schedule:<job id>`. A second tick for the same job, from a slow previous tick or from a second daemon during a hand-over, fails the lock at once, and the daemon records it as `coalesced`. The daemon takes over the lock only when its holder's process has exited or the lock is older than five minutes, as for a resume.

2. **Pending spawn.** If `pending` has a value, an earlier spawn started and never recorded its result. The tick looks for a child of the owner whose spawn time falls after `pending.startedAt` and whose name is `<name>-<pending.tick>`. If it finds one, it adopts that id as `current` and clears `pending`, in one write. If it finds none after five minutes, it clears `pending` and continues. Until those five minutes pass, the mark belongs to a spawn that may still be writing its record, so the tick holds.

3. **Liveness.** The tick reads the current agent's liveness, described below.

4. **Act.** Alive: deliver the tick. Ended: write `pending`, spawn, write `current`, clear `pending`. Cannot know: hold.

5. **Record.** Append to `history`, compute `nextDueAt`, release the lock.

Writing `pending` before the spawn stops two agents from starting in the same second. The lock serializes ticks within one daemon, and across a hand-over too. If the daemon crashes after the spawn but before it writes `current`, `pending` stays set. Step 2 of the next tick then finds the orphaned child and adopts it instead of spawning a copy. A spawn that fails leaves its mark where it stands, so the same step finds a start that closed its tab and lost its record, and the tick doesn't start a second child.

### Liveness, made exact

The `bellwether agent ancestry` command already reports this. `ancestry()` in `src/core/ancestry.ts` gives each session `alive` as `true`, `false` or `null`, along with the evidence. A tick uses that value for the current agent's session, and it adds one more check for the ambiguous case.

| Evidence | Meaning | Tick does |
|---|---|---|
| `connected` | The child's adapter holds a connection to the daemon | Deliver |
| `watched` | The parent's herdr subscription watches the child's pane, and herdr has not reported it gone | Deliver |
| `exited` | The record contains an exit | Spawn |
| `retireRequestedAt` or `retiredAt` set on the record | The child asked to retire, or something stopped it | Spawn |
| `unwatched`, `disconnected` or `stale` | The daemon cannot know | Ask herdr, below |
| `current.childId` matches no record | Moved, adopted elsewhere, or pruned past its archive | Look in the archive; an archived child counts as exited, anything else holds |

A child record alone doesn't prove the agent runs. Issue [#552](https://github.com/elecnix/bellwether/issues/552) shows a child whose `parent_report` vanished after a daemon upgrade while its session still ran, and a record with no exit is what such a child looks like. A pane alone doesn't prove it either: panes vanish with a herdr restart, and a pane can keep a shell running after its harness exits. Each one needs the other before the tick can decide.

For the ambiguous case, a tick asks herdr on the child's machine once, through `herdrView` and `paneHolding` in `src/core/pane-fate.ts`, and it looks at the record's own pane before it relies on a session. herdr leaves the session out for a harness that keeps its own store, such as Codex, OpenCode, Kilo or Cline. A Claude Code or pi child also takes a new session after `/clear` or `/new`. So a session found in no pane never proves on its own that the child ended. The tick decides as follows:

- herdr answers and a pane holds the child's session: alive. Deliver.
- herdr answers, and an agent of another kind than the record's runs in the child's pane: hold. herdr names the kind it detected, and a Codex child's pane that now runs Claude Code holds another agent.
- herdr answers, and an agent of the record's kind runs in the child's pane without a reported session: alive. Deliver.
- herdr answers, and an agent runs in the child's pane under another session: hold. A `/clear` in place and another agent in a reused pane id give herdr the same answer. The hold notice tells the owner, and a later change that carries the new session to the record through the adapter's hello lifts this hold.
- herdr answers, no pane holds the session, and herdr no longer lists the child's pane or `pane.process_info` shows its shell in the foreground there: ended. Spawn.
- herdr answers, herdr doesn't detect an agent in the child's pane, and `pane.process_info` puts a program other than the shell in front: send the tick through the path `agent_send` takes, so herdr's own answer decides. herdr 0.9.5 refuses such a pane with `agent_not_found` and types nothing. A run still inside its start waits for herdr to list it instead, but a tick only ever sends to a run whose start has ended. There the tick holds, and the job stops counting that message as unread. The hold counts toward the owner's notice like any other. That notice gives the remedy: a pane still starting clears at the next tick, and for a child the owner knows still works, `agent_restart` or `agent_stop` (issue [#735](https://github.com/elecnix/bellwether/issues/735)).
- herdr does not answer, the machine is not reachable, or `pane.process_info` does not say what holds the pane: hold.

A held tick waits. The daemon records it with its evidence, and the next tick asks again.

When three ticks in a row hold, or one hour passes while holding, whichever is later, the daemon sends the owner one event with the job, the child and the evidence. `bellwether doctor` lists the job until a tick decides. Spawning on doubt would start a second agent beside a live one, which costs more than a missed tick.

### Delivering a tick

A tick that finds the agent alive calls the same path as `agent_send` and sends one message:

```text
Tick 4 of job nightly-triage, due 2026-12-05 07:00 America/Toronto, sent 07:00:02.
Triage what arrived since the last tick.
When the issue list holds no untriaged issue, call request_retirement.
```

The message includes the due time, the send time and the job's `tickText`. It also repeats the retire condition, so an agent that compacted its context still has it. A catch-up tick after downtime adds one line saying how many due times it covers.

**At most one unread tick.** The job saves the id of its latest tick message in `unreadTick`. Before it sends, a tick reads that message's word from the delivery record, as `agent_list` shows it (`docs/messages.md`, "What happened to a message").

When the word is `sending`, `held`, `pushed`, `in doubt` or `typed`, the earlier tick is still unread by the model. The new tick isn't sent. Instead, the job counts it in `coalesced`, and the next tick that sends says how many ticks it stands for. When the word is `read` or `undelivered`, the tick sends.

Bellwether counts `typed` as unread, because it cannot tell when the model reads a typed line, and a second typed tick would appear in the same input box. One turn since the line went shows the model was there, because the child's status carries the moment it last worked. With no such turn the tick reads the message as unread, which misses a tick rather than doubling one. A message the daemon never answered for, still in `sending` past five minutes, counts as never sent. A daemon that stopped between the push and its answer leaves that word behind with no later change to it, so the next tick sends instead of coalescing behind it.

A tick that finds the agent working still sends. The adapter queues the message at the next tool-call boundary, as it queues every message to a child.

### Spawning

A tick that finds the agent ended spawns a child of the owner with the job's spec. Bellwether calls the spawn path for the owner. The owner's session can stay disconnected. Reports from the child wait in the owner's outbox, as they do for any parent that is not running.

The spawned brief is the job's `brief` followed by a section Bellwether writes:

```text
You were started by the scheduled job nightly-triage, tick 3.
Further ticks arrive as messages while you run.
Retire when the issue list holds no untriaged issue: call request_retirement, then close your tab.
If you make a worktree, name it as worktree on request_retirement.
The job ends at 2026-12-31T23:59:00.000Z. Then you get one last message, and an hour later Bellwether stops you, unless your worktree holds uncommitted or unpushed work or an open pull request.
```

The job never sets `owns_worktree`. A job's `cwd` is a directory that existed before the job, such as a repository's main checkout.

A worktree the child makes belongs to the child, which names it at retirement. `request_retirement` already offers that path through its `worktree` argument, so the outcome doesn't depend on a spawner remembering a flag.

On 2026-12-04, three agents of one burst could not retire, because their spawner never declared their worktrees with `owns_worktree`. A job removes that declaration from the spawner entirely.

## A job an agent sets for itself

The first six decisions describe an owner that schedules work for a child. The operator's second case turns that round: someone asks an agent to repeat a task it has done once. Because it knows how, the agent sets up the job itself, and the ticks come to it.

`cron_add` takes `target`, which is `self` or one of the caller's own children. Another session's child is never a target. While the target runs, each tick goes to it as a message and no spawn happens.

`cron_add` with `target: "self"` writes a job whose `current` is the calling session, and its first tick doesn't spawn. Each tick reaches that session as a `schedule` event in its own spool, which is the path a job's notice to its owner takes today. The liveness table above says whether the session still runs.

**Several jobs, one agent.** One session may set an hourly job, a daily one and a weekly one. They all belong to one group, keyed by that session's registry id in the field `group`. Each job keeps its own schedule, its own tick text and its own unread tick. The group keeps the one thing they share: the current agent. A write to it takes the lock `schedule-group:<group>`, and one store call changes every job of the group.

**The flag.** `respawn` says what happens once the agent has ended. Without it, proof of the end closes the job, as an owner's retirement does. With it, the job keeps running after the agent ended. The operator wants that for an agent retired on purpose to test the respawn, and for one that a mistake or a bug stopped.

Once any job of the group ticks and finds proof of the end, that tick starts one replacement. Under the group lock it reads `current` again, and it doesn't start an agent when another job of the group already did. So jobs that fall due in the same second start one agent between them.

A job on a child has no group. Its replacement starts fresh from the brief, and two jobs never each replace one child.

**The replacement resumes before it spawns.** Only the session that set the job knows the task, so the tick resumes it when its transcript is still on its machine, through the path `agent_spawn` takes with `resume`. When the transcript no longer exists, or the retirement removed its directory, a new agent starts from the job's `brief` in the job's `cwd`. For that reason `cron_add` refuses `respawn` without a brief and a spawn spec. The spawned brief gets the section Bellwether writes for any job's child, and one more line that points to the knowledge entry of the session before it.

From then on the replacement stands where the first agent stood. The group's jobs give it as `current`, so it may remove or extend them, and it may add one.

**Who holds the replacement.** It takes its predecessor's place. When a session held the predecessor, and that session's record still stands and hasn't retired, the replacement is that session's child. The parent then sees it in `agent_list` and can stop it. Without such a session, the job's own record holds the replacement. `holder` gains the value `schedule`, and every reader goes through `src/core/holder.ts`. `cron_list` and `bellwether cron list` show such an agent, and no session's `agent_list` does.

**Leaving on purpose.** Bellwether doesn't refuse a retirement or a stop of an agent with `respawn` jobs, because the flag exists for the stop nobody planned. Instead the reply to `request_retirement` and to `agent_stop` names each such job. It says a replacement starts at the job's next tick, and that `cron_remove` ends the job first.

The limits of a spawning job hold for these jobs too. `until` is any future date or `never`, and the group's current agent may change it. Each period is five minutes or more, and one session keeps at most ten jobs. The group pauses after a third replacement in a row ends without a report.

## Retirement and the end of a job

"Please retire when X happens" is a sentence in a brief. X is whatever the owner wrote, so no check can verify it. Bellwether doesn't enforce X. It enforces the end of the job and caps the cost of an agent that never retires.

- **A job ends on the date it names, or runs until removed.** The job needs an `until`: any future date, or `never`. `cron_add` refuses a job without one. When `until` passes, the job's state changes to `ended`. The owner hears of it first, then the record ends, then the current agent gets one last message. An hour later the daemon stops that agent if it still runs, with or without the owner's session online, and the owner gets one event either way. The owner extends a job by calling `cron_add` again with the same name and a later `until`, which cancels a stop still due and keeps the agent. That call needs a live session, and it waits for the job's lock, so it never lands half way through a stop.
- **The daemon never forces the stop.** It takes `agent_stop` without force, after checks for a turn in progress, a change or stash in the worktree, commits on no remote, and an open pull request. When a check refuses, the agent keeps running and the job remains ended. The owner's event quotes the check and points at `agent_stop` for the owner to call. A timer never destroys work that a person's own `agent_stop` would have kept. `model/JobStop.tla` checks the stop across two daemons.
- **The owner's retirement ends its jobs, except a job with `respawn` that the owner set for itself.** The retirement leaves such a job active, so its next tick starts a replacement. The job's own record holds that agent, because the session that held the old one has retired, as the section above describes.
- **For every other job, the retirement ends it.** Retiring the owner removes its watches and, in the same pass, ends its jobs with the same last message; what becomes of each agent then follows the retirement's `children` answer, since the daemon doesn't stop it. An owner that only exits, without retiring, keeps its jobs.
- **The prune removes an ended job a week after it ended.** Until then `cron_list` shows it. A job whose stop is still due stays, whatever its age.
- **A crash loop pauses the job.** `spawnsWithoutReport` counts spawns in a row whose child ended without one `parent_report`. The tick adds to that count in the write that gives the next child its id, so a tick that stops between the two counts it once. At three the tick pauses the job in the write that records it, the owner gets one event with the job name and the count, and ticks stop spawning until the owner calls `cron_add` again or a person runs `bellwether cron resume <name>`. This is the same three-strikes rule a parent applies to an executor.
- **An agent that never retires** keeps receiving ticks, and that is the intended behaviour: the job has one agent at a time. It costs one pane and one idle session until `until`, and never more than one, because a tick never spawns beside a live agent. `cron_list` shows how long the current agent has run and when it last reported, so an owner sees an agent that stopped doing anything useful.

## The tools

`src/integrations/tool-definitions.ts` defines three built-in tools, and `src/daemon/features.ts` lists them, so an older daemon hides them. Plugins cannot take the `cron_` prefix, which joins `agent_` and `watch_` on the reserved list.

`cron_add` creates a job.

```text
cron_add name=nightly-triage cron="0 7 * * 1-5" zone=America/Toronto until=2026-12-31
  kind=pi machine=hawthorne via=claude-tier cwd=/home/nicolas/Source/bellwether/main
  brief=@... retire_when="the issue list holds no untriaged issue" tick_text="Triage what arrived since the last tick."
```

It refuses exactly what `agent_spawn` refuses for the job's first agent, because `src/core/cron-preflight.ts` calls `spawnPreflight` in `src/core/spawn.ts`, the preflight `agent_spawn` runs. That covers an unknown `machine`, `kind` or `via`, and a caller at its depth ceiling. The authority table lacks a spawn act.

It also refuses what belongs to the job alone, each with a sentence that says what to pass instead:

- a `cwd` that does not exist on that machine;
- no `until`, or an `until` already past;
- `respawn` on a job with no `target`, or without a brief, a kind and a working directory;
- a `target` that is neither `self` nor one of the caller's children;
- a schedule whose period is under five minutes, or a cron expression that never matches a time before `until`;
- an owner that already holds ten jobs that are active or paused.

`cron_list` shows the caller's jobs: name, schedule, next due time, `until`, state, current agent with its liveness evidence, the last tick's action, `coalesced` and `spawnsWithoutReport`. A person runs `bellwether cron list` to see every job on the machine. `cron_remove name=<name>` ends a job at once, with the same last message to the current agent, and leaves that agent running. With `stop_agent=true` it also stops the agent. A person runs `bellwether cron remove <id>`.

Jobs fire on the owner's daemon, that is, the machine where `cron_add` ran. The spawned agent runs on `spawn.machine`, which may differ, as with any spawn.

## Repository rules the work follows

- `src/core/schedules.ts` writes every job record, and `test/unit/schedule-owner.test.ts` fails on a write anywhere else, on the shared scan in `test/fixtures/field-owner.ts`.
- A group's current agent is a mutation too. `model/Schedule.tla` gains the group: it has at most one live agent, and two jobs whose ticks fall together start one replacement. A calibration without the group lock starts two.
- A job's states and the tick's steps are mutations, so `model/Schedule.tla` lands with the first pull request that writes a job. The model checks that a job has at most one live agent, and that a tick spawns only after it clears `pending`. It also checks that a job in state `ended` never starts a child, and that a tick on hold leaves `current` unchanged.
- The clock adds a daemon timer beside the classifier's settle times and the stuck threshold. The timer wakes on a due time and doesn't poll herdr. A tick asks herdr once, in the ambiguous case. The daemon skips its idle exit while a job is active, as it does for a watch.
- Each wire change goes in `FEATURES` in `src/daemon/features.ts`. A pull request that changes behaviour gets its link in the draft GitHub release.

## Out of scope

- pi-schedule stays as it is. A reminder to the session that set it remains there.
- Bellwether leaves the retire condition to the agent, the only party that can tell whether X happened.
- Without a running daemon, jobs wait. `bellwether doctor` names that case.
- A job never ticks another session's child, and two spawning jobs of one owner never share an agent. Either would need a rule for who may put a tick into someone else's agent.
- Moving a job to another machine needs a new `cron_add` there. A teleport or a move of the owner leaves its jobs on the daemon that runs them, and `cron_list` on the new machine says where they run.

## Delivery plan

1. **Job store and daemon clock**, [#628](https://github.com/elecnix/bellwether/issues/628). The store interface and its files backend gain job operations, with cron and interval parsing and `nextDueAt`. A daemon start runs one catch-up tick per overdue job. Each tick takes a per-job lock, and doctor warns about a daemon with no service manager. Tests drive an injected clock.

2. **Tick decision**, [#629](https://github.com/elecnix/bellwether/issues/629). Liveness comes from `ancestry()` with the herdr check. On top of it sit the `pending` write-ahead, the spawn on the owner's behalf, delivery through the `agent_send` path, unread coalescing, the held-tick event, and the crash-loop pause.

3. **Tools and CLI**, [#630](https://github.com/elecnix/bellwether/issues/630). `cron_add`, `cron_list`, `cron_remove` and `bellwether cron` arrive with their refusals, the reserved prefix, and `docs/scheduled-spawns.md` for a user.

4. **Ending a job**, [#631](https://github.com/elecnix/bellwether/issues/631). It covers `until`, the last message, the stop an hour later, the owner-retirement cascade, the brief section, and the seven-day prune of ended jobs.

5. **A job an agent sets for itself**, [#809](https://github.com/elecnix/bellwether/issues/809). `cron_add` takes `target` and `respawn`. Each job record gains `group`, and one store call writes a group's current agent. On proof of an end, a tick resumes the first session or spawns from the brief. The replacement goes to its predecessor's holder or to the job's record. Retirement and `agent_stop` name the jobs that will bring an agent back.
