---- MODULE TurnNotice ----
\* The idle notice for the end of a child's turn (issues #481 and #772). The
\* watcher learns a child's status from herdr's events and from the snapshot
\* it reads after each subscription, and its classifier tells the parent of
\* each turn that ends. A watcher that starts, subscribes again or follows a
\* daemon that stopped holds no classifier state for the child, and seeds one
\* from the record.
\*
\* For a pane herdr numbers, the turn's number says the turn is new. For a pane
\* herdr does not number, only a change from working to idle does, and the
\* classifier counts the turns itself from the record's turnNotified. A status
\* the watcher learns waits in its memory: the pass offers the idle event,
\* named by its turn, and only then writes the status and the count to the
\* record. A daemon that stops between the two leaves the record as it was, so
\* the next one sees the change again and offers the same turn, which the
\* outbox takes once. A start the watcher reads is a new turn's, so there the
\* count rises to at least the last turn the outbox took for the pane: a
\* daemon that stopped after the offer and before the write left the record a
\* turn behind the outbox. The seed spares the classifier that re-offer only when
\* the write landed; the outbox's refusal is what tells a turn once.
\*
\* The limit (issue #772): for a pane herdr does not number, a turn that starts
\* and ends entirely while the daemon is down is not told apart from the turn
\* before it, so its end is not told. The parent has the earlier idle and the
\* child shows idle, so it is never believed busy. NoLostTurn is stated over
\* the turns the live watcher observed: one whose start it read, or one that
\* comes right after the turn the record was last written for, while the
\* record still shows the child working.
EXTENDS Naturals, Sequences, FiniteSets

\* Numbered: herdr numbers each turn the pane ends. WriteFirst: the status
\* reaches the record when the watcher learns it, before any offer, as #766
\* did. NoDedupe: the outbox takes a turn it already took. NoCatchUp: a start
\* the watcher reads leaves the count where the record put it.
CONSTANTS Numbered, WriteFirst, NoDedupe, NoCatchUp, MaxTurns

ASSUME Numbered \in BOOLEAN
ASSUME WriteFirst \in BOOLEAN
ASSUME NoDedupe \in BOOLEAN
ASSUME NoCatchUp \in BOOLEAN
ASSUME MaxTurns \in Nat /\ MaxTurns > 0

Statuses == {"working", "idle"}
NoState == [held |-> FALSE, status |-> "working", told |-> 0]
NoSeen == [status |-> "none", seq |-> 0, turn |-> 0]

\* pane and turns: herdr's status and the turns the pane ended. subscribed and
\* queue: the watcher's subscription and what it has yet to read, each a
\* status, the number herdr shows (0 for a pane it does not number) and the
\* turn it really is. record: the status, number and the last turn told that
\* the registry keeps. state: the classifier's memory; told is the turn it last
\* told. seen: the status learned and not yet written. phase: where the pass
\* stands. outbox: the turns the outbox took. toldTurns: the real turns the
\* parent heard of, and told how many idle events it got. learned: the real
\* turn ends the live watcher observed and has not lost to a crash. started:
\* the live watcher read a working status since the last idle it read.
\* recordTurn: the real turn the record was last written for, which the
\* checker reads and the code cannot.
VARIABLES pane, turns, subscribed, queue, record, state, seen, phase, outbox, told, toldTurns, learned, started, recordTurn

vars == <<pane, turns, subscribed, queue, record, state, seen, phase, outbox, told, toldTurns, learned, started, recordTurn>>

SeqOf(n) == IF Numbered THEN n ELSE 0

Seed(r) == [held |-> TRUE, status |-> r.status, told |-> r.notified]

Init ==
  /\ pane = "working" /\ turns = 0
  /\ subscribed = FALSE /\ queue = <<>>
  /\ record = [status |-> "working", seq |-> 0, notified |-> 0]
  /\ state = NoState /\ seen = NoSeen /\ phase = "none"
  /\ outbox = {} /\ told = 0 /\ toldTurns = {} /\ learned = {} /\ started = FALSE /\ recordTurn = 0

\* The child's turn ends, and herdr sends the event to a subscribed watcher.
EndTurn ==
  /\ pane = "working" /\ turns < MaxTurns
  /\ pane' = "idle" /\ turns' = turns + 1
  /\ queue' = IF subscribed THEN Append(queue, <<"idle", SeqOf(turns + 1), turns + 1>>) ELSE queue
  /\ UNCHANGED <<subscribed, record, state, seen, phase, outbox, told, toldTurns, learned, started, recordTurn>>

\* The child starts its next turn.
StartTurn ==
  /\ pane = "idle" /\ turns < MaxTurns
  /\ pane' = "working"
  /\ queue' = IF subscribed THEN Append(queue, <<"working", SeqOf(turns), turns>>) ELSE queue
  /\ UNCHANGED <<turns, subscribed, record, state, seen, phase, outbox, told, toldTurns, learned, started, recordTurn>>

\* The daemon stops at any step. The record and the outbox are on disk; the
\* watcher's memory, its queue and a status it had not written are not.
DaemonCrash ==
  /\ subscribed' = FALSE /\ queue' = <<>> /\ state' = NoState /\ seen' = NoSeen /\ phase' = "none"
  /\ learned' = toldTurns /\ started' = FALSE
  /\ UNCHANGED <<pane, turns, record, outbox, told, toldTurns, recordTurn>>

\* The watcher subscribes, then reads a snapshot after any event it queued.
Subscribe ==
  /\ ~subscribed
  /\ subscribed' = TRUE /\ queue' = << <<pane, SeqOf(turns), turns>> >>
  /\ UNCHANGED <<pane, turns, record, state, seen, phase, outbox, told, toldTurns, learned, started, recordTurn>>

\* observeStatus: an event or the snapshot reaches the watcher. It seeds the
\* state from the record if it holds none, and keeps the status in memory.
\* With WriteFirst the status goes to the record here, and the state is seeded
\* later, from that record.
Observe ==
  /\ queue # <<>> /\ phase = "none"
  /\ LET obs == Head(queue)
     IN /\ queue' = Tail(queue)
        /\ seen' = [status |-> obs[1], seq |-> obs[2], turn |-> obs[3]]
        /\ state' = IF ~WriteFirst /\ ~state.held THEN Seed(record) ELSE state
        /\ record' = IF WriteFirst THEN [record EXCEPT !.status = obs[1], !.seq = obs[2]] ELSE record
        /\ recordTurn' = IF WriteFirst THEN obs[3] ELSE recordTurn
        \* A turn end the watcher can tell apart: herdr numbers it, the watcher
        \* read its start, or the record shows the child working on the turn
        \* right after the one it was last written for.
        /\ learned' = IF obs[1] = "idle" /\ obs[3] > 0 /\ (Numbered \/ started \/ (record.status = "working" /\ obs[3] = recordTurn + 1))
                      THEN learned \cup {obs[3]} ELSE learned
        /\ started' = (obs[1] = "working")
        /\ phase' = "seen"
  /\ UNCHANGED <<pane, turns, subscribed, outbox, told, toldTurns>>

\* The classifier pass offers the idle event for a turn that ended, named by
\* its turn: herdr's number, or the count that follows the last turn told.
Offer ==
  /\ phase = "seen"
  /\ LET s == IF state.held THEN state ELSE Seed(record)
         ends == IF Numbered THEN seen.status = "idle" /\ seen.seq # s.told
                 ELSE s.status = "working" /\ seen.status = "idle"
         id == IF Numbered THEN seen.seq ELSE s.told + 1
         takes == ends /\ (NoDedupe \/ id \notin outbox)
         last == IF outbox = {} THEN 0 ELSE CHOOSE n \in outbox : \A m \in outbox : m <= n
         base == IF ~Numbered /\ seen.status = "working" /\ ~NoCatchUp /\ last > s.told THEN last ELSE s.told
     IN /\ outbox' = IF takes THEN outbox \cup {id} ELSE outbox
        /\ told' = IF takes THEN told + 1 ELSE told
        /\ toldTurns' = IF takes THEN toldTurns \cup {seen.turn} ELSE toldTurns
        /\ state' = [s EXCEPT !.status = seen.status, !.told = IF ends THEN id ELSE base]
  /\ phase' = "offered"
  /\ UNCHANGED <<pane, turns, subscribed, queue, record, seen, learned, started, recordTurn>>

\* settleRecord: one write of the status and the turn told, after the offer.
Write ==
  /\ phase = "offered"
  /\ record' = [status |-> seen.status, seq |-> seen.seq, notified |-> state.told]
  /\ recordTurn' = seen.turn
  /\ seen' = NoSeen /\ phase' = "none"
  /\ UNCHANGED <<pane, turns, subscribed, queue, state, outbox, told, toldTurns, learned, started>>

Next == EndTurn \/ StartTurn \/ DaemonCrash \/ Subscribe \/ Observe \/ Offer \/ Write

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ pane \in Statuses /\ turns \in 0..MaxTurns
  /\ subscribed \in BOOLEAN /\ phase \in {"none", "seen", "offered"}
  /\ record.status \in Statuses
  /\ told \in Nat /\ toldTurns \subseteq 1..MaxTurns /\ learned \subseteq 1..MaxTurns /\ started \in BOOLEAN

\* The parent never hears of one turn's end twice.
NoDoubleTell == told = Cardinality(toldTurns)

\* Once the live watcher has read and judged everything herdr sent, the parent
\* has heard of every turn end that watcher observed.
Quiescent == subscribed /\ queue = <<>> /\ phase = "none"
NoLostTurn == Quiescent => learned \subseteq toldTurns
====
