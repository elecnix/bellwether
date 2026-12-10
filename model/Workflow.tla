---- MODULE Workflow ----
\* One workflow: one execution of a script (docs/design/workflows.md, issue
\* #715). The script runs in a runner process that the daemon supervises. The
\* runner asks the daemon for each call the script makes, and the daemon alone
\* writes the journal, starts each step through the spawn path, keeps the
\* budget, holds the steps and tells the owner when the workflow ends.
\*
\* A dispatch is three writes: the journal's mark for the call's next place,
\* the step's child record, and the journal entry that records the step. A
\* settle writes the journal before the runner hears the result and before the
\* step is retired. A read of the workflow's inbox, where a hint waits, is a
\* call like any other and settles in the journal with what it read. A runner
\* and a daemon can each stop between any two steps, and a new runner replays
\* the script from its first call.
\*
\* The questions are which order of the steps can dispatch one place twice,
\* dispatch a call that settled, give a replay another answer than the first
\* run had, leave a running step with no holder or under a workflow that ended,
\* spend past the budget, act after the owner lost the standing to act, tell
\* the owner of the end twice, or keep a workflow running after its owner
\* retired.
EXTENDS Naturals, FiniteSets

\* N is how many calls the script makes, and HintCall is the one among them
\* that reads the workflow's inbox. A is how many places (attempts) one step
\* call may take, K how many step ids the workflow can use, Crashes how many
\* runner or daemon stops a behaviour may have. MaxSteps, MaxConc and T are the
\* budget: steps, steps running at once, and wall time in ticks from the
\* workflow's start.
\*
\* Each flag turns one rule of the design off.
\* SpawnBeforeJournal starts the step before the journal marks its place.
\* NoLock lets two requests for one call pass the workflow's lock together.
\* ReplyBeforeSettle hands the runner a result, and retires the step, before
\* the settle reaches the journal.
\* HintLive answers an inbox read from the inbox as it stands, not from the journal.
\* RunnerHolds makes the runner process the steps' holder, not the workflow's record.
\* EndBeforeStop writes the workflow's end before its steps have stopped.
\* BudgetInRunner keeps the budget's counts and clock in the runner, which a
\* restart resets.
\* AuthorityAtStart checks the owner's standing once, when the workflow starts.
\* SendBeforeRecord pushes the end event to the owner before the end and the
\* event reach the store.
\* RetireIgnoresWorkflows lets the owner retire whatever its workflows do,
\* without stopping them or refusing.
\* NoReceipt writes the end's notice to the owner's spool without the receipt
\* named for the workflow, so a second write is a second notice.
CONSTANTS N, HintCall, A, K, MaxSteps, MaxConc, T, Crashes,
          SpawnBeforeJournal, NoLock, ReplyBeforeSettle, HintLive, RunnerHolds,
          EndBeforeStop, BudgetInRunner, AuthorityAtStart, SendBeforeRecord,
          RetireIgnoresWorkflows, NoReceipt

Calls == 1..N
StepCalls == Calls \ {HintCall}
Attempts == 1..A
Kids == 1..K
Handlers == {1, 2}
RunningSt == {"live", "reported"}
NoValue == 99

\* daemonUp, runnerUp: the two processes. gen: the runner's incarnation.
\* crashes: stops used so far.
\* issued, seen: the calls this runner asked for, and the results it holds.
\* reqs: requests waiting in the daemon.
\* hIdx, hStage, hKid: one daemon handler's call, stage and new step.
\*   Stages: idle, marked (place written, no step yet), read (the
\*   SpawnBeforeJournal order, nothing written yet), spawned (step record
\*   written, journal not yet naming it).
\* lock: the handler that holds the workflow's lock, or 0.
\* jAtt, jSt, jKid, jVal: the journal's latest place for each call, its state
\*   (none, dispatched, settled), the step it records or 0, and the value it
\*   settled with: the place whose step reported, the hints read, or 0 for a
\*   failure or a refusal.
\* kSt, kCall, kAtt, kHolder, kGen: each step id's state (none, live,
\*   reported, gone), its call and place, its holder (workflow, runner, none),
\*   and the runner incarnation that asked for it.
\* pendingSettle: settles the daemon holds in memory, only with ReplyBeforeSettle.
\* inbox: hints a person or a session sent to the workflow.
\* wfState: running, stopping or ended.
\* endQueued, endSent: the end event in the owner's outbox, and how many end
\*   events the owner received. announced: a push made before the record, held
\*   in memory, only with SendBeforeRecord.
\* spooled, noticed: the end's notice reached the owner's spool, and the
\*   workflow's record says so. Both are on disk, so a daemon that stops
\*   between the two writes the notice again, under the same receipt.
\* clock, runnerStart: wall time, and the tick at which this runner started.
\* spent, runnerSpent: steps started, counted by the daemon and by the runner.
\* ownerMay, wfMay: the owner's standing to start a step now, and a copy
\*   taken at the workflow's start.
\* ownerRetired: the owner's session retired.
\* spawnsOf, settledEver, redispatched, firstSeen, diverged, overBudget,
\*   beyondOwner, actedRetired: what the invariants read.
VARIABLES daemonUp, runnerUp, gen, crashes,
          issued, seen, reqs,
          hIdx, hStage, hKid, lock,
          jAtt, jSt, jKid, jVal,
          kSt, kCall, kAtt, kHolder, kGen,
          pendingSettle, inbox,
          wfState, endQueued, endSent, announced, spooled, noticed,
          clock, runnerStart, spent, runnerSpent,
          ownerMay, wfMay, ownerRetired,
          spawnsOf, settledEver, redispatched, firstSeen, diverged, overBudget, beyondOwner,
          actedRetired

procVars == <<daemonUp, runnerUp, gen, crashes>>
runnerVars == <<issued, seen, reqs>>
handlerVars == <<hIdx, hStage, hKid, lock>>
journalVars == <<jAtt, jSt, jKid, jVal>>
kidVars == <<kSt, kCall, kAtt, kHolder, kGen>>
endVars == <<wfState, endQueued, endSent, announced, spooled, noticed>>
budgetVars == <<clock, runnerStart, spent, runnerSpent>>
authVars == <<ownerMay, wfMay, ownerRetired>>
ghostVars == <<spawnsOf, settledEver, redispatched, firstSeen, diverged, overBudget, beyondOwner,
               actedRetired>>

vars == <<procVars, runnerVars, handlerVars, journalVars, kidVars, pendingSettle, inbox,
          endVars, budgetVars, authVars, ghostVars>>

Running == {k \in Kids : kSt[k] \in RunningSt}
Mine == {k \in Running : kGen[k] = gen}
LockFree == NoLock \/ lock = 0
Take(h) == IF NoLock THEN lock ELSE h
Release(h) == IF lock = h THEN 0 ELSE lock

Init ==
  /\ daemonUp = TRUE
  /\ runnerUp = TRUE
  /\ gen = 1
  /\ crashes = 0
  /\ issued = {}
  /\ seen = {}
  /\ reqs = {}
  /\ hIdx = [h \in Handlers |-> 0]
  /\ hStage = [h \in Handlers |-> "idle"]
  /\ hKid = [h \in Handlers |-> 0]
  /\ lock = 0
  /\ jAtt = [i \in Calls |-> 0]
  /\ jSt = [i \in Calls |-> "none"]
  /\ jKid = [i \in Calls |-> 0]
  /\ jVal = [i \in Calls |-> 0]
  /\ kSt = [k \in Kids |-> "none"]
  /\ kCall = [k \in Kids |-> 0]
  /\ kAtt = [k \in Kids |-> 0]
  /\ kHolder = [k \in Kids |-> "none"]
  /\ kGen = [k \in Kids |-> 0]
  /\ pendingSettle = {}
  /\ inbox = 0
  /\ wfState = "running"
  /\ endQueued = FALSE
  /\ endSent = 0
  /\ announced = FALSE
  /\ spooled = FALSE
  /\ noticed = FALSE
  /\ clock = 0
  /\ runnerStart = 0
  /\ spent = 0
  /\ runnerSpent = 0
  /\ ownerMay = TRUE
  /\ wfMay = TRUE
  /\ ownerRetired = FALSE
  /\ spawnsOf = [i \in Calls |-> [a \in Attempts |-> 0]]
  /\ settledEver = {}
  /\ redispatched = FALSE
  /\ firstSeen = [i \in Calls |-> NoValue]
  /\ diverged = FALSE
  /\ overBudget = FALSE
  /\ beyondOwner = FALSE
  /\ actedRetired = FALSE

\* The script reaches call i and the runner asks the daemon for it. The script
\* is deterministic given its answers, so a new runner asks for the calls in
\* the same order; it may ask for the next one before the last answers, as
\* parallel() does.
Issue(i) ==
  /\ runnerUp /\ daemonUp
  /\ wfState = "running"
  /\ i \notin issued
  /\ \A j \in Calls : j < i => j \in issued
  /\ issued' = issued \cup {i}
  /\ reqs' = reqs \cup {i}
  /\ actedRetired' = (actedRetired \/ ownerRetired)
  /\ UNCHANGED <<procVars, seen, handlerVars, journalVars, kidVars, pendingSettle, inbox,
                 endVars, budgetVars, authVars, spawnsOf, settledEver, redispatched,
                 firstSeen, diverged, overBudget, beyondOwner>>

\* A handler takes a request under the workflow's lock and reads the journal.
\* A settled call needs nothing: Reply answers it from the journal.
\* An inbox read with no entry settles at once with what the inbox holds.
\* A dispatched step call with a step waits for that step: a reattach.
\* A dispatched step call with no step looks the step up in the registry,
\* because the spawn writes the child record with its call and place before
\* the tab opens; it adopts what it finds, or goes on to start the step.
\* A step call with no entry gets its first place marked, unless the order is
\* SpawnBeforeJournal, which starts the step first and writes nothing yet.
Begin(h, i) ==
  /\ daemonUp
  /\ wfState = "running"
  /\ hStage[h] = "idle"
  /\ i \in reqs
  /\ LockFree
  /\ reqs' = reqs \ {i}
  /\ IF i = HintCall
       THEN /\ IF jSt[i] = "none" /\ ~HintLive
                 THEN /\ jSt' = [jSt EXCEPT ![i] = "settled"]
                      /\ jVal' = [jVal EXCEPT ![i] = inbox]
                      /\ settledEver' = settledEver \cup {i}
                 ELSE UNCHANGED <<jSt, jVal, settledEver>>
            /\ UNCHANGED <<handlerVars, jAtt, jKid>>
     ELSE IF jSt[i] = "none"
       THEN /\ hIdx' = [hIdx EXCEPT ![h] = i]
            /\ lock' = Take(h)
            /\ hKid' = hKid
            /\ jVal' = jVal
            /\ settledEver' = settledEver
            /\ IF SpawnBeforeJournal
                 THEN /\ hStage' = [hStage EXCEPT ![h] = "read"]
                      /\ UNCHANGED <<jAtt, jSt, jKid>>
                 ELSE /\ hStage' = [hStage EXCEPT ![h] = "marked"]
                      /\ jSt' = [jSt EXCEPT ![i] = "dispatched"]
                      /\ jAtt' = [jAtt EXCEPT ![i] = 1]
                      /\ jKid' = [jKid EXCEPT ![i] = 0]
     ELSE IF jSt[i] = "dispatched" /\ jKid[i] = 0
       THEN /\ UNCHANGED <<jAtt, jSt, jVal, settledEver>>
            /\ IF \E k \in Kids : kSt[k] /= "none" /\ kCall[k] = i /\ kAtt[k] = jAtt[i]
                 THEN /\ jKid' = [jKid EXCEPT ![i] =
                                    CHOOSE k \in Kids : kSt[k] /= "none" /\ kCall[k] = i /\ kAtt[k] = jAtt[i]]
                      /\ UNCHANGED handlerVars
                 ELSE /\ hIdx' = [hIdx EXCEPT ![h] = i]
                      /\ hStage' = [hStage EXCEPT ![h] = "marked"]
                      /\ lock' = Take(h)
                      /\ UNCHANGED <<hKid, jKid>>
     ELSE UNCHANGED <<handlerVars, journalVars, settledEver>>
  /\ UNCHANGED <<procVars, issued, seen, kidVars, pendingSettle, inbox, endVars, budgetVars,
                 authVars, spawnsOf, redispatched, firstSeen, diverged, overBudget, beyondOwner,
                 actedRetired>>

\* A step that ended without a report leaves its call to the next place, or,
\* once the places run out, settles it as a failure the script reads as null.
\* A settle the daemon still holds in memory is not such an end.
Retry(h, i) ==
  /\ daemonUp
  /\ wfState = "running"
  /\ i \in StepCalls
  /\ hStage[h] = "idle"
  /\ LockFree
  /\ jSt[i] = "dispatched"
  /\ jKid[i] /= 0
  /\ kSt[jKid[i]] = "gone"
  /\ i \notin pendingSettle
  /\ IF jAtt[i] < A
       THEN /\ jAtt' = [jAtt EXCEPT ![i] = jAtt[i] + 1]
            /\ jKid' = [jKid EXCEPT ![i] = 0]
            /\ hIdx' = [hIdx EXCEPT ![h] = i]
            /\ hStage' = [hStage EXCEPT ![h] = "marked"]
            /\ lock' = Take(h)
            /\ UNCHANGED <<jSt, jVal, hKid, settledEver>>
       ELSE /\ jSt' = [jSt EXCEPT ![i] = "settled"]
            /\ jVal' = [jVal EXCEPT ![i] = 0]
            /\ settledEver' = settledEver \cup {i}
            /\ UNCHANGED <<jAtt, jKid, handlerVars>>
  /\ UNCHANGED <<procVars, runnerVars, kidVars, pendingSettle, inbox, endVars, budgetVars,
                 authVars, spawnsOf, redispatched, firstSeen, diverged, overBudget, beyondOwner,
                 actedRetired>>

\* The spawn path writes the step's child record, with the workflow as its
\* holder. The budget and the owner's standing are read in the same step as
\* the write. A refusal settles the call, and the script reads the refusal as
\* a value. A full set of running steps makes the call wait rather than fail.
Spawn(h) ==
  /\ daemonUp
  /\ wfState = "running"
  /\ hStage[h] = IF SpawnBeforeJournal THEN "read" ELSE "marked"
  /\ \E k \in Kids : kSt[k] = "none"
  /\ Cardinality(IF BudgetInRunner THEN Mine ELSE Running) < MaxConc
  /\ LET i == hIdx[h]
         a == IF SpawnBeforeJournal THEN jAtt[i] + 1 ELSE jAtt[i]
         k == CHOOSE x \in Kids : kSt[x] = "none"
         stepsOk == (IF BudgetInRunner THEN runnerSpent ELSE spent) < MaxSteps
         timeOk == (IF BudgetInRunner THEN clock - runnerStart ELSE clock) < T
         authOk == IF AuthorityAtStart THEN wfMay ELSE ownerMay
     IN IF stepsOk /\ timeOk /\ authOk /\ a <= A
          THEN /\ kSt' = [kSt EXCEPT ![k] = "live"]
               /\ kCall' = [kCall EXCEPT ![k] = i]
               /\ kAtt' = [kAtt EXCEPT ![k] = a]
               /\ kHolder' = [kHolder EXCEPT ![k] = IF RunnerHolds THEN "runner" ELSE "workflow"]
               /\ kGen' = [kGen EXCEPT ![k] = gen]
               /\ spent' = spent + 1
               /\ runnerSpent' = runnerSpent + 1
               /\ spawnsOf' = [spawnsOf EXCEPT ![i][a] = spawnsOf[i][a] + 1]
               /\ redispatched' = (redispatched \/ i \in settledEver)
               /\ overBudget' = (overBudget \/ spent >= MaxSteps \/ clock >= T
                                 \/ Cardinality(Running) >= MaxConc)
               /\ beyondOwner' = (beyondOwner \/ ~ownerMay)
               /\ actedRetired' = (actedRetired \/ ownerRetired)
               /\ hStage' = [hStage EXCEPT ![h] = "spawned"]
               /\ hKid' = [hKid EXCEPT ![h] = k]
               /\ UNCHANGED <<hIdx, lock, journalVars, settledEver>>
          ELSE /\ jSt' = [jSt EXCEPT ![i] = "settled"]
               /\ jVal' = [jVal EXCEPT ![i] = 0]
               /\ settledEver' = settledEver \cup {i}
               /\ hStage' = [hStage EXCEPT ![h] = "idle"]
               /\ hIdx' = [hIdx EXCEPT ![h] = 0]
               /\ lock' = Release(h)
               /\ UNCHANGED <<jAtt, jKid, hKid, kidVars, spent, runnerSpent, spawnsOf,
                              redispatched, overBudget, beyondOwner, actedRetired>>
  /\ UNCHANGED <<procVars, runnerVars, pendingSettle, inbox, endVars, authVars,
                 clock, runnerStart, firstSeen, diverged>>

\* The journal records the step under the call's place, and the lock goes.
Record(h) ==
  /\ daemonUp
  /\ hStage[h] = "spawned"
  /\ LET i == hIdx[h] IN
       /\ jSt' = [jSt EXCEPT ![i] = "dispatched"]
       /\ jAtt' = [jAtt EXCEPT ![i] = kAtt[hKid[h]]]
       /\ jKid' = [jKid EXCEPT ![i] = hKid[h]]
  /\ hStage' = [hStage EXCEPT ![h] = "idle"]
  /\ hIdx' = [hIdx EXCEPT ![h] = 0]
  /\ hKid' = [hKid EXCEPT ![h] = 0]
  /\ lock' = Release(h)
  /\ UNCHANGED <<procVars, runnerVars, jVal, kidVars, pendingSettle, inbox, endVars,
                 budgetVars, authVars, ghostVars>>

\* A step reports, as any child calls parent_report.
Report(k) ==
  /\ kSt[k] = "live"
  /\ kSt' = [kSt EXCEPT ![k] = "reported"]
  /\ UNCHANGED <<procVars, runnerVars, handlerVars, journalVars, kCall, kAtt, kHolder, kGen,
                 pendingSettle, inbox, endVars, budgetVars, authVars, ghostVars>>

\* A step ends without a report: its harness dies, or a person closes its tab.
Exit(k) ==
  /\ kSt[k] = "live"
  /\ kSt' = [kSt EXCEPT ![k] = "gone"]
  /\ UNCHANGED <<procVars, runnerVars, handlerVars, journalVars, kCall, kAtt, kHolder, kGen,
                 pendingSettle, inbox, endVars, budgetVars, authVars, ghostVars>>

\* The daemon writes the step's result to the journal, and only then retires
\* the step. ReplyBeforeSettle leaves this to LateSettle.
Settle(i) ==
  /\ daemonUp
  /\ ~ReplyBeforeSettle
  /\ i \in StepCalls
  /\ jSt[i] = "dispatched"
  /\ jKid[i] /= 0
  /\ kSt[jKid[i]] = "reported"
  /\ jSt' = [jSt EXCEPT ![i] = "settled"]
  /\ jVal' = [jVal EXCEPT ![i] = jAtt[i]]
  /\ settledEver' = settledEver \cup {i}
  /\ kSt' = [kSt EXCEPT ![jKid[i]] = "gone"]
  /\ UNCHANGED <<procVars, runnerVars, handlerVars, jAtt, jKid, kCall, kAtt, kHolder, kGen,
                 pendingSettle, inbox, endVars, budgetVars, authVars,
                 spawnsOf, redispatched, firstSeen, diverged, overBudget, beyondOwner,
                 actedRetired>>

\* The runner hears a result. In the design it reads one the journal holds,
\* which is also the whole of a replay. ReplyBeforeSettle hands over the
\* report, takes it from the spool and retires the step, and keeps the settle
\* in memory for LateSettle. HintLive answers an inbox read from the inbox.
Reply(i) ==
  /\ runnerUp /\ daemonUp
  /\ i \in issued \ seen
  /\ \/ /\ jSt[i] = "settled"
        /\ ~(HintLive /\ i = HintCall)
        /\ firstSeen' = [firstSeen EXCEPT ![i] = IF @ = NoValue THEN jVal[i] ELSE @]
        /\ diverged' = (diverged \/ (firstSeen[i] /= NoValue /\ firstSeen[i] /= jVal[i]))
        /\ UNCHANGED <<kSt, pendingSettle, jSt, jVal>>
     \/ /\ HintLive /\ i = HintCall
        /\ firstSeen' = [firstSeen EXCEPT ![i] = IF @ = NoValue THEN inbox ELSE @]
        /\ diverged' = (diverged \/ (firstSeen[i] /= NoValue /\ firstSeen[i] /= inbox))
        /\ UNCHANGED <<kSt, pendingSettle, jSt, jVal>>
     \/ /\ ReplyBeforeSettle
        /\ i \in StepCalls
        /\ jSt[i] = "dispatched"
        /\ jKid[i] /= 0
        /\ kSt[jKid[i]] = "reported"
        /\ kSt' = [kSt EXCEPT ![jKid[i]] = "gone"]
        /\ pendingSettle' = pendingSettle \cup {i}
        /\ firstSeen' = [firstSeen EXCEPT ![i] = IF @ = NoValue THEN jAtt[i] ELSE @]
        /\ diverged' = (diverged \/ (firstSeen[i] /= NoValue /\ firstSeen[i] /= jAtt[i]))
        /\ UNCHANGED <<jSt, jVal>>
  /\ seen' = seen \cup {i}
  /\ settledEver' = settledEver \cup {i}
  /\ UNCHANGED <<procVars, issued, reqs, handlerVars, jAtt, jKid, kCall, kAtt, kHolder, kGen,
                 inbox, endVars, budgetVars, authVars, spawnsOf, redispatched, overBudget,
                 beyondOwner, actedRetired>>

LateSettle(i) ==
  /\ daemonUp
  /\ i \in pendingSettle
  /\ jSt' = [jSt EXCEPT ![i] = "settled"]
  /\ jVal' = [jVal EXCEPT ![i] = jAtt[i]]
  /\ pendingSettle' = pendingSettle \ {i}
  /\ UNCHANGED <<procVars, runnerVars, handlerVars, jAtt, jKid, kidVars, inbox, endVars,
                 budgetVars, authVars, ghostVars>>

\* A person or a session sends a hint to the workflow's inbox.
HintArrives ==
  /\ inbox < 1
  /\ inbox' = inbox + 1
  /\ UNCHANGED <<procVars, runnerVars, handlerVars, journalVars, kidVars, pendingSettle,
                 endVars, budgetVars, authVars, ghostVars>>

\* Steps the runner process held have no holder once it is gone.
Orphaned == [k \in Kids |-> IF kHolder[k] = "runner" THEN "none" ELSE kHolder[k]]

\* The runner stops: the script looped, threw, or passed its memory ceiling.
\* Its waiting requests go with it. The daemon's handlers carry on.
RunnerCrash ==
  /\ runnerUp
  /\ crashes < Crashes
  /\ runnerUp' = FALSE
  /\ crashes' = crashes + 1
  /\ reqs' = {}
  /\ kHolder' = Orphaned
  /\ UNCHANGED <<daemonUp, gen, issued, seen, handlerVars, journalVars, kSt, kCall, kAtt, kGen,
                 pendingSettle, inbox, endVars, budgetVars, authVars, ghostVars>>

\* The daemon starts a runner for a workflow that is still running: after a
\* crash, after a wait that doubles, or after a daemon restart. The script
\* starts again from its first call, and its own counts start from nothing.
RunnerStart ==
  /\ daemonUp
  /\ ~runnerUp
  /\ wfState = "running"
  /\ runnerUp' = TRUE
  /\ gen' = gen + 1
  /\ issued' = {}
  /\ seen' = {}
  /\ runnerSpent' = 0
  /\ runnerStart' = clock
  /\ UNCHANGED <<daemonUp, crashes, reqs, handlerVars, journalVars, kidVars, pendingSettle,
                 inbox, endVars, clock, spent, authVars, ghostVars>>

\* The daemon stops. Its runner leaves with its connection, its handlers and
\* its lock go, and so does anything it held only in memory. Steps keep running
\* in their panes, and the journal, the records and the outbox stay on disk.
DaemonCrash ==
  /\ daemonUp
  /\ crashes < Crashes
  /\ daemonUp' = FALSE
  /\ runnerUp' = FALSE
  /\ crashes' = crashes + 1
  /\ reqs' = {}
  /\ hIdx' = [h \in Handlers |-> 0]
  /\ hStage' = [h \in Handlers |-> "idle"]
  /\ hKid' = [h \in Handlers |-> 0]
  /\ lock' = 0
  /\ pendingSettle' = {}
  /\ announced' = FALSE
  /\ kHolder' = Orphaned
  /\ UNCHANGED <<gen, issued, seen, journalVars, kSt, kCall, kAtt, kGen, inbox,
                 wfState, endQueued, endSent, spooled, noticed, budgetVars, authVars, ghostVars>>

DaemonStart ==
  /\ ~daemonUp
  /\ daemonUp' = TRUE
  /\ UNCHANGED <<runnerUp, gen, crashes, runnerVars, handlerVars, journalVars, kidVars,
                 pendingSettle, inbox, endVars, budgetVars, authVars, ghostVars>>

Tick ==
  /\ clock < T
  /\ clock' = clock + 1
  /\ UNCHANGED <<procVars, runnerVars, handlerVars, journalVars, kidVars, pendingSettle, inbox,
                 endVars, runnerStart, spent, runnerSpent, authVars, ghostVars>>

\* The owner loses its standing to start a step: its holder lowers its depth
\* ceiling, it can no longer reach the step's machine, or authority.ts no
\* longer lets it act.
OwnerLoses ==
  /\ ownerMay
  /\ ownerMay' = FALSE
  /\ UNCHANGED <<procVars, runnerVars, handlerVars, journalVars, kidVars, pendingSettle, inbox,
                 endVars, budgetVars, wfMay, ownerRetired, ghostVars>>

\* The workflow starts to end: the script returned or threw, the owner called
\* workflow_stop, the owner's retirement chose to stop it, or the wall time ran
\* out. The runner goes, and the steps stop one by one.
StopEffect ==
  /\ wfState' = "stopping"
  /\ runnerUp' = FALSE
  /\ reqs' = {}
  /\ kHolder' = Orphaned
  /\ UNCHANGED <<daemonUp, gen, crashes, issued, seen, handlerVars, journalVars,
                 kSt, kCall, kAtt, kGen, pendingSettle, inbox, endQueued, endSent, announced, spooled, noticed,
                 budgetVars, ownerMay, wfMay, ghostVars>>

StopWorkflow ==
  /\ daemonUp
  /\ wfState = "running"
  /\ StopEffect
  /\ UNCHANGED ownerRetired

\* The owner's session retires. Its retirement names what becomes of its
\* workflows: with `workflows: 'stop'` (stop TRUE) a running workflow starts
\* to stop, through the same path as workflow_stop, and its steps and its end
\* follow from StopStep and EndWorkflow. Without it, the daemon refuses the
\* retirement while the workflow has not ended, and nothing changes.
\* RetireIgnoresWorkflows lets the retirement through and leaves the workflow
\* running.
OwnerRetires ==
  /\ daemonUp
  /\ ~ownerRetired
  /\ ownerRetired' = TRUE
  /\ IF RetireIgnoresWorkflows
       THEN UNCHANGED <<procVars, runnerVars, handlerVars, journalVars, kidVars, pendingSettle,
                        inbox, endVars, budgetVars, ownerMay, wfMay, ghostVars>>
       ELSE \E stop \in BOOLEAN :
              IF wfState = "running"
                THEN stop /\ StopEffect
                ELSE /\ (stop \/ wfState = "ended")
                     /\ UNCHANGED <<procVars, runnerVars, handlerVars, journalVars, kidVars,
                                    pendingSettle, inbox, endVars, budgetVars, ownerMay, wfMay,
                                    ghostVars>>

StopStep(k) ==
  /\ daemonUp
  /\ wfState \in {"stopping", "ended"}
  /\ kSt[k] \in RunningSt
  /\ kSt' = [kSt EXCEPT ![k] = "gone"]
  /\ UNCHANGED <<procVars, runnerVars, handlerVars, journalVars, kCall, kAtt, kHolder, kGen,
                 pendingSettle, inbox, endVars, budgetVars, authVars, ghostVars>>

\* The workflow ends once no step runs and no handler is part way through a
\* dispatch. The end reaches the store first, and SpoolNotice then writes the
\* notice to the owner's spool. EndBeforeStop writes the end first and stops
\* the steps after it. SendBeforeRecord pushes the event first, from memory,
\* and RecordEnd writes the end after it.
EndWorkflow ==
  /\ daemonUp
  /\ wfState = "stopping"
  /\ lock = 0
  /\ \A h \in Handlers : hStage[h] = "idle"
  /\ (EndBeforeStop \/ Running = {})
  /\ IF SendBeforeRecord
       THEN /\ ~announced
            /\ announced' = TRUE
            /\ endSent' = endSent + 1
            /\ UNCHANGED <<wfState, endQueued, spooled, noticed>>
       ELSE /\ wfState' = "ended"
            /\ UNCHANGED <<endQueued, endSent, announced, spooled, noticed>>
  /\ UNCHANGED <<procVars, runnerVars, handlerVars, journalVars, kidVars, pendingSettle, inbox,
                 budgetVars, authVars, ghostVars>>

RecordEnd ==
  /\ daemonUp
  /\ SendBeforeRecord
  /\ announced
  /\ wfState = "stopping"
  /\ wfState' = "ended"
  /\ UNCHANGED <<procVars, runnerVars, handlerVars, journalVars, kidVars, pendingSettle, inbox,
                 endQueued, endSent, announced, spooled, noticed, budgetVars, authVars, ghostVars>>

\* The end's notice goes to the owner's spool under a receipt named for the
\* workflow, and the spool keeps one line per receipt. It may run again until
\* the record says it ran, as a daemon that stopped between the two writes it
\* again. NoReceipt appends a line each time.
SpoolNotice ==
  /\ daemonUp
  /\ ~SendBeforeRecord
  /\ wfState = "ended"
  /\ ~noticed
  /\ IF spooled /\ ~NoReceipt THEN UNCHANGED endQueued ELSE endQueued' = TRUE
  /\ spooled' = TRUE
  /\ UNCHANGED <<procVars, runnerVars, handlerVars, journalVars, kidVars, pendingSettle, inbox,
                 wfState, endSent, announced, noticed, budgetVars, authVars, ghostVars>>

\* The workflow's record says its notice reached the spool, so no later daemon writes it.
MarkNoticed ==
  /\ daemonUp
  /\ spooled
  /\ ~noticed
  /\ noticed' = TRUE
  /\ UNCHANGED <<procVars, runnerVars, handlerVars, journalVars, kidVars, pendingSettle, inbox,
                 wfState, endQueued, endSent, announced, spooled, budgetVars, authVars, ghostVars>>

\* The outbox hands the end event to the owner's session once, and marks it
\* read with its receipt.
DeliverEnd ==
  /\ daemonUp
  /\ endQueued
  /\ endQueued' = FALSE
  /\ endSent' = endSent + 1
  /\ UNCHANGED <<procVars, runnerVars, handlerVars, journalVars, kidVars, pendingSettle, inbox,
                 wfState, announced, spooled, noticed, budgetVars, authVars, ghostVars>>

Next ==
  \/ \E i \in Calls : Issue(i) \/ Reply(i) \/ Settle(i) \/ LateSettle(i)
  \/ \E h \in Handlers, i \in Calls : Begin(h, i) \/ Retry(h, i)
  \/ \E h \in Handlers : Spawn(h) \/ Record(h)
  \/ \E k \in Kids : Report(k) \/ Exit(k) \/ StopStep(k)
  \/ RunnerCrash \/ RunnerStart \/ DaemonCrash \/ DaemonStart
  \/ Tick \/ OwnerLoses \/ HintArrives
  \/ StopWorkflow \/ OwnerRetires \/ EndWorkflow \/ RecordEnd \/ SpoolNotice \/ MarkNoticed \/ DeliverEnd

Spec == Init /\ [][Next]_vars

\* A call is dispatched at most once for each place in the journal.
DispatchOnce == \A i \in Calls : \A a \in Attempts : spawnsOf[i][a] <= 1

\* No step starts for a call that settled, or whose result the script saw.
SettledNeverDispatched == ~redispatched

\* A replay gives each call the answer the script first had for it, an inbox
\* read included.
ReplayDeterminism == ~diverged

\* Every running step has a holder, whatever became of the runner.
StepsHeld == \A k \in Running : kHolder[k] /= "none"

\* A workflow that ended leaves no step running.
EndedNoLiveStep == wfState = "ended" => Running = {}

\* A workflow never starts a step past its step count, its concurrency or its wall time.
WithinBudget == ~overBudget

\* A workflow never starts a step at a moment its owner could not.
NoActBeyondOwner == ~beyondOwner

\* The owner hears of the end once: never twice, a notice only for a workflow
\* that ended, and once the record says the notice went out, it is either
\* delivered or waiting in the outbox.
EndEventOnce ==
  /\ endSent <= 1
  /\ spooled => wfState = "ended"
  /\ noticed => (endSent + (IF endQueued THEN 1 ELSE 0)) = 1

\* Once the owner retired, its workflow has ended or is stopping, and the
\* runner never asks for another call nor does the daemon start another step
\* for it.
NoWorkflowOfRetiredOwner ==
  /\ ownerRetired => wfState \in {"stopping", "ended"}
  /\ ~actedRetired

====
