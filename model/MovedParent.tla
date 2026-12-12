---- MODULE MovedParent ----
\* A parent's far child after the parent moved to another machine (issue #819).
\*
\* The child runs on a third machine and reports through that machine's relay
\* outbox. Two daemons can collect for the parent's id: the one that serves the
\* parent now, and the one the parent left. A daemon that holds only the record
\* the parent left keeps a tombstone and answers nothing (`ParentMovedAway` in
\* `report.ts`). A daemon whose record stayed live, from a release before this
\* rule, refuses a child it never held.
\*
\* The outbox hands one entry to every connected daemon of the parent and lets
\* an answer settle the child's call. This spec states what keeps the child from
\* hearing a refusal the owner never gave: a refusal waits while a connected
\* daemon that serves the parent could still take the entry.
\*
\* Two ways to get it wrong are constants, so a configuration turns each on
\* alone:
\*   FirstAnswerWins  the first answer settles the call, whoever gave it
\*   StaleTakes       the daemon the parent left takes the entry into a record
\*                    that no longer serves the parent

CONSTANTS FirstAnswerWins, StaleTakes

VARIABLES
  served,   \* the machine that serves the parent now: "old" or "new"
  old,      \* the old machine's record: "live", "stale" (a leftover from a
            \* pre-fix release) or "released" (a tombstone that answers nothing)
  subOld,   \* the old machine's daemon collects for the parent
  subNew,   \* the new machine's daemon collects for it
  entry,    \* the child's outbox entry: "none", "waiting", "refused" or "taken"
  heldOld,  \* the entry was handed to the old machine's daemon
  heldNew,  \* the entry was handed to the new machine's daemon
  refusedByOld, \* the old machine's daemon refused, and its refusal waits
  answeredOld, \* the old machine's daemon answered once
  refusedAway, \* the child's call settled refused while no daemon that serves
               \* the parent was connected
  tookBy    \* which daemon took the entry: "none", "old" or "new"

vars == <<served, old, subOld, subNew, entry, heldOld, heldNew, refusedByOld, answeredOld, refusedAway, tookBy>>

Init == /\ served = "old" /\ old = "live"
        /\ subOld = TRUE /\ subNew = FALSE
        /\ entry = "none" /\ heldOld = FALSE /\ heldNew = FALSE
        /\ refusedByOld = FALSE /\ answeredOld = FALSE
        /\ refusedAway = FALSE /\ tookBy = "none"

\* The crossing releases the record: this build leaves a tombstone.
Move == /\ served = "old" /\ old = "live"
        /\ served' = "new" /\ old' = "released"
        /\ UNCHANGED <<subOld, subNew, entry, heldOld, heldNew, refusedByOld, answeredOld, refusedAway, tookBy>>

\* The old machine released under a daemon that predates the tombstone rule.
StaleMove == /\ served = "old" /\ old = "live"
             /\ served' = "new" /\ old' = "stale"
             /\ UNCHANGED <<subOld, subNew, entry, heldOld, heldNew, refusedByOld, answeredOld, refusedAway, tookBy>>

ConnectOld == /\ ~subOld
              /\ subOld' = TRUE
              /\ heldOld' = (heldOld \/ entry = "waiting")
              /\ UNCHANGED <<served, old, subNew, entry, heldNew, refusedByOld, answeredOld, refusedAway, tookBy>>

ConnectNew == /\ served = "new" /\ ~subNew
              /\ subNew' = TRUE
              /\ heldNew' = (heldNew \/ entry = "waiting")
              /\ UNCHANGED <<served, old, subOld, entry, heldOld, refusedByOld, answeredOld, refusedAway, tookBy>>

\* The child reports: the outbox keeps the entry and hands it to every daemon
\* collecting for the parent.
Report == /\ entry = "none"
          /\ entry' = "waiting"
          /\ heldOld' = subOld
          /\ heldNew' = (served = "new" /\ subNew)
          /\ UNCHANGED <<served, old, subOld, subNew, refusedByOld, answeredOld, refusedAway, tookBy>>

\* The daemon that serves the parent takes the entry.
TakeNew == /\ served = "new" /\ subNew /\ heldNew /\ entry = "waiting"
           /\ entry' = "taken" /\ tookBy' = "new"
           /\ UNCHANGED <<served, old, subOld, subNew, heldOld, heldNew, refusedByOld, answeredOld, refusedAway>>

\* A live record on the old machine refuses a child it does not hold. Without
\* the rule it settles the child's call; with it the refusal waits while the
\* daemon that serves the parent is connected.
RefuseOld == /\ old = "stale" /\ subOld /\ heldOld /\ entry = "waiting" /\ ~answeredOld
             /\ answeredOld' = TRUE
             /\ IF FirstAnswerWins \/ ~(served = "new" /\ subNew)
                THEN entry' = "refused" /\ refusedByOld' = FALSE
                     /\ refusedAway' = ~(served = "new" /\ subNew)
                ELSE entry' = "waiting" /\ refusedByOld' = TRUE /\ refusedAway' = FALSE
             /\ UNCHANGED <<served, old, subOld, subNew, heldOld, heldNew, tookBy>>

\* A live record on the old machine takes the entry into a registry that no
\* longer serves the parent.
TakeOld == /\ StaleTakes /\ old = "stale" /\ subOld /\ heldOld /\ entry = "waiting"
           /\ entry' = "taken" /\ tookBy' = "old"
           /\ UNCHANGED <<served, old, subOld, subNew, heldOld, heldNew, refusedByOld, answeredOld, refusedAway>>

\* The old machine stops collecting. A refusal it gave waits no longer, and
\* settles when no other daemon of the parent holds the entry.
DropOld == /\ subOld
           /\ subOld' = FALSE /\ heldOld' = FALSE
           /\ IF refusedByOld /\ ~(served = "new" /\ subNew /\ heldNew)
              THEN entry' = "refused" /\ refusedByOld' = FALSE
                   /\ refusedAway' = ~(served = "new" /\ subNew)
              ELSE UNCHANGED <<entry, refusedByOld, refusedAway>>
           /\ UNCHANGED <<served, old, subNew, heldNew, answeredOld, tookBy>>

\* The daemon that serves the parent stops collecting, so nothing can take the
\* entry any more. A refusal that waited settles.
DropNew == /\ subNew
           /\ subNew' = FALSE /\ heldNew' = FALSE
           /\ IF refusedByOld
              THEN entry' = "refused" /\ refusedByOld' = FALSE /\ refusedAway' = TRUE
              ELSE UNCHANGED <<entry, refusedByOld, refusedAway>>
           /\ UNCHANGED <<served, old, subOld, heldOld, answeredOld, tookBy>>

Next == Move \/ StaleMove \/ ConnectOld \/ ConnectNew \/ Report \/ TakeNew \/ RefuseOld \/ TakeOld \/ DropOld \/ DropNew

Spec == Init /\ [][Next]_vars

\* The child hears "refused" only when no daemon that served the parent was
\* connected to take its report.
RefusalOnlyWithoutOwner == entry = "refused" => refusedAway

\* Only the daemon that serves the parent takes the report.
TakenByOwner == entry = "taken" => tookBy = "new"

====
