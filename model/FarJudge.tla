---- MODULE FarJudge ----
\* The far judge (issue #693, its far half). A child on another machine is
\* judged by its own machine's daemon, which reads the child's turn there and
\* relays each verdict through its relay outbox: a stuck event for one call,
\* and the idle event that ends a turn, with the turn's outcome inside. The
\* parent's daemon takes each entry by its receipt and offers the event to the
\* parent. For a child whose far daemon serves verdicts, the parent offers no
\* idle event of its own: one turn end has one source.
\*
\* The far daemon writes what it told on the relay record (the call's id, the
\* turn's number) before it appends the entry, and its memory comes back from
\* that record after a restart. An entry stays on the far disk until the
\* parent's acknowledgement removes it, so a link that drops after the parent
\* took an entry hands it over again, and the parent takes a receipt once.
EXTENDS Naturals, FiniteSets

\* EntryBeforeRecord: the entry is appended before the record says what it
\* told, so a far restart between the two tells it again.
\* ParentIdles: the parent's own watcher also offers the idle event of a
\* turn its far daemon judges.
CONSTANTS MaxCalls, MaxTurns, MaxRestarts, EntryBeforeRecord, ParentIdles

ASSUME MaxCalls \in Nat /\ MaxTurns \in Nat /\ MaxRestarts \in Nat
ASSUME EntryBeforeRecord \in BOOLEAN /\ ParentIdles \in BOOLEAN

Notices == {"stuck"} \X (1..MaxCalls) \cup {"idle"} \X (1..MaxTurns)

\* open: the call the child has open (0 for none) and calls the ones it made.
\* turns: the turns the child ended. stuckDue: whether the open call is past
\* the threshold. rTold/mTold: the call a stuck event named, on the relay
\* record and in the far daemon's memory; rTurn/mTurn: the newest turn told.
\* pending: a notice the far daemon decided and is writing, with step.
\* outbox: the entries on the far disk. taken: the receipts the parent took.
\* offered: how many times each notice reached the parent.
VARIABLES open, calls, turns, stuckDue, rTold, mTold, rTurn, mTurn, pending, step,
          outbox, taken, offered, link, down, restarts

vars == <<open, calls, turns, stuckDue, rTold, mTold, rTurn, mTurn, pending, step,
          outbox, taken, offered, link, down, restarts>>

NoPending == <<"none", 0>>

Init ==
  /\ open = 0 /\ calls = 0 /\ turns = 0 /\ stuckDue = FALSE
  /\ rTold = 0 /\ mTold = 0 /\ rTurn = 0 /\ mTurn = 0
  /\ pending = NoPending /\ step = 0
  /\ outbox = {} /\ taken = {}
  /\ offered = [n \in Notices |-> 0]
  /\ link = TRUE /\ down = FALSE /\ restarts = 0

\* The child's turn: a call starts, outlives the threshold, returns; a turn ends.
StartCall ==
  /\ open = 0 /\ calls < MaxCalls
  /\ calls' = calls + 1 /\ open' = calls + 1 /\ stuckDue' = FALSE
  /\ UNCHANGED <<turns, rTold, mTold, rTurn, mTurn, pending, step, outbox, taken, offered, link, down, restarts>>
CallAges ==
  /\ open # 0 /\ ~stuckDue
  /\ stuckDue' = TRUE
  /\ UNCHANGED <<open, calls, turns, rTold, mTold, rTurn, mTurn, pending, step, outbox, taken, offered, link, down, restarts>>
EndCall ==
  /\ open # 0
  /\ open' = 0 /\ stuckDue' = FALSE
  /\ UNCHANGED <<calls, turns, rTold, mTold, rTurn, mTurn, pending, step, outbox, taken, offered, link, down, restarts>>
EndTurn ==
  /\ open = 0 /\ turns < MaxTurns
  /\ turns' = turns + 1
  /\ UNCHANGED <<open, calls, stuckDue, rTold, mTold, rTurn, mTurn, pending, step, outbox, taken, offered, link, down, restarts>>

\* The far judge decides a notice, then writes the record and appends the
\* entry, in the order the code uses unless EntryBeforeRecord.
JudgeStuck ==
  /\ ~down /\ pending = NoPending
  /\ open # 0 /\ stuckDue /\ mTold # open
  /\ mTold' = open /\ pending' = <<"stuck", open>> /\ step' = 0
  /\ UNCHANGED <<open, calls, turns, stuckDue, rTold, rTurn, mTurn, outbox, taken, offered, link, down, restarts>>
JudgeIdle ==
  /\ ~down /\ pending = NoPending
  /\ turns > mTurn
  /\ mTurn' = mTurn + 1 /\ pending' = <<"idle", mTurn + 1>> /\ step' = 0
  /\ UNCHANGED <<open, calls, turns, stuckDue, rTold, mTold, rTurn, outbox, taken, offered, link, down, restarts>>

WriteRecord ==
  /\ rTold' = IF pending[1] = "stuck" THEN pending[2] ELSE rTold
  /\ rTurn' = IF pending[1] = "idle" THEN pending[2] ELSE rTurn
Append == outbox' = outbox \cup {pending}

FirstWrite ==
  /\ ~down /\ pending # NoPending /\ step = 0
  /\ IF EntryBeforeRecord THEN Append /\ UNCHANGED <<rTold, rTurn>> ELSE WriteRecord /\ UNCHANGED outbox
  /\ step' = 1
  /\ UNCHANGED <<open, calls, turns, stuckDue, mTold, mTurn, pending, taken, offered, link, down, restarts>>
SecondWrite ==
  /\ ~down /\ pending # NoPending /\ step = 1
  /\ IF EntryBeforeRecord THEN WriteRecord /\ UNCHANGED outbox ELSE Append /\ UNCHANGED <<rTold, rTurn>>
  /\ pending' = NoPending /\ step' = 0
  /\ UNCHANGED <<open, calls, turns, stuckDue, mTold, mTurn, taken, offered, link, down, restarts>>

\* The parent's daemon takes an entry over the link, once per receipt, and
\* offers its event. The acknowledgement that removes it is a separate step a
\* dropped link can lose.
Take(e) ==
  /\ link /\ e \in outbox
  /\ taken' = taken \cup {e}
  /\ offered' = IF e \in taken THEN offered ELSE [offered EXCEPT ![e] = @ + 1]
  /\ UNCHANGED <<open, calls, turns, stuckDue, rTold, mTold, rTurn, mTurn, pending, step, outbox, link, down, restarts>>
Ack(e) ==
  /\ link /\ ~down /\ e \in outbox /\ e \in taken
  /\ outbox' = outbox \ {e}
  /\ UNCHANGED <<open, calls, turns, stuckDue, rTold, mTold, rTurn, mTurn, pending, step, taken, offered, link, down, restarts>>

\* With ParentIdles, the parent's own watcher offers a turn's idle too.
ParentIdle(t) ==
  /\ ParentIdles /\ t \in 1..turns
  /\ offered' = [offered EXCEPT ![<<"idle", t>>] = @ + 1]
  /\ UNCHANGED <<open, calls, turns, stuckDue, rTold, mTold, rTurn, mTurn, pending, step, outbox, taken, link, down, restarts>>

LinkDrops == link /\ link' = FALSE /\ UNCHANGED <<open, calls, turns, stuckDue, rTold, mTold, rTurn, mTurn, pending, step, outbox, taken, offered, down, restarts>>
LinkComes == ~link /\ link' = TRUE /\ UNCHANGED <<open, calls, turns, stuckDue, rTold, mTold, rTurn, mTurn, pending, step, outbox, taken, offered, down, restarts>>

\* The far daemon stops: the notice it was writing goes; the disk stays.
Crash ==
  /\ ~down /\ restarts < MaxRestarts
  /\ down' = TRUE /\ pending' = NoPending /\ step' = 0
  /\ UNCHANGED <<open, calls, turns, stuckDue, rTold, mTold, rTurn, mTurn, outbox, taken, offered, link, restarts>>
Restart ==
  /\ down /\ down' = FALSE /\ restarts' = restarts + 1
  /\ mTold' = rTold /\ mTurn' = rTurn
  /\ UNCHANGED <<open, calls, turns, stuckDue, rTold, rTurn, pending, step, outbox, taken, offered, link>>

Next ==
  \/ StartCall \/ CallAges \/ EndCall \/ EndTurn
  \/ JudgeStuck \/ JudgeIdle \/ FirstWrite \/ SecondWrite
  \/ \E e \in outbox : Take(e) \/ Ack(e)
  \/ \E t \in 1..MaxTurns : ParentIdle(t)
  \/ LinkDrops \/ LinkComes \/ Crash \/ Restart

Spec == Init /\ [][Next]_vars

\* One call is told stuck once at the parent, across a far restart and a dropped link.
OneStuckPerCall == \A c \in 1..MaxCalls : offered[<<"stuck", c>>] <= 1

\* One turn end yields one idle at the parent, from one source.
OneIdlePerTurn == \A t \in 1..MaxTurns : offered[<<"idle", t>>] <= 1

====
