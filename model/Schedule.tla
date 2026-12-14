---- MODULE Schedule ----
\* The daemon's clock over a scheduled job (docs/design/scheduled-spawns.md,
\* issues #628 and #629). The daemon wakes on a due time, takes the job's lock,
\* decides between a message and a spawn, and records the tick with its next
\* due time. Two daemons meet during a hand-over, and a daemon can stop at any
\* step, which leaves the pending mark a spawn wrote.
\*
\* The spawn is three writes, not one: the mark, the child, and the record that
\* names it and clears the mark. A crash between the last two leaves a child
\* nothing records, which is the window the mark exists for: the tick that
\* follows finds the mark and adopts that child rather than starting a second
\* one. A spawn that fails leaves the mark where it stood, so the next tick
\* either adopts the child it started or clears the mark once the record shows
\* that nothing started.
\*
\* A tick message is two writes as well: the id the job keeps for it, then the
\* message on the child's record. The id goes first, so a crash between the
\* two leaves an id naming no message, which the next tick sends again, and
\* never a message no id names, which the next tick would send beside.
\*
\* herdr can refuse a tick message, as it does for a pane where it lists no
\* agent (issue #735). Nothing reaches the child, so the job stops naming the
\* message as unread, and the refusal holds like any other hold, so its streak
\* reaches the owner's notice. A run herdr has not listed yet is still
\* starting, and a send to it waits for the listing rather than refusing, so
\* only a run herdr listed can take the refusal.
\*
\* A hold that reaches its threshold writes one notice to the owner's spool,
\* keyed by the streak, before the tick records that it told the owner. A
\* crash between the two writes the notice again under the same key, which the
\* spool takes once. A crash loop pauses the job in the write that records
\* the tick.
\*
\* A session or a person acts on the job outside the clock (issue #630), and
\* neither takes the job's lock. Remove ends the job from active or paused.
\* Replace makes the job active again from any state, under a new schedule
\* whose next due time comes after now, and keeps the agent `current` names
\* and the pending mark, because a child the mark stands behind may still run.
\*
\* A session may set several jobs for itself (issue #809). They form a group
\* that shares one current agent, and once that agent has ended with respawn
\* set, the next tick of any of them starts the one replacement. Their ticks
\* serialize on one group lock. The group is a machine of its own below, with
\* two jobs and its own variables, which runs in place of the single job when
\* Group is set. It has the lock, the read of the shared agent, the mark, the
\* spawn, the record that names the child for every job, and a daemon that
\* stops between any two of them.
\*
\* The questions are which order of the steps can start a second agent, spawn
\* a child under a job that has ended or paused, move `current` on a tick that
\* held, serve one due time twice, leave two tick messages unread, keep a
\* refused message as unread, tell the owner about one hold twice, and let a
\* streak pass its threshold without telling the owner.
EXTENDS Naturals, FiniteSets

\* D is how many due times this run has. NoLock is a daemon that ticks without
\* taking the job's lock. IgnoreState is a tick that does not read the job's
\* state. SpawnOnDoubt is a tick that spawns when it cannot know whether the
\* agent still runs. SpawnEarly spawns before it writes the pending mark.
\* HoldMovesCurrent clears `current` on a tick that held. NoAdopt is a tick
\* that leaves a mark standing instead of adopting the child it finds.
\* SendFirst sends a tick message before the job keeps its id. NoCoalesce
\* sends a tick while the last one is unread. NoReceipt writes the hold notice
\* without the key that makes a second write of it a no-op. HoldNotice is how
\* many holds in a row tell the owner. RefusalKeptUnread keeps a refused
\* message as the job's unread tick, which main did by calling it in doubt.
\* RefusalSkipsNotice records a refused delivery as a hold without the notice
\* step, which main did by returning before the streak's notice.
\* RefuseBeforeListed refuses a run herdr has not listed yet, which loses a
\* message sent while the run starts. ReplaceClearsCurrent is a replace that
\* forgets the agent the job runs. RemoveClearsMark is a removal that drops the
\* pending mark, which the first draft of cron_remove did. Group runs the group
\* of jobs in place of the single job, and NoGroupLock ticks a group's jobs
\* without the lock they share.
CONSTANTS D, NoLock, IgnoreState, SpawnOnDoubt, SpawnEarly, HoldMovesCurrent, NoAdopt,
          SendFirst, NoCoalesce, NoReceipt, HoldNotice, RefusalKeptUnread, RefusalSkipsNotice,
          RefuseBeforeListed, ReplaceClearsCurrent, RemoveClearsMark,
          Group, NoGroupLock

Daemons == {"a", "b"}
Children == {"c1", "c2"}
Due == 0..(D - 1)

\* now: the clock, as an index into the due times that have come.
\* next: the due time the record holds, or D when it holds none left.
\* jobState: active, paused or ended.
\* lock: the daemon whose tick holds the job's lock, or "none".
\* alive: the daemons that run.
\* stage: where each daemon stands in its tick: idle, read, marked, spawned,
\*   msgmarked, sent, held, refused, told, or record.
\* readDue: the due time the daemon read.
\* foundMark: the daemon's tick began with a pending mark standing.
\* pending: the spawn mark, a due time or D for no mark.
\* current: the child id the record names, or "none".
\* live: the agents that run now.
\* lastSpawned: the child the newest spawn started, which the record is about to name.
\* spawnedWithoutMark: a child appeared before the pending mark stood.
\* spawnedWhileEnded: a child appeared while the job had ended.
\* spawnedWhilePaused: a child appeared while the job was paused.
\* coveredBy: how many ticks served each due time.
\* holding: a tick that could not decide, and the `current` it read.
\* spawns: how many children this run started.
\* msgMark: the tick message the job keeps an id for: "none", "written" for an
\*   id that names no message yet, or the child whose record holds that message.
\* markUnread: the message msgMark names is unread on its child.
\* unread: how many tick messages each child holds unread.
\* refusedUnread: the job names a message herdr refused as its unread tick.
\* listed: the children herdr lists in their panes; a new run starts unlisted.
\* lostWhileStarting: herdr refused a message to a run it had not listed yet.
\* holds: how many ticks in a row recorded a hold.
\* told: the hold streak's record says the owner was told.
\* noticeKept: the owner's spool holds the notice for this streak.
\* notices: how many notices for this streak reached the owner.
VARIABLES now, next, jobState, lock, alive, stage, readDue, foundMark, pending, current,
          live, lastSpawned, spawnedWithoutMark, spawnedWhileEnded, spawnedWhilePaused,
          coveredBy, holding, heldCurrent, spawns, msgMark, markUnread, unread, holds,
          told, noticeKept, notices, refusedUnread, listed, lostWhileStarting

vars == <<now, next, jobState, lock, alive, stage, readDue, foundMark, pending, current,
          live, lastSpawned, spawnedWithoutMark, spawnedWhileEnded, spawnedWhilePaused,
          coveredBy, holding, heldCurrent, spawns, msgMark, markUnread, unread, holds,
          told, noticeKept, notices, refusedUnread, listed, lostWhileStarting>>

\* The group's variables. gCur: the agent every job of the group names. gLive:
\* the agents of the group that run. gUsed: every agent the run has had.
\* gStage: where each job's tick stands: idle, locked, read, marked or spawned.
\* gMark: the job's pending mark stands. gBorn: the child that mark's spawn
\* started. gLock: the job whose tick holds the group lock. gStarts and gEnds:
\* how many replacements started and how many agents ended.
VARIABLES gCur, gLive, gUsed, gStage, gMark, gBorn, gLock, gStarts, gEnds

gvars == <<gCur, gLive, gUsed, gStage, gMark, gBorn, gLock, gStarts, gEnds>>

Jobs == {"j1", "j2"}
Agents == {"g0", "g1", "g2"}

\* The variables a tick's message and hold steps leave alone.
msgVars == <<msgMark, markUnread, unread, refusedUnread, listed, lostWhileStarting>>
holdVars == <<holds, told, noticeKept, notices>>

GInit ==
  /\ gCur = "g0"
  /\ gLive = {"g0"}
  /\ gUsed = {"g0"}
  /\ gStage = [j \in Jobs |-> "idle"]
  /\ gMark = [j \in Jobs |-> FALSE]
  /\ gBorn = [j \in Jobs |-> "none"]
  /\ gLock = "none"
  /\ gStarts = 0
  /\ gEnds = 0

Init ==
  /\ GInit
  /\ now = 0
  /\ next = 0
  /\ jobState = "active"
  /\ lock = "none"
  /\ alive = [d \in Daemons |-> TRUE]
  /\ stage = [d \in Daemons |-> "idle"]
  /\ readDue = [d \in Daemons |-> 0]
  /\ foundMark = [d \in Daemons |-> FALSE]
  /\ pending = D
  /\ current = "none"
  /\ live = {}
  /\ lastSpawned = "none"
  /\ spawnedWithoutMark = FALSE
  /\ spawnedWhileEnded = FALSE
  /\ spawnedWhilePaused = FALSE
  /\ coveredBy = [i \in Due |-> 0]
  /\ holding = FALSE
  /\ heldCurrent = "none"
  /\ spawns = 0
  /\ msgMark = "none"
  /\ markUnread = FALSE
  /\ unread = [c \in Children |-> 0]
  /\ refusedUnread = FALSE
  /\ listed = {}
  /\ lostWhileStarting = FALSE
  /\ holds = 0
  /\ told = FALSE
  /\ noticeKept = FALSE
  /\ notices = 0

\* The clock moves forward without the record moving with it, as it does
\* across a daemon restart or a suspended machine.
AdvanceClock ==
  /\ now < D - 1
  /\ now' \in (now + 1)..(D - 1)
  /\ UNCHANGED <<next, jobState, lock, alive, stage, readDue, foundMark, pending, current,
                 live, lastSpawned, spawnedWithoutMark, spawnedWhileEnded, spawnedWhilePaused,
                 coveredBy, holding, heldCurrent, spawns, msgVars, holdVars>>

\* The job reaches its end.
End ==
  /\ jobState = "active"
  /\ jobState' = "ended"
  /\ UNCHANGED <<now, next, lock, alive, stage, readDue, foundMark, pending, current, live,
                 lastSpawned, spawnedWithoutMark, spawnedWhileEnded, spawnedWhilePaused,
                 coveredBy, holding, heldCurrent, spawns, msgVars, holdVars>>

\* cron_remove, or `bellwether cron remove`: the job ends, from active or paused.
Remove ==
  /\ jobState \in {"active", "paused"}
  /\ jobState' = "ended"
  /\ pending' = IF RemoveClearsMark THEN D ELSE pending
  /\ UNCHANGED <<now, next, lock, alive, stage, readDue, foundMark, current, live,
                 lastSpawned, spawnedWithoutMark, spawnedWhileEnded, spawnedWhilePaused,
                 coveredBy, holding, heldCurrent, spawns, msgVars, holdVars>>

\* cron_add with replace: the same job, active again, next due after now, its
\* hold streak cleared. The agent and the mark stay.
Replace ==
  /\ now < D - 1
  /\ jobState' = "active"
  /\ next' = now + 1
  /\ current' = IF ReplaceClearsCurrent THEN "none" ELSE current
  /\ holds' = 0
  /\ told' = FALSE
  /\ noticeKept' = FALSE
  /\ notices' = 0
  /\ UNCHANGED <<now, lock, alive, stage, readDue, foundMark, pending, live, lastSpawned,
                 spawnedWithoutMark, spawnedWhileEnded, spawnedWhilePaused, coveredBy,
                 holding, heldCurrent, spawns, msgVars>>

\* An agent that ends is what a tick reads as "ended".
AgentEnds(id) ==
  /\ id \in live
  /\ live' = live \ {id}
  /\ UNCHANGED <<now, next, jobState, lock, alive, stage, readDue, foundMark, pending,
                 current, lastSpawned, spawnedWithoutMark, spawnedWhileEnded, spawnedWhilePaused,
                 coveredBy, holding, heldCurrent, spawns, msgVars, holdVars>>

\* herdr lists a run it detected; until then the run is still starting.
HerdrLists(id) ==
  /\ id \in live
  /\ id \notin listed
  /\ listed' = listed \cup {id}
  /\ UNCHANGED <<now, next, jobState, lock, alive, stage, readDue, foundMark, pending,
                 current, live, lastSpawned, spawnedWithoutMark, spawnedWhileEnded, spawnedWhilePaused,
                 coveredBy, holding, heldCurrent, spawns, msgMark, markUnread, unread, refusedUnread,
                 lostWhileStarting, holdVars>>

\* The agent's model reads the tick messages it holds, which the adapter's
\* receipt writes on its record.
AgentReads(id) ==
  /\ id \in live
  /\ unread[id] > 0
  /\ unread' = [unread EXCEPT ![id] = 0]
  /\ markUnread' = IF msgMark = id THEN FALSE ELSE markUnread
  /\ UNCHANGED <<now, next, jobState, lock, alive, stage, readDue, foundMark, pending,
                 current, live, lastSpawned, spawnedWithoutMark, spawnedWhileEnded,
                 spawnedWhilePaused, coveredBy, holding, heldCurrent, spawns, msgMark, refusedUnread, listed, lostWhileStarting, holdVars>>

\* Step 1: a daemon whose due time has come takes the lock and reads the record,
\* which tells it whether a mark from an earlier tick stands. The hold a crashed
\* tick left belongs to that tick, not this one.
Begin(d) ==
  /\ stage[d] = "idle"
  /\ alive[d]
  /\ next <= now
  /\ (NoLock \/ lock = "none")
  /\ lock' = d
  /\ holding' = FALSE
  /\ stage' = [stage EXCEPT ![d] = "read"]
  /\ readDue' = [readDue EXCEPT ![d] = next]
  /\ foundMark' = [foundMark EXCEPT ![d] = pending \in Due]
  /\ UNCHANGED <<now, next, jobState, alive, pending, current, live, lastSpawned,
                 spawnedWithoutMark, spawnedWhileEnded, spawnedWhilePaused, coveredBy,
                 heldCurrent, spawns, msgVars, holdVars>>

\* Step 2's other answer: the tick began with a mark standing and finds no child
\* for it, so it clears the mark and carries on as an ordinary tick. NoAdopt is
\* the tick that clears a mark a live child stands behind, and then starts a
\* second child beside it.
ClearMark(d) ==
  /\ stage[d] = "read"
  /\ alive[d]
  /\ foundMark[d]
  /\ (live = {} \/ NoAdopt)
  /\ pending' = D
  /\ foundMark' = [foundMark EXCEPT ![d] = FALSE]
  /\ UNCHANGED <<now, next, jobState, lock, alive, stage, readDue, current, live,
                 lastSpawned, spawnedWithoutMark, spawnedWhileEnded, spawnedWhilePaused,
                 coveredBy, holding, heldCurrent, spawns, msgVars, holdVars>>

\* Step 4, the agent still runs and its last tick message is unread: the tick
\* sends nothing and counts itself coalesced. NoCoalesce never takes this step.
\* A tick that began with a mark standing answers for it first, by Adopt or by
\* ClearMark, so it never reaches this step with that mark still down.
Coalesce(d) ==
  /\ stage[d] = "read"
  /\ alive[d]
  /\ ~foundMark[d]
  /\ ~NoCoalesce
  /\ current \in live
  /\ msgMark = current
  /\ markUnread
  /\ stage' = [stage EXCEPT ![d] = "record"]
  /\ UNCHANGED <<now, next, jobState, lock, alive, readDue, foundMark, pending, current,
                 live, lastSpawned, spawnedWithoutMark, spawnedWhileEnded, spawnedWhilePaused,
                 coveredBy, holding, heldCurrent, spawns, msgVars, holdVars>>

\* Step 4, the agent still runs and holds no unread tick: the job keeps the id
\* of the message it is about to send. SendFirst keeps it after the send.
\* The guard on SendFirst's second step only lets the id follow the message.
MarkMessage(d) ==
  /\ alive[d]
  /\ ~foundMark[d]
  /\ current \in live
  /\ \/ /\ stage[d] = "read"
        /\ ~SendFirst
        /\ (NoCoalesce \/ ~(msgMark = current /\ markUnread))
        /\ msgMark' = "written"
        /\ markUnread' = FALSE
        /\ stage' = [stage EXCEPT ![d] = "msgmarked"]
     \/ /\ stage[d] = "sent"
        /\ SendFirst
        /\ msgMark' = current
        /\ markUnread' = TRUE
        /\ stage' = [stage EXCEPT ![d] = "record"]
  /\ UNCHANGED <<now, next, jobState, lock, alive, readDue, foundMark, pending, current,
                 live, lastSpawned, spawnedWithoutMark, spawnedWhileEnded, spawnedWhilePaused,
                 coveredBy, holding, heldCurrent, spawns, unread, refusedUnread, listed, lostWhileStarting, holdVars>>

\* The message reaches the child's record unread, under the id the job keeps.
SendMessage(d) ==
  /\ alive[d]
  /\ ~foundMark[d]
  /\ current \in live
  /\ unread' = [unread EXCEPT ![current] = unread[current] + 1]
  /\ \/ /\ stage[d] = "msgmarked"
        /\ ~SendFirst
        /\ msgMark = "written"
        /\ msgMark' = current
        /\ markUnread' = TRUE
        /\ stage' = [stage EXCEPT ![d] = "record"]
     \/ /\ stage[d] = "read"
        /\ SendFirst
        /\ (NoCoalesce \/ ~(msgMark = current /\ markUnread))
        /\ stage' = [stage EXCEPT ![d] = "sent"]
        /\ UNCHANGED <<msgMark, markUnread>>
  /\ UNCHANGED <<now, next, jobState, lock, alive, readDue, foundMark, pending, current,
                 live, lastSpawned, spawnedWithoutMark, spawnedWhileEnded, spawnedWhilePaused,
                 coveredBy, holding, heldCurrent, spawns, refusedUnread, listed, lostWhileStarting, holdVars>>

\* herdr refuses the message the job keeps an id for, so nothing reaches the
\* child. The job stops naming it, unless RefusalKeptUnread keeps it as unread,
\* and the tick holds with `current` as it read it, through the notice step
\* unless RefusalSkipsNotice records it straight away.
RefuseMessage(d) ==
  /\ stage[d] = "msgmarked"
  /\ alive[d]
  /\ ~foundMark[d]
  /\ ~SendFirst
  /\ current \in live
  /\ (current \in listed \/ RefuseBeforeListed)
  /\ msgMark = "written"
  /\ lostWhileStarting' = (lostWhileStarting \/ current \notin listed)
  /\ msgMark' = IF RefusalKeptUnread THEN current ELSE "none"
  /\ markUnread' = RefusalKeptUnread
  /\ refusedUnread' = RefusalKeptUnread
  /\ holding' = TRUE
  /\ heldCurrent' = current
  /\ stage' = [stage EXCEPT ![d] = IF RefusalSkipsNotice THEN "refused" ELSE "held"]
  /\ UNCHANGED <<now, next, jobState, lock, alive, readDue, foundMark, pending, current,
                 live, lastSpawned, spawnedWithoutMark, spawnedWhileEnded, spawnedWhilePaused,
                 coveredBy, spawns, unread, listed, holdVars>>

\* Step 2: the tick began with a mark standing and finds a child it did not
\* record, so it adopts that child instead of starting a second one, naming it
\* and clearing the mark in one write.
Adopt(d) ==
  /\ stage[d] = "read"
  /\ alive[d]
  /\ ~NoAdopt
  /\ foundMark[d]
  /\ pending \in Due
  /\ live /= {}
  /\ current' = CHOOSE id \in live : TRUE
  /\ pending' = D
  /\ stage' = [stage EXCEPT ![d] = "record"]
  /\ UNCHANGED <<now, next, jobState, lock, alive, readDue, foundMark, live,
                 lastSpawned, spawnedWithoutMark, spawnedWhileEnded, spawnedWhilePaused,
                 coveredBy, holding, heldCurrent, spawns, msgVars, holdVars>>

\* Step 4, the agent has ended: the mark goes down first, unless SpawnEarly
\* writes it after the child. A tick that began with a mark standing never
\* spawns: what stands there is either the orphan of an earlier tick, which
\* Adopt takes, or a mark whose child never started.
WriteMark(d) ==
  /\ alive[d]
  /\ ~foundMark[d]
  /\ (jobState = "active" \/ IgnoreState \/ SpawnOnDoubt)
  /\ ((stage[d] = "read" /\ ~SpawnEarly) \/ (stage[d] = "spawned" /\ SpawnEarly))
  /\ pending' = readDue[d]
  /\ stage' = [stage EXCEPT ![d] = IF SpawnEarly THEN "spawned" ELSE "marked"]
  /\ UNCHANGED <<now, next, jobState, lock, alive, readDue, foundMark, current, live,
                 lastSpawned, spawnedWithoutMark, spawnedWhileEnded, spawnedWhilePaused,
                 coveredBy, holding, heldCurrent, spawns, msgVars, holdVars>>

\* The child starts. With SpawnEarly the mark is still to come, which is the
\* order the invariant PendingBeforeSpawn catches.
Spawn(d) ==
  /\ alive[d]
  /\ ~foundMark[d]
  /\ spawns < 2
  /\ (jobState = "active" \/ IgnoreState \/ SpawnOnDoubt)
  \* A spawn follows proof that the current agent has ended, unless a doubt spawns.
  /\ (SpawnOnDoubt \/ current = "none" \/ current \notin live)
  /\ ((stage[d] = "marked" /\ ~SpawnEarly) \/ (stage[d] = "read" /\ SpawnEarly))
  /\ LET id == IF spawns = 0 THEN "c1" ELSE "c2" IN
       /\ live' = live \cup {id}
       /\ lastSpawned' = id
       /\ spawns' = spawns + 1
       /\ spawnedWithoutMark' = IF (SpawnEarly /\ pending = D) THEN TRUE ELSE spawnedWithoutMark
       /\ spawnedWhileEnded' = IF jobState = "ended" THEN TRUE ELSE spawnedWhileEnded
       /\ spawnedWhilePaused' = IF jobState = "paused" THEN TRUE ELSE spawnedWhilePaused
       /\ stage' = [stage EXCEPT ![d] = "spawned"]
       /\ UNCHANGED <<now, next, jobState, lock, alive, readDue, foundMark, pending, current,
                      coveredBy, holding, heldCurrent, msgVars, holdVars>>

\* The record names the child and clears the mark in one write. A tick that
\* stops before this write leaves the child live under no record, which the
\* mark brings back to the next tick.
WriteCurrent(d) ==
  /\ stage[d] = "spawned"
  /\ alive[d]
  /\ pending \in Due
  /\ lastSpawned /= "none"
  /\ lastSpawned \in live
  /\ current' = lastSpawned
  /\ pending' = D
  /\ stage' = [stage EXCEPT ![d] = "record"]
  /\ UNCHANGED <<now, next, jobState, lock, alive, readDue, foundMark, live,
                 lastSpawned, spawnedWithoutMark, spawnedWhileEnded, spawnedWhilePaused,
                 coveredBy, holding, heldCurrent, spawns, msgVars, holdVars>>

\* Step 4, the tick cannot tell whether the agent runs: it holds, and `current`
\* stays where it was. HoldMovesCurrent clears it instead.
ActHold(d) ==
  /\ stage[d] = "read"
  /\ alive[d]
  /\ ~foundMark[d]
  /\ holding' = TRUE
  /\ heldCurrent' = current
  /\ current' = IF HoldMovesCurrent THEN "none" ELSE current
  /\ stage' = [stage EXCEPT ![d] = "held"]
  /\ UNCHANGED <<now, next, jobState, lock, alive, readDue, foundMark, pending, live,
                 lastSpawned, spawnedWithoutMark, spawnedWhileEnded, spawnedWhilePaused,
                 coveredBy, spawns, msgVars, holdVars>>

\* A hold that reaches the threshold, on a streak whose record has not said so,
\* writes the owner's notice under the streak's key. The spool takes a second
\* write under that key as a no-op, unless NoReceipt writes it without one.
\* The hour of the threshold is the unit tests' to check; here the count
\* decides, and a hold that reaches it must tell before it records.
ReachesNotice == holds + 1 >= HoldNotice

Notify(d) ==
  /\ stage[d] = "held"
  /\ alive[d]
  /\ ~told
  /\ ReachesNotice
  /\ notices' = IF noticeKept /\ ~NoReceipt THEN notices ELSE notices + 1
  /\ noticeKept' = TRUE
  /\ stage' = [stage EXCEPT ![d] = "told"]
  /\ UNCHANGED <<now, next, jobState, lock, alive, readDue, foundMark, pending, current,
                 live, lastSpawned, spawnedWithoutMark, spawnedWhileEnded, spawnedWhilePaused,
                 coveredBy, holding, heldCurrent, spawns, msgVars, holds, told>>

\* The covers and the next due time, as every recording step writes them.
Covered(d) == [i \in Due |-> IF i \in readDue[d]..now THEN coveredBy[i] + 1 ELSE coveredBy[i]]

\* Step 5: the tick records the due times it stood for, computes the next due
\* time from the clock now, and lets the lock go. A tick that held still moves
\* the due time on: its evidence is what the next tick reads. A hold adds to the
\* streak, and says whether it told the owner; any other tick ends the streak.
Record(d) ==
  /\ stage[d] \in {"record", "held", "refused", "told"}
  /\ alive[d]
  /\ ~(stage[d] = "held" /\ ~told /\ ReachesNotice)
  /\ coveredBy' = Covered(d)
  /\ next' = now + 1
  /\ lock' = "none"
  /\ stage' = [stage EXCEPT ![d] = "idle"]
  /\ holding' = FALSE
  /\ IF stage[d] = "record"
       THEN /\ holds' = 0
            /\ told' = FALSE
            /\ noticeKept' = FALSE
            /\ notices' = 0
       ELSE /\ holds' = holds + 1
            /\ told' = (told \/ stage[d] = "told")
            /\ UNCHANGED <<noticeKept, notices>>
  /\ UNCHANGED <<now, jobState, alive, readDue, foundMark, pending, current, live,
                 lastSpawned, spawnedWithoutMark, spawnedWhileEnded, spawnedWhilePaused,
                 heldCurrent, spawns, msgVars>>

\* Step 4, the agent has ended and the last spawns ended without a report:
\* the tick pauses the job in the write that records it, and starts nothing.
Pause(d) ==
  /\ stage[d] = "read"
  /\ alive[d]
  /\ ~foundMark[d]
  /\ jobState = "active"
  /\ (current = "none" \/ current \notin live)
  /\ jobState' = "paused"
  /\ coveredBy' = Covered(d)
  /\ next' = now + 1
  /\ lock' = "none"
  /\ stage' = [stage EXCEPT ![d] = "idle"]
  /\ holding' = FALSE
  /\ holds' = 0
  /\ told' = FALSE
  /\ noticeKept' = FALSE
  /\ notices' = 0
  /\ UNCHANGED <<now, alive, readDue, foundMark, pending, current, live, lastSpawned,
                 spawnedWithoutMark, spawnedWhileEnded, spawnedWhilePaused, heldCurrent,
                 spawns, msgVars>>

\* A daemon stops where it stands, which loses its stage and lets go of its lock.
\* The pending mark, which a spawn wrote, stays for the tick that follows, and
\* so does every other write already made.
Crash(d) ==
  /\ alive[d]
  /\ alive' = [alive EXCEPT ![d] = FALSE]
  /\ lock' = IF lock = d THEN "none" ELSE lock
  /\ stage' = [stage EXCEPT ![d] = "idle"]
  /\ UNCHANGED <<now, next, jobState, pending, current, live, lastSpawned,
                 spawnedWithoutMark, spawnedWhileEnded, spawnedWhilePaused, coveredBy,
                 holding, heldCurrent, spawns, readDue, foundMark, msgVars, holdVars>>

DaemonStart(d) ==
  /\ ~alive[d]
  /\ alive' = [alive EXCEPT ![d] = TRUE]
  /\ UNCHANGED <<now, next, jobState, lock, stage, readDue, foundMark, pending, current,
                 live, lastSpawned, spawnedWithoutMark, spawnedWhileEnded, spawnedWhilePaused,
                 coveredBy, holding, heldCurrent, spawns, msgVars, holdVars>>

\* A tick of one job of the group: the group lock first.
GBegin(j) ==
  /\ gStage[j] = "idle"
  /\ NoGroupLock \/ gLock = "none"
  /\ gStage' = [gStage EXCEPT ![j] = "locked"]
  /\ gLock' = IF NoGroupLock THEN gLock ELSE j
  /\ UNCHANGED <<gCur, gLive, gUsed, gMark, gBorn, gStarts, gEnds>>

GRelease(j) ==
  /\ gStage' = [gStage EXCEPT ![j] = "idle"]
  /\ gLock' = IF gLock = j THEN "none" ELSE gLock

\* A mark another tick of the group left, with a child behind it, is adopted for every job.
GAdopt(j) ==
  /\ gStage[j] = "locked"
  /\ \E k \in Jobs :
       /\ gMark[k] /\ gBorn[k] # "none"
       /\ gCur' = gBorn[k]
       /\ gMark' = [gMark EXCEPT ![k] = FALSE]
       /\ gBorn' = [gBorn EXCEPT ![k] = "none"]
  /\ UNCHANGED <<gLive, gUsed, gStage, gLock, gStarts, gEnds>>

\* A mark whose tick stopped before any child started is cleared.
GClear(j) ==
  /\ gStage[j] = "locked"
  /\ \E k \in Jobs :
       /\ gMark[k] /\ gBorn[k] = "none" /\ gStage[k] \in {"idle", "locked"}
       /\ gMark' = [gMark EXCEPT ![k] = FALSE]
  /\ UNCHANGED <<gCur, gLive, gUsed, gStage, gBorn, gLock, gStarts, gEnds>>

\* The tick reads the shared agent: a live one takes the message, and an ended one is replaced.
GRead(j) ==
  /\ gStage[j] = "locked"
  /\ \A k \in Jobs : ~gMark[k]
  /\ IF gCur \in gLive THEN GRelease(j)
     ELSE gStage' = [gStage EXCEPT ![j] = "read"] /\ UNCHANGED gLock
  /\ UNCHANGED <<gCur, gLive, gUsed, gMark, gBorn, gStarts, gEnds>>

GWriteMark(j) ==
  /\ gStage[j] = "read"
  /\ gMark' = [gMark EXCEPT ![j] = TRUE]
  /\ gStage' = [gStage EXCEPT ![j] = "marked"]
  /\ UNCHANGED <<gCur, gLive, gUsed, gBorn, gLock, gStarts, gEnds>>

GSpawn(j) ==
  /\ gStage[j] = "marked"
  /\ \E c \in Agents \ gUsed :
       /\ gLive' = gLive \cup {c}
       /\ gUsed' = gUsed \cup {c}
       /\ gBorn' = [gBorn EXCEPT ![j] = c]
  /\ gStarts' = gStarts + 1
  /\ gStage' = [gStage EXCEPT ![j] = "spawned"]
  /\ UNCHANGED <<gCur, gMark, gLock, gEnds>>

GRecord(j) ==
  /\ gStage[j] = "spawned"
  /\ gCur' = IF gBorn[j] = "none" THEN gCur ELSE gBorn[j]
  /\ gMark' = [gMark EXCEPT ![j] = FALSE]
  /\ gBorn' = [gBorn EXCEPT ![j] = "none"]
  /\ GRelease(j)
  /\ UNCHANGED <<gLive, gUsed, gStarts, gEnds>>

\* The daemon stops in a tick: the lock goes with it, and the mark stays.
GCrash(j) ==
  /\ gStage[j] # "idle"
  /\ GRelease(j)
  /\ UNCHANGED <<gCur, gLive, gUsed, gMark, gBorn, gStarts, gEnds>>

GAgentEnds(c) ==
  /\ c \in gLive
  /\ gLive' = gLive \ {c}
  /\ gEnds' = gEnds + 1
  /\ UNCHANGED <<gCur, gUsed, gStage, gMark, gBorn, gLock, gStarts>>

GroupNext ==
  \/ \E j \in Jobs : GBegin(j) \/ GAdopt(j) \/ GClear(j) \/ GRead(j) \/ GWriteMark(j) \/ GSpawn(j) \/ GRecord(j) \/ GCrash(j)
  \/ \E c \in Agents : GAgentEnds(c)

Single ==
  \/ \E d \in Daemons : Begin(d) \/ Coalesce(d) \/ MarkMessage(d) \/ SendMessage(d) \/ RefuseMessage(d) \/ Adopt(d)
                        \/ ClearMark(d) \/ WriteMark(d) \/ Spawn(d)
                        \/ WriteCurrent(d) \/ ActHold(d) \/ Notify(d) \/ Record(d) \/ Pause(d)
                        \/ Crash(d) \/ DaemonStart(d)
  \/ \E id \in Children : AgentEnds(id) \/ AgentReads(id) \/ HerdrLists(id)
  \/ AdvanceClock
  \/ End
  \/ Remove
  \/ Replace

Next ==
  \/ ~Group /\ Single /\ UNCHANGED gvars
  \/ Group /\ GroupNext /\ UNCHANGED vars

Spec == Init /\ [][Next]_<<vars, gvars>>

\* A job runs at most one agent, with a crash allowed between every pair of the
\* spawn's three writes.
OneLiveAgent == Cardinality(live) <= 1

\* A child appears only where the pending mark for its tick stood first.
PendingBeforeSpawn == ~spawnedWithoutMark

\* A job that has ended starts no child.
EndedNoSpawn == ~spawnedWhileEnded

\* A job that a crash loop paused starts no child.
PausedNoSpawn == ~spawnedWhilePaused

\* A tick that holds leaves `current` as it read it.
HoldKeepsCurrent == holding => current = heldCurrent

\* One tick serves each due time, however late it runs.
OneTickPerDue == \A i \in Due : coveredBy[i] <= 1

\* An agent holds at most one unread tick message, with a crash allowed
\* between the id the job keeps and the message it names, and a message herdr
\* refused is never the job's unread tick.
OneUnreadTick == (\A c \in Children : unread[c] <= 1) /\ ~refusedUnread

\* The owner hears of one hold streak once, with a crash allowed between the
\* notice and the record that says it went.
OneHoldNotice == notices <= 1

\* A streak of holds, refused deliveries among them, that reached the threshold
\* told the owner.
ToldAtThreshold == holds >= HoldNotice => told

\* herdr's refusal never reaches a run still starting, so a message sent while
\* herdr has not listed the run waits rather than being lost.
NoLossWhileStarting == ~lostWhileStarting

\* A group runs at most one agent, and starts no more replacements than it lost
\* agents, so two jobs whose ticks fall together start one.
GroupOneLive == Cardinality(gLive) <= 1 /\ gStarts <= gEnds

====
