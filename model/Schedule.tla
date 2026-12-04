---- MODULE Schedule ----
\* The daemon's clock over a scheduled job (docs/design/scheduled-spawns.md,
\* issues #628 and #629). The daemon wakes on a due time, takes the job's lock,
\* decides between a message and a spawn, and records the tick with its next
\* due time. Two daemons meet during a hand-over, and a daemon can stop at any
\* step, which leaves the pending mark a spawn wrote.
\*
\* The questions are which order of the steps can start a second agent, spawn
\* a child under a job that has ended, move `current` on a tick that held, and
\* serve one due time twice.
EXTENDS Naturals, FiniteSets

\* D is how many due times this run has. NoLock is a daemon that ticks without
\* taking the job's lock. IgnoreState is a tick that does not read the job's
\* state. SpawnOnDoubt is a tick that spawns when it cannot know whether the
\* agent still runs. SpawnEarly spawns before it writes the pending mark.
\* HoldMovesCurrent clears `current` on a tick that held.
CONSTANTS D, NoLock, IgnoreState, SpawnOnDoubt, SpawnEarly, HoldMovesCurrent

Daemons == {"a", "b"}
Children == {"c1", "c2"}
Due == 0..(D - 1)

\* now: the clock, as an index into the due times that have come.
\* next: the due time the record holds, or D when it holds none left.
\* stage: where each daemon stands in its tick: idle, having read the record, or recording.
\* readDue: the due time the daemon read, which a second daemon may move past.
\* pending: the spawn mark, a due time or D for no mark.
\* current: the child id the record names, or "none".
\* live: the agents that run now.
\* spawnedWithoutMark: a child appeared before the pending mark stood.
\* spawnedWhileEnded: a child appeared while the job had ended.
\* coveredBy: how many ticks served each due time.
\* holding: a tick that could not decide, and the `current` it read.
VARIABLES now, next, jobState, lock, alive, stage, readDue, pending, current, live,
          spawnedWithoutMark, spawnedWhileEnded, coveredBy, holding, heldCurrent, spawns

vars == <<now, next, jobState, lock, alive, stage, readDue, pending, current, live,
          spawnedWithoutMark, spawnedWhileEnded, coveredBy, holding, heldCurrent, spawns>>

Init ==
  /\ now = 0
  /\ next = 0
  /\ jobState = "active"
  /\ lock = "none"
  /\ alive = [d \in Daemons |-> TRUE]
  /\ stage = [d \in Daemons |-> "idle"]
  /\ readDue = [d \in Daemons |-> 0]
  /\ pending = D
  /\ current = "none"
  /\ live = {}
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
  /\ UNCHANGED <<next, jobState, lock, alive, stage, readDue, pending, current, live,
                 spawnedWithoutMark, spawnedWhileEnded, coveredBy, holding, heldCurrent, spawns>>

\* The job reaches its end.
End ==
  /\ jobState = "active"
  /\ jobState' = "ended"
  /\ UNCHANGED <<now, next, lock, alive, stage, readDue, pending, current, live,
                 spawnedWithoutMark, spawnedWhileEnded, coveredBy, holding, heldCurrent, spawns>>

\* An agent that ends is what a tick reads as "ended".
AgentEnds(id) ==
  /\ id \in live
  /\ live' = live \ {id}
  /\ UNCHANGED <<now, next, jobState, lock, alive, stage, readDue, pending, current,
                 spawnedWithoutMark, spawnedWhileEnded, coveredBy, holding, heldCurrent, spawns>>

\* Step 1: a daemon whose due time has come takes the lock and reads the record.
\* The hold a crashed tick left belongs to that tick, not this one.
Begin(d) ==
  /\ stage[d] = "idle"
  /\ alive[d]
  /\ next <= now
  /\ (NoLock \/ lock = "none")
  /\ lock' = d
  /\ holding' = FALSE
  /\ stage' = [stage EXCEPT ![d] = "read"]
  /\ readDue' = [readDue EXCEPT ![d] = next]
  /\ UNCHANGED <<now, next, jobState, alive, pending, current, live, spawnedWithoutMark,
                 spawnedWhileEnded, coveredBy, heldCurrent, spawns>>

\* Step 4, the agent still runs: the tick sends its message and changes nothing else.
ActAlive(d) ==
  /\ stage[d] = "read"
  /\ alive[d]
  /\ stage' = [stage EXCEPT ![d] = "record"]
  /\ UNCHANGED <<now, next, jobState, lock, alive, readDue, pending, current, live,
                 spawnedWithoutMark, spawnedWhileEnded, coveredBy, holding, heldCurrent, spawns>>

\* Step 4, the agent has ended: the pending mark stands, a child starts, and the
\* record names it. SpawnEarly writes the mark after the child instead.
ActSpawn(d) ==
  /\ stage[d] = "read"
  /\ alive[d]
  /\ spawns < 2
  /\ (jobState = "active" \/ IgnoreState \/ SpawnOnDoubt)
  \* A spawn follows proof that the current agent has ended, unless a doubt spawns.
  /\ (SpawnOnDoubt \/ current = "none" \/ current \notin live)
  /\ LET id == IF spawns = 0 THEN "c1" ELSE "c2" IN
       /\ current' = id
       /\ live' = live \cup {id}
       /\ spawns' = spawns + 1
       /\ spawnedWithoutMark' = IF (SpawnEarly /\ pending = D) THEN TRUE ELSE spawnedWithoutMark
       /\ spawnedWhileEnded' = IF jobState = "ended" THEN TRUE ELSE spawnedWhileEnded
       /\ pending' = readDue[d]
       /\ stage' = [stage EXCEPT ![d] = "record"]
       /\ UNCHANGED <<now, next, jobState, lock, alive, readDue, coveredBy, holding, heldCurrent>>

\* Step 4, the tick cannot tell whether the agent runs: it holds, and `current`
\* stays where it was. HoldMovesCurrent clears it instead.
ActHold(d) ==
  /\ stage[d] = "read"
  /\ alive[d]
  /\ holding' = TRUE
  /\ heldCurrent' = current
  /\ current' = IF HoldMovesCurrent THEN "none" ELSE current
  /\ stage' = [stage EXCEPT ![d] = "record"]
  /\ UNCHANGED <<now, next, jobState, lock, alive, readDue, pending, live,
                 spawnedWithoutMark, spawnedWhileEnded, coveredBy, spawns>>

\* Step 5: the tick records the due times it stood for, computes the next due
\* time from the clock now, clears the mark, and lets the lock go.
Record(d) ==
  /\ stage[d] = "record"
  /\ alive[d]
  /\ coveredBy' = [i \in Due |-> IF i \in readDue[d]..now THEN coveredBy[i] + 1 ELSE coveredBy[i]]
  /\ next' = now + 1
  /\ pending' = D
  /\ lock' = "none"
  /\ stage' = [stage EXCEPT ![d] = "idle"]
  /\ holding' = FALSE
  /\ UNCHANGED <<now, jobState, alive, readDue, current, live, spawnedWithoutMark,
                 spawnedWhileEnded, heldCurrent, spawns>>

\* A daemon stops where it stands, which loses its stage and lets go of its lock.
\* The pending mark, which a spawn wrote, stays for the tick that follows.
Crash(d) ==
  /\ alive[d]
  /\ alive' = [alive EXCEPT ![d] = FALSE]
  /\ lock' = IF lock = d THEN "none" ELSE lock
  /\ stage' = [stage EXCEPT ![d] = "idle"]
  /\ UNCHANGED <<now, next, jobState, pending, current, live, spawnedWithoutMark,
                 spawnedWhileEnded, coveredBy, holding, heldCurrent, spawns, readDue>>

DaemonStart(d) ==
  /\ ~alive[d]
  /\ alive' = [alive EXCEPT ![d] = TRUE]
  /\ UNCHANGED <<now, next, jobState, lock, stage, readDue, pending, current, live,
                 spawnedWithoutMark, spawnedWhileEnded, coveredBy, holding, heldCurrent, spawns>>

Next ==
  \/ \E d \in Daemons : Begin(d) \/ ActAlive(d) \/ ActSpawn(d) \/ ActHold(d) \/ Record(d) \/ Crash(d) \/ DaemonStart(d)
  \/ \E id \in Children : AgentEnds(id)
  \/ AdvanceClock
  \/ End

Spec == Init /\ [][Next]_vars

\* A job runs at most one agent.
OneLiveAgent == Cardinality(live) <= 1

\* A child appears only while the pending mark for its tick stands.
PendingBeforeSpawn == ~spawnedWithoutMark

\* A job that has ended starts no child.
EndedNoSpawn == ~spawnedWhileEnded

\* A tick that holds leaves `current` as it read it.
HoldKeepsCurrent == holding => current = heldCurrent

\* One tick serves each due time, however late it runs.
OneTickPerDue == \A i \in Due : coveredBy[i] <= 1

====
