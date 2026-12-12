---- MODULE MovedParent ----
\* A parent's far child after the parent moved to another machine (issue #819).
\*
\* The child runs on a third machine and reports through that machine's relay
\* outbox. Two daemons can collect for the parent's id: the one that serves the
\* parent now, and the one the parent left. A daemon that holds only the record
\* the parent left keeps a tombstone and answers nothing (`ParentMovedAway` in
\* `report.ts`). A daemon whose record stayed live, from a release before this
\* rule, collects for the id and refuses a child it never held.
\*
\* This spec states what keeps the child from hearing that refusal: only the
\* daemon that serves the parent may refuse for good. A daemon says at its
\* subscribe which parents it serves, and says again in each answer, so a
\* refusal from any other machine leaves the entry waiting for the daemon that
\* serves the parent, connected or not. A daemon too old to say which parents
\* it serves counts as one that serves none, and its refusal waits too. The
\* daemon that serves the parent also takes the entry without a drain, because
\* a subscribe that only updates its child list hands over the plain reports
\* that wait and no one-shot request.
\*
\* Two ways to get it wrong are constants, so a configuration turns each on
\* alone:
\*   FirstAnswerWins  the first answer settles the child's call, whoever gave it
\*   StaleTakes       the answer of the daemon the parent left settles the
\*                    child's call, and that daemon keeps the entry

CONSTANTS FirstAnswerWins, StaleTakes

VARIABLES
  served,   \* the machine that serves the parent now: "old" or "new"
  old,      \* the old machine's record: "live", "stale" (a leftover from a
            \* pre-fix release) or "released" (a tombstone that answers nothing)
  subOld,   \* the old machine's daemon collects for the parent
  subNew,   \* the new machine's daemon collects for it
  entry,    \* the child's outbox entry: "none", "waiting", "refused" or "taken"
  refusedBy, \* which daemon ended the call with a refusal: "none", "old" or "new"
  tookBy    \* which daemon took the entry: "none", "old" or "new"

vars == <<served, old, subOld, subNew, entry, refusedBy, tookBy>>

Init == /\ served = "old" /\ old = "live"
        /\ subOld = TRUE /\ subNew = FALSE
        /\ entry = "none" /\ refusedBy = "none" /\ tookBy = "none"

\* The crossing releases the record: this build leaves a tombstone.
Move == /\ served = "old" /\ old = "live"
        /\ served' = "new" /\ old' = "released"
        /\ UNCHANGED <<subOld, subNew, entry, refusedBy, tookBy>>

\* The old machine released under a daemon that predates the tombstone rule.
StaleMove == /\ served = "old" /\ old = "live"
             /\ served' = "new" /\ old' = "stale"
             /\ UNCHANGED <<subOld, subNew, entry, refusedBy, tookBy>>

ConnectOld == /\ ~subOld
              /\ subOld' = TRUE
              /\ UNCHANGED <<served, old, subNew, entry, refusedBy, tookBy>>

\* The daemon that serves the parent connects and drains what waits.
ConnectNew == /\ served = "new" /\ ~subNew
              /\ subNew' = TRUE
              /\ UNCHANGED <<served, old, subOld, entry, refusedBy, tookBy>>

\* The daemon that serves the parent connects for a child-list update, so the
\* outbox sends it nothing and it still takes the entry when it answers.
ConnectNewQuiet == /\ served = "new" /\ ~subNew
                   /\ subNew' = TRUE
                   /\ UNCHANGED <<served, old, subOld, entry, refusedBy, tookBy>>

\* The child reports, and the outbox keeps the entry.
Report == /\ entry = "none"
          /\ entry' = "waiting"
          /\ UNCHANGED <<served, old, subOld, subNew, refusedBy, tookBy>>

\* The daemon that serves the parent takes the entry, handed to it or not.
TakeNew == /\ served = "new" /\ subNew /\ entry = "waiting"
           /\ entry' = "taken" /\ tookBy' = "new"
           /\ UNCHANGED <<served, old, subOld, subNew, refusedBy>>

\* A live record on the old machine refuses a child it does not hold. Only the
\* owner rule keeps that refusal from ending the child's call.
RefuseOld == /\ old = "stale" /\ subOld /\ entry = "waiting"
             /\ IF FirstAnswerWins
                THEN entry' = "refused" /\ refusedBy' = "old"
                ELSE UNCHANGED <<entry, refusedBy>>
             /\ UNCHANGED <<served, old, subOld, subNew, tookBy>>

\* A live record on the old machine takes the entry into a registry that no
\* longer serves the parent.
TakeOld == /\ StaleTakes /\ old = "stale" /\ subOld /\ entry = "waiting"
           /\ entry' = "taken" /\ tookBy' = "old"
           /\ UNCHANGED <<served, old, subOld, subNew, refusedBy>>

\* Either daemon stops collecting. A refusal that waits is not one the machine
\* that keeps the child applied, so the entry stays for the daemon that serves
\* the parent, whenever it connects.
DropOld == /\ subOld /\ subOld' = FALSE
           /\ UNCHANGED <<served, old, subNew, entry, refusedBy, tookBy>>

DropNew == /\ subNew /\ subNew' = FALSE
           /\ UNCHANGED <<served, old, subOld, entry, refusedBy, tookBy>>

Next == Move \/ StaleMove \/ ConnectOld \/ ConnectNew \/ ConnectNewQuiet \/ Report \/ TakeNew \/ RefuseOld \/ TakeOld \/ DropOld \/ DropNew

Spec == Init /\ [][Next]_vars

\* The child hears "refused" only from the daemon that serves the parent.
OnlyOwnerRefuses == entry = "refused" => refusedBy = "new"

\* Only the daemon that serves the parent takes the report.
TakenByOwner == entry = "taken" => tookBy = "new"

====
