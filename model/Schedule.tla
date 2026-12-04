---- MODULE Schedule ----
\* The daemon's clock over a scheduled job (docs/design/scheduled-spawns.md,
\* issues #628 and #629). The daemon wakes on a due time, takes the job's lock,
\* decides between a message and a spawn, and records the tick with its next
\* due time. Two daemons meet during a hand-over, and a daemon can stop at any
\* step, which leaves the pending mark a spawn wrote.
\*
\* The spawn is three writes, not one: the mark, the child, and the record that
\* names it. A crash between the last two leaves a child nothing records, which
\* is the window the mark exists for: the tick that follows finds the mark and
\* adopts that child rather than starting a second one.
\*
\* The questions are which order of the steps can start a second agent, spawn
\* a child under a job that has ended, move `current` on a tick that held, and
\* serve one due time twice.
EXTENDS Naturals, FiniteSets

\* D is how many due times this run has. NoLock is a daemon that ticks without
\* taking the job's lock. IgnoreState is a tick that does not read the job's
\* state. SpawnOnDoubt is a tick that spawns when it cannot know whether the
\* agent still runs. SpawnEarly spawns before it writes the pending mark.
\* HoldMovesCurrent clears `current` on a tick that held. NoAdopt is a tick
\* that leaves a mark standing instead of adopting the child it finds.
CONSTANTS D, NoLock, IgnoreState, SpawnOnDoubt, SpawnEarly, HoldMovesCurrent, NoAdopt

Daemons == {"a", "b"}
Children == {"c1", "c2"}
Due == 0..(D - 1)

\* now: the clock, as an index into the due times that have come.
\* next: the due time the record holds, or D when it holds none left.
\* jobState: active or ended.
\* lock: the daemon whose tick holds the job's lock, or "none".
\* alive: the daemons that run.
\* stage: where each daemon stands in its tick: idle, read, marked, spawned, or record.
\* readDue: the due time the daemon read.
\* foundMark: the daemon's tick began with a pending mark standing.
\* pending: the spawn mark, a due time or D for no mark.
\* current: the child id the record names, or "none".
\* live: the agents that run now.
\* lastSpawned: the child the newest spawn started, which the record is about to name.
\* spawnedWithoutMark: a child appeared before the pending mark stood.
\* spawnedWhileEnded: a child appeared while the job had ended.
\* coveredBy: how many ticks served each due time.
\* holding: a tick that could not decide, and the `current` it read.
\* spawns: how many children this run started.
VARIABLES now, next, jobState, lock, alive, stage, readDue, foundMark, pending, current,
          live, lastSpawned, spawnedWithoutMark, spawnedWhileEnded, coveredBy, holding,
          heldCurrent, spawns

vars == <<now, next, jobState, lock, alive, stage, readDue, foundMark, pending, current,
          live, lastSpawned, spawnedWithoutMark, spawnedWhileEnded, coveredBy, holding,
          heldCurrent, spawns>>

Init ==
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
  /\ coveredBy = [i \in Due |-> 0]
  /\ holding = FALSE
  /\ heldCurrent = "none"
  /\ spawns = 0

\* The clock moves forward without the record moving with it, as it does
\* across a daemon restart or a suspended machine.
AdvanceClock ==
  /\ now < D - 1
  /\ now' \in (now + 1)..(D - 1)
  /\ UNCHANGED <<next, jobState, lock, alive, stage, readDue, foundMark, pending, current,
                 live, lastSpawned, spawnedWithoutMark, spawnedWhileEnded, coveredBy,
                 holding, heldCurrent, spawns>>

\* The job reaches its end.
End ==
  /\ jobState = "active"
  /\ jobState' = "ended"
  /\ UNCHANGED <<now, next, lock, alive, stage, readDue, foundMark, pending, current, live,
                 lastSpawned, spawnedWithoutMark, spawnedWhileEnded, coveredBy, holding,
                 heldCurrent, spawns>>

\* An agent that ends is what a tick reads as "ended".
AgentEnds(id) ==
  /\ id \in live
  /\ live' = live \ {id}
  /\ UNCHANGED <<now, next, jobState, lock, alive, stage, readDue, foundMark, pending,
                 current, lastSpawned, spawnedWithoutMark, spawnedWhileEnded, coveredBy,
                 holding, heldCurrent, spawns>>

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
                 spawnedWithoutMark, spawnedWhileEnded, coveredBy, heldCurrent, spawns>>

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
                 lastSpawned, spawnedWithoutMark, spawnedWhileEnded, coveredBy, holding,
                 heldCurrent, spawns>>

\* Step 4, the agent still runs: the tick sends its message and changes nothing else.
\* A tick that began with a mark standing answers for it first, by Adopt or by
\* ClearMark, so it never reaches this step with that mark still down.
ActAlive(d) ==
  /\ stage[d] = "read"
  /\ alive[d]
  /\ ~foundMark[d]
  /\ stage' = [stage EXCEPT ![d] = "record"]
  /\ UNCHANGED <<now, next, jobState, lock, alive, readDue, foundMark, pending, current,
                 live, lastSpawned, spawnedWithoutMark, spawnedWhileEnded, coveredBy,
                 holding, heldCurrent, spawns>>

\* Step 2: the tick began with a mark standing and finds a child it did not
\* record, so it adopts that child instead of starting a second one.
Adopt(d) ==
  /\ stage[d] = "read"
  /\ alive[d]
  /\ ~NoAdopt
  /\ foundMark[d]
  /\ pending \in Due
  /\ live /= {}
  /\ current' = CHOOSE id \in live : TRUE
  /\ stage' = [stage EXCEPT ![d] = "record"]
  /\ UNCHANGED <<now, next, jobState, lock, alive, readDue, foundMark, pending, live,
                 lastSpawned, spawnedWithoutMark, spawnedWhileEnded, coveredBy, holding,
                 heldCurrent, spawns>>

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
                 lastSpawned, spawnedWithoutMark, spawnedWhileEnded, coveredBy, holding,
                 heldCurrent, spawns>>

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
       /\ stage' = [stage EXCEPT ![d] = "spawned"]
       /\ UNCHANGED <<now, next, jobState, lock, alive, readDue, foundMark, pending, current,
                      coveredBy, holding, heldCurrent>>

\* The record names the child. A tick that stops before this write leaves the
\* child live under no record, which the mark brings back to the next tick.
WriteCurrent(d) ==
  /\ stage[d] = "spawned"
  /\ alive[d]
  /\ pending \in Due
  /\ lastSpawned /= "none"
  /\ lastSpawned \in live
  /\ current' = lastSpawned
  /\ stage' = [stage EXCEPT ![d] = "record"]
  /\ UNCHANGED <<now, next, jobState, lock, alive, readDue, foundMark, pending, live,
                 lastSpawned, spawnedWithoutMark, spawnedWhileEnded, coveredBy, holding,
                 heldCurrent, spawns>>

\* Step 4, the tick cannot tell whether the agent runs: it holds, and `current`
\* stays where it was. HoldMovesCurrent clears it instead.
ActHold(d) ==
  /\ stage[d] = "read"
  /\ alive[d]
  /\ ~foundMark[d]
  /\ holding' = TRUE
  /\ heldCurrent' = current
  /\ current' = IF HoldMovesCurrent THEN "none" ELSE current
  /\ stage' = [stage EXCEPT ![d] = "record"]
  /\ UNCHANGED <<now, next, jobState, lock, alive, readDue, foundMark, pending, live,
                 lastSpawned, spawnedWithoutMark, spawnedWhileEnded, coveredBy, spawns>>

\* Step 5: the tick records the due times it stood for, computes the next due
\* time from the clock now, clears the mark, and lets the lock go. A tick that
\* held still moves the due time on: its evidence is what the next tick reads.
Record(d) ==
  /\ stage[d] = "record"
  /\ alive[d]
  /\ coveredBy' = [i \in Due |-> IF i \in readDue[d]..now THEN coveredBy[i] + 1 ELSE coveredBy[i]]
  /\ next' = now + 1
  /\ pending' = D
  /\ lock' = "none"
  /\ stage' = [stage EXCEPT ![d] = "idle"]
  /\ holding' = FALSE
  /\ UNCHANGED <<now, jobState, alive, readDue, foundMark, current, live, lastSpawned,
                 spawnedWithoutMark, spawnedWhileEnded, heldCurrent, spawns>>

\* A daemon stops where it stands, which loses its stage and lets go of its lock.
\* The pending mark, which a spawn wrote, stays for the tick that follows.
Crash(d) ==
  /\ alive[d]
  /\ alive' = [alive EXCEPT ![d] = FALSE]
  /\ lock' = IF lock = d THEN "none" ELSE lock
  /\ stage' = [stage EXCEPT ![d] = "idle"]
  /\ UNCHANGED <<now, next, jobState, pending, current, live, lastSpawned,
                 spawnedWithoutMark, spawnedWhileEnded, coveredBy, holding, heldCurrent,
                 spawns, readDue, foundMark>>

DaemonStart(d) ==
  /\ ~alive[d]
  /\ alive' = [alive EXCEPT ![d] = TRUE]
  /\ UNCHANGED <<now, next, jobState, lock, stage, readDue, foundMark, pending, current,
                 live, lastSpawned, spawnedWithoutMark, spawnedWhileEnded, coveredBy,
                 holding, heldCurrent, spawns>>

Next ==
  \/ \E d \in Daemons : Begin(d) \/ ActAlive(d) \/ Adopt(d) \/ ClearMark(d) \/ WriteMark(d) \/ Spawn(d)
                        \/ WriteCurrent(d) \/ ActHold(d) \/ Record(d) \/ Crash(d) \/ DaemonStart(d)
  \/ \E id \in Children : AgentEnds(id)
  \/ AdvanceClock
  \/ End

Spec == Init /\ [][Next]_vars

\* A job runs at most one agent, with a crash allowed between every pair of the
\* spawn's three writes.
OneLiveAgent == Cardinality(live) <= 1

\* A child appears only where the pending mark for its tick stood first.
PendingBeforeSpawn == ~spawnedWithoutMark

\* A job that has ended starts no child.
EndedNoSpawn == ~spawnedWhileEnded

\* A tick that holds leaves `current` as it read it.
HoldKeepsCurrent == holding => current = heldCurrent

\* One tick serves each due time, however late it runs.
OneTickPerDue == \A i \in Due : coveredBy[i] <= 1

====
