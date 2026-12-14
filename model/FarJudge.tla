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
\*
\* The far judge follows the pane, not the adapter's connection: a hello
\* tells it the pane, and a connection that closes leaves the following as it
\* was. A daemon there that starts again follows each pane its relay record
\* says it judges, and announces it again under the same receipt. When it
\* cannot go on, as when herdr refuses the subscription, it hands judging back
\* with a `released` entry under the epoch it judged in, and the parent judges
\* the child again from its next turn. Every entry carries its epoch, and the
\* parent takes no far verdict from an epoch handed back, so a far daemon
\* that keeps judging after a hand-back it sent is never heard twice.
\* The `judging` announcement goes on the record before the outbox, so a
\* restart between the two announces it again; every other entry goes on the
\* outbox first.
\*
\* The end of the pane (issue #762). When the parent takes ends, the far
\* daemon tells the pane's end as an `exit` entry, and its `judging` entry
\* says it covers the end. A parent that holds a far epoch with that
\* coverage, and has told every turn up to the far daemon's base, holds no
\* subscription on the far herdr, so the far daemon's entry is the only
\* evidence of the end it will ever have. The entry goes on the outbox
\* before the record notes the end, a daemon that starts again follows no
\* pane whose end its record notes, and the parent records the end once.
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
\* SilentStop: the far judge stops following when the adapter's last
\*   connection closes or herdr refuses it, sends nothing, and a daemon there
\*   that starts again waits for a hello. This is the gap as first built.
\* DropEarly: the parent drops its subscription as soon as it takes a
\*   `judging` entry that covers the end, before it has told every turn up to
\*   the base the far daemon counts after.
\* SilentEnd: the far judge drops a pane that ended and tells nothing, as it
\*   did before the end was a verdict.
\* ParentNoEndCheck: the parent offers the end each time it hears of it, and
\*   does not read its record first.
\* StrictEpoch: the parent hears a far verdict only under the epoch it
\*   holds, so a verdict that crosses ahead of its own announcement is lost
\*   while the parent has already stopped telling that turn.
\* Outage: adds the Hang and Resume actions, for the notice a halted far daemon
\*   owes its holder. Every configuration from before this change sets it FALSE.
\* SilentOutage: a far daemon that halts while the link stays open leaves the
\*   holder with no notice, rather than one unobserved event per outage.
CONSTANTS MaxCalls, MaxTurns, MaxRestarts, MaxDrops, MaxRefusals, MaxEnds, Ends,
          RecordBeforeEntry, FreshReceipts, ParentNoCheck, BothOffer, SeedAtFollow, StopAtJudging, SilentStop, StrictEpoch,
          DropEarly, SilentEnd, ParentNoEndCheck, SilentOutage, Outage

ASSUME MaxCalls \in Nat /\ MaxTurns \in Nat /\ MaxRestarts \in Nat /\ MaxDrops \in Nat /\ MaxRefusals \in Nat
ASSUME MaxEnds \in Nat /\ Ends \in BOOLEAN /\ DropEarly \in BOOLEAN /\ SilentEnd \in BOOLEAN /\ ParentNoEndCheck \in BOOLEAN /\ SilentOutage \in BOOLEAN /\ Outage \in BOOLEAN
ASSUME RecordBeforeEntry \in BOOLEAN /\ FreshReceipts \in BOOLEAN /\ ParentNoCheck \in BOOLEAN /\ BothOffer \in BOOLEAN /\ SeedAtFollow \in BOOLEAN /\ StopAtJudging \in BOOLEAN /\ SilentStop \in BOOLEAN /\ StrictEpoch \in BOOLEAN

Notices == {"stuck"} \X (1..MaxCalls) \cup {"idle"} \X (1..MaxTurns) \cup {"exit"} \X {1} \cup {"unreachable", "reachable"} \X (1..MaxRestarts)
Max(a, b) == IF a > b THEN a ELSE b

\* The child: open is its open call (0 for none), calls the calls it made,
\* turns the turns it ended, stuckDue whether the open call is past the
\* threshold.
\* paneUp says whether the child's pane still exists.
\* The far daemon: rEnd is whether its relay record notes the pane's end;
\* rTold, rTurn and rJudging are the relay record's told call,
\* told turn and announced pane; mTold, mTurn and following its memory;
\* pending the entry it is writing, at step; outbox the entries on its disk,
\* each <<kind, number, receipt>>, where the receipt is 0 unless
\* FreshReceipts; nextR the next fresh receipt.
\* rEpoch is the relay record's epoch, which each hand-back raises, and each
\* entry is <<kind, number, epoch, receipt>>. conn says whether an adapter
\* connection of the child is open there, and refusals counts the times herdr
\* refused the far judge.
\* The parent: taken the entries it took, pFar the epoch it holds from a
\* `judging` entry (0 while it judges the child itself), pReleased the highest
\* epoch handed back.
\* offered how many times each notice
\* reached the parent,
\* pBase the turn the far daemon counts after, pTold and pStuck the turn and
\* call its record says it told.
VARIABLES open, calls, turns, stuckDue, conn, paneUp,
          rTold, rTurn, rJudging, rEpoch, rEnd, mTold, mTurn, following, pending, step, outbox, nextR, down, restarts, refusals, halted, hangs,
          taken, offered, pFar, pReleased, pBase, pTold, pStuck, outageTold, needsReach,
          link, drops

child == <<open, calls, turns, stuckDue, conn>>
far == <<rTold, rTurn, rJudging, rEpoch, rEnd, mTold, mTurn, following, pending, step, outbox, nextR, down, restarts, refusals, halted, hangs>>
parent == <<taken, offered, pFar, pReleased, pBase, pTold, pStuck, outageTold, needsReach>>
net == <<link, drops, paneUp>>
vars == <<child, far, parent, net>>

NoPending == <<"none", 0>>

Init ==
  /\ open = 0 /\ calls = 0 /\ turns = 0 /\ stuckDue = FALSE /\ conn = TRUE
  /\ rTold = 0 /\ rTurn = 0 /\ rJudging = FALSE /\ rEpoch = 1 /\ rEnd = FALSE
  /\ mTold = 0 /\ mTurn = 0 /\ following = FALSE
  /\ pending = NoPending /\ step = 0 /\ outbox = {} /\ nextR = 1
  /\ down = FALSE /\ restarts = 0 /\ refusals = 0 /\ halted = FALSE /\ hangs = 0
  /\ taken = {} /\ offered = [n \in Notices |-> 0] /\ pFar = 0 /\ pReleased = 0 /\ pBase = 0 /\ pTold = 0 /\ pStuck = 0
  /\ outageTold = FALSE /\ needsReach = FALSE
  /\ link = TRUE /\ drops = 0 /\ paneUp = TRUE

\* The child's turn: a call starts, outlives the threshold, returns; a turn ends.
StartCall ==
  /\ paneUp /\ open = 0 /\ calls < MaxCalls
  /\ calls' = calls + 1 /\ open' = calls + 1 /\ stuckDue' = FALSE
  /\ UNCHANGED <<turns, conn, far, parent, net>>
CallAges ==
  /\ open # 0 /\ ~stuckDue
  /\ stuckDue' = TRUE
  /\ UNCHANGED <<open, calls, turns, conn, far, parent, net>>
EndCall ==
  /\ open # 0
  /\ open' = 0 /\ stuckDue' = FALSE
  /\ UNCHANGED <<calls, turns, conn, far, parent, net>>
EndTurn ==
  /\ paneUp /\ open = 0 /\ turns < MaxTurns
  /\ turns' = turns + 1
  /\ UNCHANGED <<open, calls, stuckDue, conn, far, parent, net>>

\* The far daemon starts to follow the child's pane. A pane it announced
\* before comes back from the record and is announced again under the same
\* receipt; a new one is announced, counting after the turns herdr numbered
\* so far, which the parent judged itself.
StartFollowing ==
  /\ following' = TRUE /\ mTold' = rTold
  /\ IF rJudging
       THEN /\ mTurn' = IF SeedAtFollow THEN turns ELSE rTurn
            /\ pending' = IF SilentStop THEN NoPending ELSE <<"judging", rTurn>>
       ELSE /\ mTurn' = turns /\ pending' = <<"judging", turns>>
  /\ step' = 0

\* The child's adapter says hello.
Follow ==
  /\ ~down /\ conn /\ ~following /\ pending = NoPending
  /\ StartFollowing
  /\ UNCHANGED <<child, rTold, rTurn, rJudging, rEpoch, rEnd, outbox, nextR, down, restarts, refusals, halted, hangs, parent, net>>

\* The adapter's connection opens or closes. Closing leaves the following as
\* it was, unless SilentStop.
AdapterUp ==
  /\ ~conn /\ conn' = TRUE
  /\ UNCHANGED <<open, calls, turns, stuckDue, far, parent, net>>
AdapterDown ==
  /\ conn /\ conn' = FALSE
  /\ IF SilentStop /\ pending = NoPending THEN following' = FALSE ELSE UNCHANGED following
  /\ UNCHANGED <<open, calls, turns, stuckDue, rTold, rTurn, rJudging, rEpoch, rEnd, mTold, mTurn, pending, step, outbox, nextR, down, restarts, refusals, halted, hangs, parent, net>>

\* herdr refuses the far judge for the pane. It hands judging back, or with
\* SilentStop it stops and sends nothing.
Refuse ==
  /\ ~down /\ following /\ pending = NoPending /\ refusals < MaxRefusals
  /\ refusals' = refusals + 1 /\ following' = FALSE
  /\ pending' = (IF SilentStop THEN NoPending ELSE <<"released", 0>>) /\ step' = 0
  /\ UNCHANGED <<child, rTold, rTurn, rJudging, rEpoch, rEnd, mTold, mTurn, outbox, nextR, down, restarts, halted, hangs, parent, net>>

\* The far judge decides a notice, then writes the record and appends the
\* entry, in the order the code uses unless RecordBeforeEntry.
JudgeStuck ==
  /\ ~down /\ following /\ pending = NoPending
  /\ open # 0 /\ stuckDue /\ mTold # open
  /\ mTold' = open /\ pending' = <<"stuck", open>> /\ step' = 0
  /\ UNCHANGED <<child, rTold, rTurn, rJudging, rEpoch, rEnd, mTurn, following, outbox, nextR, down, restarts, refusals, halted, hangs, parent, net>>
JudgeIdle ==
  /\ ~down /\ following /\ pending = NoPending
  /\ turns > mTurn
  /\ mTurn' = mTurn + 1 /\ pending' = <<"idle", mTurn + 1>> /\ step' = 0
  /\ UNCHANGED <<child, rTold, rTurn, rJudging, rEpoch, rEnd, mTold, following, outbox, nextR, down, restarts, refusals, halted, hangs, parent, net>>

WriteRecord ==
  /\ rTold' = IF pending[1] = "stuck" THEN pending[2] ELSE rTold
  /\ rTurn' = IF pending[1] \in {"idle", "judging"} THEN pending[2] ELSE rTurn
  /\ rJudging' = IF pending[1] = "released" THEN FALSE ELSE (rJudging \/ pending[1] = "judging")
  /\ rEpoch' = IF pending[1] = "released" THEN rEpoch + 1 ELSE rEpoch
  /\ rEnd' = (rEnd \/ pending[1] = "exit")
Append ==
  /\ outbox' = outbox \cup {<<pending[1], pending[2], rEpoch, IF FreshReceipts THEN nextR ELSE 0>>}
  /\ nextR' = IF FreshReceipts THEN nextR + 1 ELSE nextR

\* The announcement goes on the record first; every other entry goes on the
\* outbox first, unless RecordBeforeEntry.
RecordFirst == RecordBeforeEntry \/ pending[1] = "judging"

FirstWrite ==
  /\ ~down /\ pending # NoPending /\ step = 0
  /\ IF RecordFirst
       THEN WriteRecord /\ UNCHANGED <<outbox, nextR>>
       ELSE Append /\ UNCHANGED <<rTold, rTurn, rJudging, rEpoch, rEnd>>
  /\ step' = 1
  /\ UNCHANGED <<child, mTold, mTurn, following, pending, down, restarts, refusals, halted, hangs, parent, net>>
SecondWrite ==
  /\ ~down /\ pending # NoPending /\ step = 1
  /\ IF RecordFirst
       THEN Append /\ UNCHANGED <<rTold, rTurn, rJudging, rEpoch, rEnd>>
       ELSE WriteRecord /\ UNCHANGED <<outbox, nextR>>
  /\ pending' = NoPending /\ step' = 0
  /\ UNCHANGED <<child, mTold, mTurn, following, down, restarts, refusals, halted, hangs, parent, net>>

\* The parent's daemon takes an entry over the link, once per receipt. The
\* acknowledgement that removes it is a separate step a dropped link can lose.
Offer(n) == offered' = [offered EXCEPT ![n] = @ + 1]

\* Whether the parent judges the child itself: it holds no far epoch, or it
\* keeps judging anyway under BothOffer.
ParentJudges == pFar = 0 \/ BothOffer

\* A far verdict is not heard from an epoch handed back, or from one older
\* than the epoch the parent holds. One that crosses ahead of its own
\* announcement is heard: the parent still judges the child then, and its
\* own turn check keeps the two from doubling.
Heard(e) ==
  \/ BothOffer
  \/ IF StrictEpoch THEN pFar # 0 /\ e[3] = pFar ELSE e[3] > pReleased /\ e[3] >= pFar

Take(e) ==
  /\ link /\ e \in outbox /\ e \notin taken
  /\ taken' = taken \cup {e}
  /\ CASE e[1] = "judging" ->
            /\ IF e[3] > pReleased /\ e[3] >= pFar
                 THEN pFar' = e[3] /\ pBase' = Max(pBase, e[2])
                 ELSE UNCHANGED <<pFar, pBase, outageTold, needsReach>>
            /\ UNCHANGED <<offered, pReleased, pTold, pStuck, outageTold, needsReach>>
       [] e[1] = "released" ->
            /\ pReleased' = Max(pReleased, e[3])
            /\ pFar' = IF pFar # 0 /\ pFar <= e[3] THEN 0 ELSE pFar
            /\ UNCHANGED <<offered, pBase, pTold, pStuck, outageTold, needsReach>>
       [] e[1] = "stuck" ->
            /\ IF ~Heard(e) \/ (~ParentNoCheck /\ pStuck = e[2])
                 THEN UNCHANGED <<offered, pStuck, outageTold, needsReach>>
                 ELSE Offer(<<"stuck", e[2]>>) /\ pStuck' = e[2]
            /\ UNCHANGED <<pFar, pReleased, pBase, pTold, outageTold, needsReach>>
       [] e[1] = "exit" ->
            /\ IF ~Heard(e) \/ (~ParentNoEndCheck /\ offered[<<"exit", 1>>] > 0)
                 THEN UNCHANGED offered
                 ELSE Offer(<<"exit", 1>>)
            /\ UNCHANGED <<pFar, pReleased, pBase, pTold, pStuck, outageTold, needsReach>>
       [] e[1] = "idle" ->
            /\ IF ~Heard(e) \/ (~BothOffer /\ e[2] <= pTold)
                 THEN UNCHANGED <<offered, pTold, outageTold, needsReach>>
                 ELSE Offer(<<"idle", e[2]>>) /\ pTold' = Max(pTold, e[2])
            /\ UNCHANGED <<pFar, pReleased, pBase, pStuck, outageTold, needsReach>>
  /\ UNCHANGED <<child, far, net>>
Ack(e) ==
  /\ link /\ ~down /\ e \in outbox /\ e \in taken
  /\ outbox' = outbox \ {e}
  /\ UNCHANGED <<child, rTold, rTurn, rJudging, rEpoch, rEnd, mTold, mTurn, following, pending, step, nextR, down, restarts, refusals, halted, hangs, parent, net>>

\* The parent's own watcher, while it judges the child, and after that for a
\* turn up to the one the far daemon counts after: it writes the turn it
\* tells on the record before it offers the idle event.
ParentIdle ==
  /\ pTold < turns /\ ParentSubscribed
  /\ ParentJudges \/ (~StopAtJudging /\ pTold < pBase)
  /\ pTold' = pTold + 1 /\ Offer(<<"idle", pTold + 1>>)
  /\ UNCHANGED <<child, far, taken, pFar, pReleased, pBase, pStuck, outageTold, needsReach, net>>

\* The child's pane ends, once, in a configuration that allows it. The
\* configurations before the end was a verdict set MaxEnds to 0 and Ends to
\* FALSE, which leaves the pane up and the parent's subscription as it was.
PaneEnds ==
  /\ MaxEnds > 0 /\ paneUp /\ paneUp' = FALSE
  /\ UNCHANGED <<child, far, parent, link, drops>>

\* Whether the parent holds a subscription on the far herdr. It drops it once
\* it holds a far epoch whose `judging` entry covers the end, and has told
\* every turn up to the base the far daemon counts after.
ParentSubscribed == ~(Ends /\ pFar # 0 /\ (DropEarly \/ pTold >= pBase))

\* The parent's own subscription tells it the pane ended, and it records the
\* end once.
ParentSeesEnd ==
  /\ ~paneUp /\ ParentSubscribed
  /\ (ParentNoEndCheck \/ offered[<<"exit", 1>>] = 0)
  /\ Offer(<<"exit", 1>>)
  /\ UNCHANGED <<child, far, taken, pFar, pReleased, pBase, pTold, pStuck, outageTold, needsReach, net>>

\* The far judge tells the end of a pane it announced, to a parent that takes
\* ends, then follows no more.
JudgeEnd ==
  /\ ~down /\ following /\ pending = NoPending /\ ~paneUp /\ rJudging /\ ~rEnd /\ Ends
  /\ following' = FALSE
  /\ pending' = (IF SilentEnd THEN NoPending ELSE <<"exit", 1>>) /\ step' = 0
  /\ UNCHANGED <<child, rTold, rTurn, rJudging, rEpoch, rEnd, mTold, mTurn, outbox, nextR, down, restarts, refusals, halted, hangs, parent, net>>

\* The far daemon halts without closing its socket or ssh: it stops answering,
\* and the parent's connection still reads as open. It wakes again with Resume.
Hang ==
  /\ Outage /\ Ends /\ ~down /\ ~halted /\ link /\ hangs < MaxRestarts
  /\ halted' = TRUE /\ hangs' = hangs + 1 /\ outageTold' = FALSE /\ needsReach' = FALSE
  /\ UNCHANGED <<child, rTold, rTurn, rJudging, rEpoch, rEnd, mTold, mTurn, following, pending, step, outbox, nextR, down, restarts, refusals, taken, offered, pFar, pReleased, pBase, pTold, pStuck, net>>
Resume ==
  /\ halted
  \* A live far child whose holder dropped its subscription keeps its place until the holder speaks: the notice is what the outage owes it, and a wake before the watcher's next look would leave it unsaid.
  /\ (outageTold \/ ~paneUp \/ ~Ends \/ pFar = 0 \/ ParentSubscribed)
  /\ halted' = FALSE /\ needsReach' = outageTold /\ outageTold' = FALSE
  /\ UNCHANGED <<child, rTold, rTurn, rJudging, rEpoch, rEnd, mTold, mTurn, following, pending, step, outbox, nextR, down, restarts, refusals, hangs, taken, offered, pFar, pReleased, pBase, pTold, pStuck, net>>

\* The holder of live far children says once that the machine is unobserved,
\* and once when it answers again. A timeout never brings the parent's own
\* judging back: the far daemon's next verdict, or a new hello, is what does.
ParentSeesOutage ==
  /\ ~SilentOutage /\ halted /\ ~outageTold /\ paneUp /\ Ends /\ pFar # 0 /\ ~ParentSubscribed
  /\ outageTold' = TRUE /\ Offer(<<"unreachable", hangs>>)
  /\ UNCHANGED <<child, rTold, rTurn, rJudging, rEpoch, rEnd, mTold, mTurn, following, pending, step, outbox, nextR, down, restarts, refusals, halted, hangs, taken, pFar, pReleased, pBase, pTold, pStuck, needsReach, net>>
ParentSeesReachable ==
  /\ ~halted /\ needsReach
  /\ needsReach' = FALSE /\ Offer(<<"reachable", hangs>>)
  /\ UNCHANGED <<child, rTold, rTurn, rJudging, rEpoch, rEnd, mTold, mTurn, following, pending, step, outbox, nextR, down, restarts, refusals, halted, hangs, taken, pFar, pReleased, pBase, pTold, pStuck, outageTold, net>>

LinkDrops ==
  /\ link /\ drops < MaxDrops
  /\ link' = FALSE /\ drops' = drops + 1
  /\ UNCHANGED <<child, far, parent, paneUp>>
LinkComes ==
  /\ ~link /\ link' = TRUE
  /\ UNCHANGED <<child, far, parent, drops, paneUp>>

\* The far daemon stops: what it held in memory goes; its disk stays.
Crash ==
  /\ ~down /\ restarts < MaxRestarts
  /\ down' = TRUE /\ following' = FALSE /\ pending' = NoPending /\ step' = 0
  /\ UNCHANGED <<child, rTold, rTurn, rJudging, rEpoch, rEnd, mTold, mTurn, outbox, nextR, restarts, refusals, halted, hangs, parent, net>>
\* A daemon that starts again follows the pane its record says it judges,
\* with no hello, unless SilentStop.
Restart ==
  /\ down /\ down' = FALSE /\ restarts' = restarts + 1
  /\ IF rJudging /\ ~rEnd /\ ~SilentStop
       THEN StartFollowing
       ELSE UNCHANGED <<mTold, mTurn, following, pending, step>>
  /\ UNCHANGED <<child, rTold, rTurn, rJudging, rEpoch, rEnd, outbox, nextR, refusals, halted, hangs, parent, net>>

Far ==
  \/ Follow \/ JudgeStuck \/ JudgeIdle \/ FirstWrite \/ SecondWrite
  \/ Restart \/ LinkComes
  \/ \E e \in outbox : Take(e) \/ Ack(e)
  \/ ParentIdle \/ JudgeEnd \/ ParentSeesEnd \/ ParentSeesOutage \/ ParentSeesReachable

Next ==
  \/ StartCall \/ CallAges \/ EndCall \/ EndTurn \/ AdapterUp \/ AdapterDown
  \/ Far
  \/ LinkDrops \/ Crash \/ Refuse \/ PaneEnds \/ Hang \/ Resume

\* Every step but the child's own and the faults is taken when enabled.
Fair ==
  /\ WF_vars(Follow) /\ WF_vars(JudgeStuck) /\ WF_vars(JudgeIdle)
  /\ WF_vars(FirstWrite) /\ WF_vars(SecondWrite) /\ WF_vars(Restart) /\ WF_vars(LinkComes)
  /\ WF_vars(\E e \in outbox : Take(e)) /\ WF_vars(\E e \in outbox : Ack(e))
  /\ WF_vars(ParentIdle) /\ WF_vars(JudgeEnd) /\ WF_vars(ParentSeesEnd)
  /\ WF_vars(ParentSeesOutage) /\ WF_vars(ParentSeesReachable) /\ WF_vars(Resume)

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
\* A pane that ends before the settle time of its last turn passes owes that
\* turn no idle, as on one machine: the end is what the parent hears, and it
\* speaks for the turns before it.
EachTurnTold == \A t \in 1..MaxTurns : (turns >= t) ~> (pTold >= t \/ offered[<<"exit", 1>>] >= 1)

\* A live far child has a judge, or a hand-back in flight: the parent judges
\* it itself, or the far daemon judges it under the epoch the parent holds,
\* following it or down with a record that brings the following back, or a
\* `released` entry for that epoch is on its way. OneIdlePerTurn and
\* OneStuckPerCall show that the overlap at a hand-over never doubles an event.
HandBackInFlight ==
  \/ pending[1] = "released"
  \/ \E e \in outbox : e[1] = "released" /\ e[3] = pFar
FarJudges == pFar # 0 /\ rEpoch = pFar /\ rJudging /\ (following \/ down)
OneJudge == ParentJudges \/ FarJudges \/ HandBackInFlight \/ ~paneUp

\* The pane's end reaches the parent once, whichever side tells it, across a
\* far restart and a dropped link.
OneEndPerPane == offered[<<"exit", 1>>] <= 1

\* A pane that ends is recorded at the parent: its own subscription, or the
\* far daemon's entry, which a restart there and a lost link do not lose.
EndTold == ~paneUp ~> offered[<<"exit", 1>>] >= 1

\* A halted far daemon is not mistaken for a quiet child: the holder of live
\* far children hears one unobserved event per outage, and one answers-again
\* event when the daemon wakes, however many ticks pass in between.
OneOutageNotice == \A h \in 1..MaxRestarts : offered[<<"unreachable", h>>] <= 1
NoNoticeWhileConnected == outageTold => halted
OutageTold == \A h \in 1..MaxRestarts : ((hangs >= h) /\ halted /\ paneUp /\ Ends /\ pFar # 0 /\ ~ParentSubscribed) ~> (offered[<<"unreachable", h>>] >= 1 \/ ~paneUp)
ReachableTold == \A h \in 1..MaxRestarts : (offered[<<"unreachable", h>>] >= 1) ~> (offered[<<"reachable", h>>] >= 1 \/ ~paneUp)

====
