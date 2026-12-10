---- MODULE FarJudge ----
\* The far judge (issue #693, its far half). A child on another machine is
\* judged by its own machine's daemon, which reads the child's turn there and
\* relays each verdict through its relay outbox: a stuck event for one call,
\* and the idle event that ends a turn. The parent's daemon takes each entry
\* by its receipt and offers the event to the parent.
\*
\* The hand-over: the parent judges the child itself until it takes the far
\* daemon's `judging` entry for the child's pane, which that daemon appends
\* before its first verdict, with the turn number it starts counting after on
\* the relay record. Every turn up to that number stays the parent's to tell,
\* and a second announcement, after a far restart before the record was
\* written, can only raise it. A turn that ends between the two can be judged on both
\* sides, so the parent offers a far idle only for a turn newer than the one
\* its record says it told, and a far stuck only for a call other than the
\* one it told.
\*
\* The far daemon appends the entry, then writes what it told on the relay
\* record, and its memory comes back from that record after a restart. An
\* entry's receipt comes from what it tells, so one the daemon appends again
\* after a restart between the two writes is the same entry. An entry stays
\* on the far disk until the parent's acknowledgement removes it, so a link
\* that drops after the parent took an entry hands it over again, and the
\* parent takes a receipt once. Entries cross in any order.
EXTENDS Naturals, FiniteSets

\* Calibrations, each FALSE in the code:
\* RecordBeforeEntry: the far daemon writes the record before it appends the
\*   entry, so a far restart between the two loses the entry.
\* FreshReceipts: each append takes a new receipt, so the entry a far restart
\*   appends again is a second one.
\* ParentNoCheck: the parent offers a far stuck verdict without comparing the
\*   call with the one its record says it told.
\* BothOffer: the parent keeps judging after it took `judging`, and offers a
\*   far idle verdict without comparing the turn with the one it told.
\* SeedAtFollow: a far daemon that starts again counts turns from herdr's
\*   number at that moment, not from the relay record.
\* StopAtJudging: the parent stops telling turns when it takes `judging`,
\*   even a turn up to the number the far daemon counts after.
CONSTANTS MaxCalls, MaxTurns, MaxRestarts, MaxDrops,
          RecordBeforeEntry, FreshReceipts, ParentNoCheck, BothOffer, SeedAtFollow, StopAtJudging

ASSUME MaxCalls \in Nat /\ MaxTurns \in Nat /\ MaxRestarts \in Nat /\ MaxDrops \in Nat
ASSUME RecordBeforeEntry \in BOOLEAN /\ FreshReceipts \in BOOLEAN /\ ParentNoCheck \in BOOLEAN /\ BothOffer \in BOOLEAN /\ SeedAtFollow \in BOOLEAN /\ StopAtJudging \in BOOLEAN

Notices == {"stuck"} \X (1..MaxCalls) \cup {"idle"} \X (1..MaxTurns)
Max(a, b) == IF a > b THEN a ELSE b

\* The child: open is its open call (0 for none), calls the calls it made,
\* turns the turns it ended, stuckDue whether the open call is past the
\* threshold.
\* The far daemon: rTold, rTurn and rJudging are the relay record's told call,
\* told turn and announced pane; mTold, mTurn and following its memory;
\* pending the entry it is writing, at step; outbox the entries on its disk,
\* each <<kind, number, receipt>>, where the receipt is 0 unless
\* FreshReceipts; nextR the next fresh receipt.
\* The parent: taken the entries it took.
\* offered how many times each notice
\* reached the parent, pJudges whether it still judges the child itself,
\* pBase the turn the far daemon counts after, pTold and pStuck the turn and
\* call its record says it told.
VARIABLES open, calls, turns, stuckDue,
          rTold, rTurn, rJudging, mTold, mTurn, following, pending, step, outbox, nextR, down, restarts,
          taken, offered, pJudges, pBase, pTold, pStuck,
          link, drops

child == <<open, calls, turns, stuckDue>>
far == <<rTold, rTurn, rJudging, mTold, mTurn, following, pending, step, outbox, nextR, down, restarts>>
parent == <<taken, offered, pJudges, pBase, pTold, pStuck>>
net == <<link, drops>>
vars == <<child, far, parent, net>>

NoPending == <<"none", 0>>

Init ==
  /\ open = 0 /\ calls = 0 /\ turns = 0 /\ stuckDue = FALSE
  /\ rTold = 0 /\ rTurn = 0 /\ rJudging = FALSE
  /\ mTold = 0 /\ mTurn = 0 /\ following = FALSE
  /\ pending = NoPending /\ step = 0 /\ outbox = {} /\ nextR = 1
  /\ down = FALSE /\ restarts = 0
  /\ taken = {} /\ offered = [n \in Notices |-> 0] /\ pJudges = TRUE /\ pBase = 0 /\ pTold = 0 /\ pStuck = 0
  /\ link = TRUE /\ drops = 0

\* The child's turn: a call starts, outlives the threshold, returns; a turn ends.
StartCall ==
  /\ open = 0 /\ calls < MaxCalls
  /\ calls' = calls + 1 /\ open' = calls + 1 /\ stuckDue' = FALSE
  /\ UNCHANGED <<turns, far, parent, net>>
CallAges ==
  /\ open # 0 /\ ~stuckDue
  /\ stuckDue' = TRUE
  /\ UNCHANGED <<open, calls, turns, far, parent, net>>
EndCall ==
  /\ open # 0
  /\ open' = 0 /\ stuckDue' = FALSE
  /\ UNCHANGED <<calls, turns, far, parent, net>>
EndTurn ==
  /\ open = 0 /\ turns < MaxTurns
  /\ turns' = turns + 1
  /\ UNCHANGED <<open, calls, stuckDue, far, parent, net>>

\* The child's adapter says hello, and the far daemon starts to follow it. A
\* pane it announced before comes back from the record; a new one is
\* announced, counting after the turns herdr numbered so far, which the parent
\* judged itself.
Follow ==
  /\ ~down /\ ~following /\ pending = NoPending
  /\ following' = TRUE /\ mTold' = rTold
  /\ IF rJudging
       THEN /\ mTurn' = IF SeedAtFollow THEN turns ELSE rTurn
            /\ UNCHANGED <<pending, step>>
       ELSE /\ mTurn' = turns /\ pending' = <<"judging", turns>> /\ step' = 0
  /\ UNCHANGED <<child, rTold, rTurn, rJudging, outbox, nextR, down, restarts, parent, net>>

\* The far judge decides a notice, then writes the record and appends the
\* entry, in the order the code uses unless RecordBeforeEntry.
JudgeStuck ==
  /\ ~down /\ following /\ pending = NoPending
  /\ open # 0 /\ stuckDue /\ mTold # open
  /\ mTold' = open /\ pending' = <<"stuck", open>> /\ step' = 0
  /\ UNCHANGED <<child, rTold, rTurn, rJudging, mTurn, following, outbox, nextR, down, restarts, parent, net>>
JudgeIdle ==
  /\ ~down /\ following /\ pending = NoPending
  /\ turns > mTurn
  /\ mTurn' = mTurn + 1 /\ pending' = <<"idle", mTurn + 1>> /\ step' = 0
  /\ UNCHANGED <<child, rTold, rTurn, rJudging, mTold, following, outbox, nextR, down, restarts, parent, net>>

WriteRecord ==
  /\ rTold' = IF pending[1] = "stuck" THEN pending[2] ELSE rTold
  /\ rTurn' = IF pending[1] \in {"idle", "judging"} THEN pending[2] ELSE rTurn
  /\ rJudging' = (rJudging \/ pending[1] = "judging")
Append ==
  /\ outbox' = outbox \cup {<<pending[1], pending[2], IF FreshReceipts THEN nextR ELSE 0>>}
  /\ nextR' = IF FreshReceipts THEN nextR + 1 ELSE nextR

FirstWrite ==
  /\ ~down /\ pending # NoPending /\ step = 0
  /\ IF RecordBeforeEntry
       THEN WriteRecord /\ UNCHANGED <<outbox, nextR>>
       ELSE Append /\ UNCHANGED <<rTold, rTurn, rJudging>>
  /\ step' = 1
  /\ UNCHANGED <<child, mTold, mTurn, following, pending, down, restarts, parent, net>>
SecondWrite ==
  /\ ~down /\ pending # NoPending /\ step = 1
  /\ IF RecordBeforeEntry
       THEN Append /\ UNCHANGED <<rTold, rTurn, rJudging>>
       ELSE WriteRecord /\ UNCHANGED <<outbox, nextR>>
  /\ pending' = NoPending /\ step' = 0
  /\ UNCHANGED <<child, mTold, mTurn, following, down, restarts, parent, net>>

\* The parent's daemon takes an entry over the link, once per receipt. The
\* acknowledgement that removes it is a separate step a dropped link can lose.
Offer(n) == offered' = [offered EXCEPT ![n] = @ + 1]

Take(e) ==
  /\ link /\ e \in outbox /\ e \notin taken
  /\ taken' = taken \cup {e}
  /\ CASE e[1] = "judging" ->
            /\ pJudges' = BothOffer /\ pBase' = Max(pBase, e[2])
            /\ UNCHANGED <<offered, pTold, pStuck>>
       [] e[1] = "stuck" ->
            /\ IF ~ParentNoCheck /\ pStuck = e[2]
                 THEN UNCHANGED <<offered, pStuck>>
                 ELSE Offer(<<"stuck", e[2]>>) /\ pStuck' = e[2]
            /\ UNCHANGED <<pJudges, pBase, pTold>>
       [] e[1] = "idle" ->
            /\ IF ~BothOffer /\ e[2] <= pTold
                 THEN UNCHANGED <<offered, pTold>>
                 ELSE Offer(<<"idle", e[2]>>) /\ pTold' = Max(pTold, e[2])
            /\ UNCHANGED <<pJudges, pBase, pStuck>>
  /\ UNCHANGED <<child, far, net>>
Ack(e) ==
  /\ link /\ ~down /\ e \in outbox /\ e \in taken
  /\ outbox' = outbox \ {e}
  /\ UNCHANGED <<child, rTold, rTurn, rJudging, mTold, mTurn, following, pending, step, nextR, down, restarts, parent, net>>

\* The parent's own watcher, while it judges the child, and after that for a
\* turn up to the one the far daemon counts after: it writes the turn it
\* tells on the record before it offers the idle event.
ParentIdle ==
  /\ pTold < turns
  /\ pJudges \/ (~StopAtJudging /\ pTold < pBase)
  /\ pTold' = pTold + 1 /\ Offer(<<"idle", pTold + 1>>)
  /\ UNCHANGED <<child, far, taken, pJudges, pBase, pStuck, net>>

LinkDrops ==
  /\ link /\ drops < MaxDrops
  /\ link' = FALSE /\ drops' = drops + 1
  /\ UNCHANGED <<child, far, parent>>
LinkComes ==
  /\ ~link /\ link' = TRUE
  /\ UNCHANGED <<child, far, parent, drops>>

\* The far daemon stops: what it held in memory goes; its disk stays.
Crash ==
  /\ ~down /\ restarts < MaxRestarts
  /\ down' = TRUE /\ following' = FALSE /\ pending' = NoPending /\ step' = 0
  /\ UNCHANGED <<child, rTold, rTurn, rJudging, mTold, mTurn, outbox, nextR, restarts, parent, net>>
Restart ==
  /\ down /\ down' = FALSE /\ restarts' = restarts + 1
  /\ UNCHANGED <<child, rTold, rTurn, rJudging, mTold, mTurn, following, pending, step, outbox, nextR, parent, net>>

Far ==
  \/ Follow \/ JudgeStuck \/ JudgeIdle \/ FirstWrite \/ SecondWrite
  \/ Restart \/ LinkComes
  \/ \E e \in outbox : Take(e) \/ Ack(e)
  \/ ParentIdle

Next ==
  \/ StartCall \/ CallAges \/ EndCall \/ EndTurn
  \/ Far
  \/ LinkDrops \/ Crash

\* Every step but the child's own and the faults is taken when enabled.
Fair ==
  /\ WF_vars(Follow) /\ WF_vars(JudgeStuck) /\ WF_vars(JudgeIdle)
  /\ WF_vars(FirstWrite) /\ WF_vars(SecondWrite) /\ WF_vars(Restart) /\ WF_vars(LinkComes)
  /\ WF_vars(\E e \in outbox : Take(e)) /\ WF_vars(\E e \in outbox : Ack(e))
  /\ WF_vars(ParentIdle)

Spec == Init /\ [][Next]_vars
FairSpec == Spec /\ Fair

\* One call is told stuck once at the parent, across a far restart and a dropped link.
OneStuckPerCall == \A c \in 1..MaxCalls : offered[<<"stuck", c>>] <= 1

\* One turn end yields one idle at the parent, from one source.
OneIdlePerTurn == \A t \in 1..MaxTurns : offered[<<"idle", t>>] <= 1

\* Every turn that ends reaches the parent: the hand-over and a far restart
\* leave no turn that neither side tells. As on one machine, an idle event
\* speaks for the turns that ended before it, so the parent's record reaching
\* the turn, or a later one, is the turn told.
EachTurnTold == \A t \in 1..MaxTurns : (turns >= t) ~> (pTold >= t)

====
