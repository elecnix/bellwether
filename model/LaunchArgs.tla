---- MODULE LaunchArgs ----
\* Launch arguments a restart adds or removes, and the plan that carries them
\* to every later restart and resume (issue #884). A session's spawn may give it
\* a widening flag (`SpawnHasW`). A restart may add that flag or remove it; the
\* record keeps the plan of what was added and removed, and each launch,
\* restart or resume replays it. A widening that a session asks for itself
\* waits on the operator's your-attention card, and a parent may give its child
\* the flag only when its own launch line already carries it.
\*
\* What the spec judges:
\*   PlanSurvives         every restart and resume launches the plan's line
\*   WidenHasGrant        a widened line runs only with a grant (an approved
\*                        card, or a parent whose own line carries the flag)
\*   SelfWaitsApproval    a self-restart's added flag took effect only after
\*                        the operator approved on the card
\*   ParentWithinOwnLine  a parent gave a flag its own line does not carry only
\*                        as never taking effect
\*   AnsweredRan          the record says answered only after a launch ran
\*   GrantFollowsReadBack  a self-widening runs only after a read-back of the
\*                        posted card, at its posted version, with an Approve
\*                        answer
\*
\* Four ways to get it wrong are constants, so a configuration turns each on
\* alone:
\*   SkipCard         a self widening request goes to the wait without a card
\*   ForgetPlan       a restart launches without what the plan added
\*   ParentUnchecked  a parent without the flag may give it to its child
\*   SkipVersion      the read-back judges the card without its version
\*
\* The poster of a card can revise it until it is answered, back to the posted
\* content included, and every revision raises its version. An answer event is
\* only a wake-up, which may come at any time and more than once: the daemon
\* reads the card back and takes the answer from that read, which may fail.
\*
\* The stored answer stands for a person's answer. The inbox only lets its owner
\* role post one (`POST /v1/cards/<id>/answer`), so an approval is only as
\* strong as the custody of the owner token.
EXTENDS Naturals

CONSTANTS SkipCard,
          ForgetPlan,
          ParentUnchecked,
          SkipVersion,
          SpawnHasW,
          ParentHasW

VARIABLES
  lineW,       \* the harness process now runs with the widening flag W
  planAddedW,  \* the plan's added list holds W
  planRemovedW,\* the plan's removed list holds W
  approvedAdd, \* the grant the add that put W on the line had
  rec,         \* the request: "none", "approving", "waiting", "acted", "answered" or "stalled"
  who,         \* who asked: "none", "self" or "parent"
  change,      \* what the request does: "none", "add" or "remove"
  card,        \* the operator's card: "none", "open", "approved" or "declined"
  cardVer,     \* the version the inbox holds the card at
  cardSame,    \* whether the card holds the posted content
  answer,      \* the stored answer: "none", "approve" or "decline"
  grantRead,   \* what the read that approved the card saw
  restarts,    \* how many restarts ran, up to two
  resumed      \* whether a resume ran

cardVars == <<cardVer, cardSame, answer, grantRead>>
vars == <<lineW, planAddedW, planRemovedW, approvedAdd, rec, who, change, card, restarts, resumed, cardVars>>

NoRead == [ver |-> 0, same |-> FALSE, answer |-> "none"]

Init == /\ lineW = SpawnHasW
        /\ planAddedW = FALSE
        /\ planRemovedW = FALSE
        /\ approvedAdd = FALSE
        /\ rec = "none"
        /\ who = "none"
        /\ change = "none"
        /\ card = "none"
        /\ restarts = 0
        /\ resumed = FALSE
        /\ cardVer = 1
        /\ cardSame = TRUE
        /\ answer = "none"
        /\ grantRead = NoRead

\* ---------------- a session asks for a change ----------------
\* A self-restart adds the widening flag: it waits on the operator's card, or,
\* with SkipCard on, goes straight to the wait as the fault does.
AskSelfAdd == /\ rec = "none"
             /\ ~SkipCard
             /\ ~planAddedW
             /\ ~lineW
             /\ rec' = "approving"
             /\ card' = "open"
             /\ who' = "self"
             /\ change' = "add"
             /\ UNCHANGED <<lineW, planAddedW, planRemovedW, approvedAdd, restarts, resumed, cardVars>>

SelfAddNoCard == /\ rec = "none"
                /\ SkipCard
                /\ ~planAddedW
                /\ ~lineW
                /\ rec' = "waiting"
                /\ card' = "none"
                /\ who' = "self"
                /\ change' = "add"
                /\ UNCHANGED <<lineW, planAddedW, planRemovedW, approvedAdd, restarts, resumed, cardVars>>

\* A parent adds the widening flag: allowed only when its own line carries it,
\* or, with ParentUnchecked on, whatever its line says.
AskParentAdd == /\ rec = "none"
               /\ (ParentHasW \/ ParentUnchecked)
               /\ ~planAddedW
               /\ ~lineW
               /\ rec' = "waiting"
               /\ who' = "parent"
               /\ change' = "add"
               /\ card' = "none"
               /\ UNCHANGED <<lineW, planAddedW, planRemovedW, approvedAdd, restarts, resumed, cardVars>>

\* A self-restart narrows: it takes the flag off, which needs no approval.
AskRemove == /\ rec = "none"
            /\ lineW
            /\ (planAddedW \/ planRemovedW \/ SpawnHasW)
            /\ rec' = "waiting"
            /\ who' = "self"
            /\ change' = "remove"
            /\ card' = "none"
            /\ UNCHANGED <<lineW, planAddedW, planRemovedW, approvedAdd, restarts, resumed, cardVars>>

\* ---------------- the card, before and after its answer ----------------
\* The poster revises the card: the content changes, or changes back.
CardRevise == /\ rec = "approving"
             /\ answer = "none"
             /\ cardVer < 3
             /\ cardVer' = cardVer + 1
             /\ cardSame' \in BOOLEAN
             /\ UNCHANGED <<lineW, planAddedW, planRemovedW, approvedAdd, rec, who, change, card, restarts, resumed, answer, grantRead>>

PersonAnswers == /\ rec = "approving"
                /\ answer = "none"
                /\ answer' \in {"approve", "decline"}
                /\ UNCHANGED <<lineW, planAddedW, planRemovedW, approvedAdd, rec, who, change, card, restarts, resumed, cardVer, cardSame, grantRead>>

\* An answer event wakes the daemon, real or not, and it reads the card back.
Approves == /\ answer = "approve"
           /\ cardSame
           /\ (cardVer = 1 \/ SkipVersion)

ReadGrants == /\ rec = "approving"
             /\ Approves
             /\ card' = "approved"
             /\ rec' = "waiting"
             /\ grantRead' = [ver |-> cardVer, same |-> cardSame, answer |-> answer]
             /\ UNCHANGED <<lineW, planAddedW, planRemovedW, approvedAdd, who, change, restarts, resumed, cardVer, cardSame, answer>>

\* Anything else counts as declined, a read that fails included.
ReadDeclines == /\ rec = "approving"
               /\ card' = "declined"
               /\ rec' = "stalled"
               /\ UNCHANGED <<lineW, planAddedW, planRemovedW, approvedAdd, who, change, restarts, resumed, cardVars>>

\* ---------------- the turn ends, and the act runs ----------------
Take == /\ rec = "waiting"
       /\ rec' = "acted"
       /\ UNCHANGED <<lineW, planAddedW, planRemovedW, approvedAdd, who, change, card, restarts, resumed, cardVars>>

\* The restart launches the harness again on the plan. ForgetPlan drops what
\* the plan added from the line the harness gets, as an older daemon that
\* rebuilt the line without the caller's arguments did.
RunAdd == /\ rec = "acted"
         /\ restarts < 2
         /\ change = "add"
         /\ ~ForgetPlan
         /\ restarts' = restarts + 1
         /\ rec' = "answered"
         /\ planAddedW' = TRUE
         /\ planRemovedW' = FALSE
         /\ lineW' = TRUE
         /\ approvedAdd' = (card = "approved" \/ who = "parent")
         /\ UNCHANGED <<who, change, card, resumed, cardVars>>

RunAddForget == /\ rec = "acted"
         /\ restarts < 2
               /\ change = "add"
               /\ ForgetPlan
               /\ restarts' = restarts + 1
               /\ rec' = "answered"
               /\ planAddedW' = TRUE
               /\ planRemovedW' = FALSE
               /\ lineW' = (SpawnHasW /\ ~planRemovedW)
               /\ approvedAdd' = (card = "approved" \/ who = "parent")
               /\ UNCHANGED <<who, change, card, resumed, cardVars>>

RunRemove == /\ rec = "acted"
         /\ restarts < 2
            /\ change = "remove"
            /\ restarts' = restarts + 1
            /\ rec' = "answered"
            /\ planRemovedW' = TRUE
            /\ planAddedW' = FALSE
            /\ lineW' = FALSE
            /\ approvedAdd' = FALSE
            /\ UNCHANGED <<who, change, card, resumed, cardVars>>

\* A resume launches the plan's line again, as a restart does.
Resume == /\ (rec = "none" \/ rec = "answered" \/ rec = "stalled")
         /\ lineW' = ((SpawnHasW /\ ~planRemovedW) \/ planAddedW)
         /\ resumed' = TRUE
         /\ UNCHANGED <<planAddedW, planRemovedW, approvedAdd, rec, who, change, card, restarts, cardVars>>

Forget == /\ (rec = "answered" \/ rec = "stalled")
         /\ rec' = "none"
         /\ who' = "none"
         /\ change' = "none"
         /\ card' = "none"
         /\ cardVer' = 1
         /\ cardSame' = TRUE
         /\ answer' = "none"
         /\ grantRead' = NoRead
         /\ UNCHANGED <<lineW, planAddedW, planRemovedW, approvedAdd, restarts, resumed>>

Next == AskSelfAdd \/ SelfAddNoCard \/ AskParentAdd \/ AskRemove \/ CardRevise \/ PersonAnswers \/ ReadGrants \/ ReadDeclines \/ Take \/ RunAdd \/ RunAddForget \/ RunRemove \/ Resume \/ Forget
Spec == Init /\ [][Next]_vars

\* ---- Invariants ----
\* Every restart and resume launches the plan's line.
PlanSurvives == ((restarts > 0) \/ resumed) =>
  (lineW = ((SpawnHasW /\ ~planRemovedW) \/ planAddedW))
\* A line that runs wider than the spawn runs only with a grant.
WidenHasGrant == (lineW /\ ~SpawnHasW) => (planAddedW /\ approvedAdd)
\* A self-restart's added flag took effect only after the card was approved.
SelfWaitsApproval == (rec = "acted" /\ who = "self" /\ change = "add") => (card = "approved")
\* A parent never gave a flag its own line does not carry.
ParentWithinOwnLine == (lineW /\ ~SpawnHasW /\ who = "parent") => ParentHasW
\* The record says answered only after a restart ran.
AnsweredRan == rec = "answered" => restarts >= 1
\* A self-widening goes on only after a read of the posted version, holding the
\* posted content, with an Approve answer.
GrantFollowsReadBack == (card = "approved") =>
  (grantRead.ver = 1 /\ grantRead.same /\ grantRead.answer = "approve")
====
