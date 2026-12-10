---- MODULE TurnNotice ----
\* The idle notice for the end of a child's turn (issue #481). The watcher
\* learns a child's status from herdr's events and from the snapshot it reads
\* after each subscription, and its classifier tells the parent once per turn
\* that ends. A watcher that starts, or subscribes again, holds no classifier
\* state for the child, and seeds one from the record.
\*
\* For a pane herdr numbers, a turn's number tells the classifier the turn is
\* new. For a pane herdr does not number, only a change from working to idle
\* does, so a state seeded from a record that already reads idle has seen no
\* change. The fix makes one function the record's only status writer: it
\* seeds the state from the record before it writes. The spec checks that each
\* turn end the record learns reaches the parent once, numbered or not.
\*
\* A daemon that stops between writing a status and the pass that tells it is
\* not here yet: Drop waits for that pass. Issue #772 adds that crash, where
\* the watcher offers the idle event before it writes the status.
EXTENDS Naturals, Sequences

\* Numbered: herdr numbers each turn the pane ends. WriteFirst: a writer puts
\* the status on the record before the classifier has a state, as main did.
CONSTANTS Numbered, WriteFirst, MaxTurns

ASSUME Numbered \in BOOLEAN
ASSUME WriteFirst \in BOOLEAN
ASSUME MaxTurns \in Nat /\ MaxTurns > 0

Statuses == {"working", "idle"}
NoState == [held |-> FALSE, status |-> "working", reportedFor |-> 0]

\* pane: herdr's status. turns: the turns the pane ended. subscribed: whether
\* the watcher holds a subscription. queue: what it has yet to read, each a
\* status with the pane's turn number. record: the status, number and the last
\* number told that the registry holds. state: the classifier's memory, lost
\* when the watcher drops. pending: a status written whose pass has not run.
\* told: the idle notices the parent got. owed: the turn ends the record
\* learned, counted where the record changes.
VARIABLES pane, turns, subscribed, queue, record, state, pending, told, owed

vars == <<pane, turns, subscribed, queue, record, state, pending, told, owed>>

SeqOf(n) == IF Numbered THEN n ELSE 0

Seed(r) == [held |-> TRUE, status |-> r.status, reportedFor |-> IF Numbered THEN r.notified ELSE 0]

Init ==
  /\ pane = "working" /\ turns = 0
  /\ subscribed = FALSE /\ queue = <<>>
  /\ record = [status |-> "working", seq |-> 0, notified |-> 0]
  /\ state = NoState /\ pending = FALSE
  /\ told = 0 /\ owed = 0

\* The child's turn ends, and herdr sends the event to a subscribed watcher.
EndTurn ==
  /\ pane = "working" /\ turns < MaxTurns
  /\ pane' = "idle" /\ turns' = turns + 1
  /\ queue' = IF subscribed THEN Append(queue, <<"idle", SeqOf(turns + 1)>>) ELSE queue
  /\ UNCHANGED <<subscribed, record, state, pending, told, owed>>

\* The child starts its next turn.
StartTurn ==
  /\ pane = "idle" /\ turns < MaxTurns
  /\ pane' = "working"
  /\ queue' = IF subscribed THEN Append(queue, <<"working", SeqOf(turns)>>) ELSE queue
  /\ UNCHANGED <<turns, subscribed, record, state, pending, told, owed>>

\* The watcher stops, or its subscription drops, and its memory goes with it.
Drop ==
  /\ subscribed /\ ~pending
  /\ subscribed' = FALSE /\ queue' = <<>> /\ state' = NoState
  /\ UNCHANGED <<pane, turns, record, pending, told, owed>>

\* The watcher subscribes, then reads a snapshot, which it reads after any
\* event already queued.
Subscribe ==
  /\ ~subscribed
  /\ subscribed' = TRUE /\ queue' = << <<pane, SeqOf(turns)>> >>
  /\ UNCHANGED <<pane, turns, record, state, pending, told, owed>>

\* An event or the snapshot reaches the record. With the fix, the classifier
\* state is seeded from the record as it stood before the write.
Observe ==
  /\ queue # <<>> /\ ~pending
  /\ LET obs == Head(queue)
         new == [status |-> obs[1], seq |-> obs[2], notified |-> record.notified]
     IN /\ queue' = Tail(queue)
        /\ state' = IF ~WriteFirst /\ ~state.held THEN Seed(record) ELSE state
        /\ record' = new
        /\ owed' = IF new.status = "idle" /\ (record.status = "working" \/ (Numbered /\ new.seq # record.seq)) THEN owed + 1 ELSE owed
        /\ pending' = TRUE
  /\ UNCHANGED <<pane, turns, subscribed, told>>

\* The classifier pass: seed a state if the watcher holds none, advance it to
\* the record, and tell the parent of a turn that ended.
Evaluate ==
  /\ pending
  /\ LET s == IF state.held THEN state ELSE Seed(record)
         ends == IF Numbered THEN record.status = "idle" /\ record.seq # s.reportedFor
                 ELSE s.status = "working" /\ record.status = "idle"
     IN /\ told' = IF ends THEN told + 1 ELSE told
        /\ state' = [s EXCEPT !.status = record.status, !.reportedFor = IF ends /\ Numbered THEN record.seq ELSE @]
        /\ record' = IF ends /\ Numbered THEN [record EXCEPT !.notified = record.seq] ELSE record
  /\ pending' = FALSE
  /\ UNCHANGED <<pane, turns, subscribed, queue, owed>>

Next == EndTurn \/ StartTurn \/ Drop \/ Subscribe \/ Observe \/ Evaluate

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ pane \in Statuses /\ turns \in 0..MaxTurns
  /\ subscribed \in BOOLEAN /\ pending \in BOOLEAN
  /\ record.status \in Statuses
  /\ told \in Nat /\ owed \in Nat

\* The parent never hears of one turn end twice.
NoDoubleTell == told <= owed

\* Once the watcher has read and judged everything herdr sent, the parent has
\* heard of every turn end the record learned.
Quiescent == subscribed /\ queue = <<>> /\ ~pending
NoLostTurn == Quiescent => told = owed
====
