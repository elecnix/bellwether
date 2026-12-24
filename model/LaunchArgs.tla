---- MODULE LaunchArgs ----
\* Launch arguments a restart adds or removes, and the plan that carries them
\* to every later restart and resume (issue #884). A session's spawn may give it
\* a flag W (`SpawnHasW`). A restart may add that flag or remove it; the record
\* keeps the plan of what was added and removed, and each launch, restart or
\* resume replays it. Bellwether doesn't judge what W allows: the session
\* itself, its parent or another session may ask, and every request waits only
\* on the session's turn.
\*
\* What the spec judges:
\*   PlanSurvives   every restart and resume launches the plan's line
\*   AnsweredRan    the record says answered only after a launch ran
\*   NoGate         no request waits on anything but the turn: whoever asks,
\*                  the request is waiting from its first step
\*
\* Two ways to get it wrong are constants, so a configuration turns each on
\* alone:
\*   ForgetPlan     a restart launches without what the plan added
\*   GateSelf       a self-restart that adds W waits on an approval first, as
\*                  the operator's card did before this change
EXTENDS Naturals

CONSTANTS ForgetPlan,
          GateSelf,
          SpawnHasW

VARIABLES
  lineW,       \* the harness process now runs with the flag W
  planAddedW,  \* the plan's added list holds W
  planRemovedW,\* the plan's removed list holds W
  rec,         \* the request: "none", "held", "waiting", "acted", "answered"
  who,         \* who asked: "none", "self", "parent" or "other"
  change,      \* what the request does: "none", "add" or "remove"
  restarts,    \* how many restarts ran, up to two
  resumed      \* whether a resume ran

vars == <<lineW, planAddedW, planRemovedW, rec, who, change, restarts, resumed>>

Init == /\ lineW = SpawnHasW
        /\ planAddedW = FALSE
        /\ planRemovedW = FALSE
        /\ rec = "none"
        /\ who = "none"
        /\ change = "none"
        /\ restarts = 0
        /\ resumed = FALSE

\* ---------------- a session asks for a change ----------------
\* Any caller adds W. With GateSelf on, a self-restart's add is held first, as
\* the card held it.
AskAdd(w) == /\ rec = "none"
             /\ ~planAddedW
             /\ ~lineW
             /\ rec' = IF GateSelf /\ w = "self" THEN "held" ELSE "waiting"
             /\ who' = w
             /\ change' = "add"
             /\ UNCHANGED <<lineW, planAddedW, planRemovedW, restarts, resumed>>

\* Any caller takes W off.
AskRemove(w) == /\ rec = "none"
                /\ lineW
                /\ rec' = "waiting"
                /\ who' = w
                /\ change' = "remove"
                /\ UNCHANGED <<lineW, planAddedW, planRemovedW, restarts, resumed>>

\* The held request moves on, as an approval would have moved it.
Release == /\ rec = "held"
           /\ rec' = "waiting"
           /\ UNCHANGED <<lineW, planAddedW, planRemovedW, who, change, restarts, resumed>>

\* ---------------- the turn ends, and the act runs ----------------
Take == /\ rec = "waiting"
       /\ rec' = "acted"
       /\ UNCHANGED <<lineW, planAddedW, planRemovedW, who, change, restarts, resumed>>

\* The restart launches the harness again on the plan. ForgetPlan drops what
\* the plan added from the line the harness gets, as an older daemon that
\* rebuilt the line without the caller's arguments did.
RunAdd == /\ rec = "acted"
          /\ restarts < 2
          /\ change = "add"
          /\ restarts' = restarts + 1
          /\ rec' = "answered"
          /\ planAddedW' = TRUE
          /\ planRemovedW' = FALSE
          /\ lineW' = IF ForgetPlan THEN (SpawnHasW /\ ~planRemovedW) ELSE TRUE
          /\ UNCHANGED <<who, change, resumed>>

RunRemove == /\ rec = "acted"
             /\ restarts < 2
             /\ change = "remove"
             /\ restarts' = restarts + 1
             /\ rec' = "answered"
             /\ planRemovedW' = TRUE
             /\ planAddedW' = FALSE
             /\ lineW' = FALSE
             /\ UNCHANGED <<who, change, resumed>>

\* A resume launches the plan's line again, as a restart does.
Resume == /\ (rec = "none" \/ rec = "answered")
          /\ lineW' = ((SpawnHasW /\ ~planRemovedW) \/ planAddedW)
          /\ resumed' = TRUE
          /\ UNCHANGED <<planAddedW, planRemovedW, rec, who, change, restarts>>

Forget == /\ rec = "answered"
          /\ rec' = "none"
          /\ who' = "none"
          /\ change' = "none"
          /\ UNCHANGED <<lineW, planAddedW, planRemovedW, restarts, resumed>>

Callers == {"self", "parent", "other"}

Next == \/ \E w \in Callers : AskAdd(w) \/ AskRemove(w)
        \/ Release \/ Take \/ RunAdd \/ RunRemove \/ Resume \/ Forget
Spec == Init /\ [][Next]_vars

\* ---- Invariants ----
\* Every restart and resume launches the plan's line.
PlanSurvives == ((restarts > 0) \/ resumed) =>
  (lineW = ((SpawnHasW /\ ~planRemovedW) \/ planAddedW))
\* The record says answered only after a restart ran.
AnsweredRan == rec = "answered" => restarts >= 1
\* Nothing but the turn stands between a request and its act.
NoGate == rec # "held"
====
