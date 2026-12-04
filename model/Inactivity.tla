---- MODULE Inactivity ----
\* The inactivity notice: a child that shows no activity for a while reaches its
\* parent, an idle child stays silent, and a spell of quiet sends its notices at
\* doubling gaps rather than on every threshold (issue #636).
\*
\* A notice due after fifteen minutes of quiet does not wake the parent alone.
\* It waits for another event to ride with, or for its own wait to end. This
\* spec models what may leave: each child's unread notice, whether it waits,
\* the record's notice count, and the crash that keeps the disk and loses the
\* memory.
\*
\* Two children are needed. A held notice rides beside another child's fresh
\* event, and it never leaves alone. The drop of an unread notice on activity
\* is not here: the outbox's supersede rule is what does it, and
\* test/unit/inactivity.test.ts covers it.
EXTENDS Naturals, FiniteSets

\* WriteAfterPublish: the record's notice count is written after the offer, so
\* a crash between the two loses a notice the record says went out. HoldNoGuard:
\* a publish that finds every waiting notice held hands one over anyway, so a
\* held notice wakes the parent alone.
CONSTANTS Children, Threshold, BackOffMax, Batch, BatchDelay, Bound,
          WriteAfterPublish, HoldNoGuard

ASSUME Threshold \in Nat /\ Threshold > 0
ASSUME BackOffMax \in Nat /\ BackOffMax >= Threshold
ASSUME Batch \in Nat /\ Batch > 0
ASSUME BatchDelay \in Nat /\ BatchDelay > 0
ASSUME Bound \in Nat /\ Bound > 0
ASSUME WriteAfterPublish \in BOOLEAN
ASSUME HoldNoGuard \in BOOLEAN

\* clock: the time a pass reads. quiet: how long each child has shown nothing.
\* sent: the notices the live daemon offered for the current spell. record: the
\* count each child's record holds, which a crash keeps. unread: the notice the
\* child has waiting, as a receipt, or zero. held: whether that notice waits
\* for another event. deadline: the time its wait ends. open: the newest notice
\* the parent received for the current spell. lastDelivered: the newest notice
\* number handed over in it. due: whether the child's work says anything a
\* parent must act on. down: whether the daemon stands between a crash and its
\* restart.
VARIABLES clock, quiet, sent, record, unread, held, deadline, open, lastDelivered, due, down

vars == <<clock, quiet, sent, record, unread, held, deadline, open, lastDelivered, due, down>>

\* The quiet spell at which notice n comes due (the first is number one): T,
\* 3T, 7T and so on, each gap twice the one before. The cumulative due is
\* clamped to n times the longest gap, so the gap itself stops at BackOffMax.
CumulativeDue(n) ==
  LET raw == Threshold * (2 ^ n - 1)
      bound == n * BackOffMax
  IN IF n = 0 THEN 0 ELSE IF raw < bound THEN raw ELSE bound

\* Whether a notice that came due at this much quiet waits for another event
\* rather than waking the parent alone. Past the batching point, a parent reads
\* a notice beside other news.
IsHeld(was) ==
  was >= Batch

\* A held notice whose wait still runs is not news the parent may read alone.
Blocked(c) ==
  unread[c] > 0 /\ held[c] /\ deadline[c] > clock

Init ==
  /\ clock = 0
  /\ quiet = [c \in Children |-> 0]
  /\ sent = [c \in Children |-> 0]
  /\ record = [c \in Children |-> 0]
  /\ unread = [c \in Children |-> 0]
  /\ held = [c \in Children |-> FALSE]
  /\ deadline = [c \in Children |-> 0]
  /\ open = [c \in Children |-> 0]
  /\ lastDelivered = [c \in Children |-> 0]
  /\ due = [c \in Children |-> TRUE]
  /\ down = FALSE

\* Time passes. A child that shows nothing gets quieter.
Tick ==
  /\ clock' = clock + 1
  /\ clock' <= Bound
  /\ quiet' = [c \in Children |-> quiet[c] + 1]
  /\ UNCHANGED <<sent, record, unread, held, deadline, open, lastDelivered, due, down>>

\* The child moves. Its spell starts over, and any notice waiting about the
\* quiet it left is dropped rather than delivered late.
Work(c) ==
  /\ ~down
  /\ due[c]
  /\ quiet' = [quiet EXCEPT ![c] = 0]
  /\ sent' = [sent EXCEPT ![c] = 0]
  /\ unread' = [unread EXCEPT ![c] = 0]
  /\ held' = [held EXCEPT ![c] = FALSE]
  /\ open' = [open EXCEPT ![c] = 0]
  /\ lastDelivered' = [lastDelivered EXCEPT ![c] = 0]
  \* The record's count belongs to the spell that ended, so the new spell
  \* starts from zero on it, the way a spawn writes the record fresh.
  /\ record' = [record EXCEPT ![c] = 0]
  /\ UNCHANGED <<clock, deadline, lastDelivered, due, down>>

\* The child is idle: it shows no activity, but its parent need not act, so no
\* notice comes however long it stays that way.
Idle(c) ==
  /\ ~down
  /\ due' = [due EXCEPT ![c] = FALSE]
  /\ UNCHANGED <<clock, quiet, sent, record, unread, held, deadline, open, lastDelivered, down>>

\* A pass offers the next notice of the spell when its due time has come, and
\* not while the last one still waits: one child has one notice waiting. A
\* notice the record already counts is never offered again: the record goes on
\* before the offer, so a crash between the two cannot forget it.
Notice(c) ==
  /\ ~down
  /\ due[c]
  /\ unread[c] = 0
  /\ sent[c] < 4
  /\ quiet[c] >= CumulativeDue(sent[c] + 1)
  /\ record[c] <= sent[c]
  /\ LET n == sent[c] + 1
         waits == IsHeld(quiet[c])
     IN
     /\ sent' = [sent EXCEPT ![c] = n]
     /\ unread' = [unread EXCEPT ![c] = n]
     /\ held' = [held EXCEPT ![c] = waits]
     /\ deadline' = [deadline EXCEPT ![c] = IF waits THEN clock + BatchDelay ELSE clock]
     /\ record' = IF WriteAfterPublish THEN record ELSE [record EXCEPT ![c] = n]
  /\ UNCHANGED <<clock, quiet, open, lastDelivered, due, down>>

\* The daemon hands the adapter what is fresh. A held notice goes only beside a
\* fresh notice that does not wait, or once its own wait has ended.
Publish ==
  /\ ~down
  /\ \/ \E c \in Children : unread[c] > 0 /\ (~held[c] \/ deadline[c] <= clock)
     \/ HoldNoGuard /\ \E c \in Children : Blocked(c)
  /\ LET out == {c \in Children : unread[c] > 0 /\ (~held[c] \/ deadline[c] <= clock \/ HoldNoGuard)}
     IN
     \* Publish is the step that takes something out; with nothing to hand over
     \* it does not run, so a waiting notice stays where it is.
     /\ out # {}
     /\ open' = LET next(c) == IF c \in out /\ unread[c] > open[c] THEN unread[c] ELSE open[c]
                IN [c \in Children |-> next(c)]
     /\ unread' = LET next(c) == IF c \in out THEN 0 ELSE unread[c]
                  IN [c \in Children |-> next(c)]
     /\ lastDelivered' = LET next(c) == IF c \in out /\ unread[c] > lastDelivered[c] THEN unread[c] ELSE lastDelivered[c]
                          IN [c \in Children |-> next(c)]
     /\ UNCHANGED <<clock, quiet, sent, record, held, deadline, due, down>>

\* The daemon stops. The memory goes; the record and the outbox stay.
Crash ==
  /\ ~down
  /\ down' = TRUE
  /\ UNCHANGED <<clock, quiet, sent, record, unread, held, deadline, open, lastDelivered, due>>

\* A new daemon starts from the record: its count is the record's, so the spell
\* goes on rather than offering a notice the parent has again.
Restart ==
  /\ down
  /\ down' = FALSE
  /\ sent' = record
  /\ UNCHANGED <<clock, quiet, record, unread, held, deadline, open, lastDelivered, due>>

Next ==
  \/ Tick
  \/ \E c \in Children : Work(c)
  \/ \E c \in Children : Idle(c)
  \/ \E c \in Children : Notice(c)
  \/ Publish
  \/ Crash
  \/ Restart

Spec == Init /\ [][Next]_vars

\* A held notice waits at most one batch delay, and then leaves on its own.
HeldBounded ==
  \A c \in Children :
    Blocked(c) => deadline[c] - clock <= BatchDelay

\* A held notice never wakes the parent alone. A held notice handed over while
\* its wait still runs leaves that mark: nothing waiting, a held spell, and a
\* deadline still ahead.
NoLoneNotice ==
  \A c \in Children : ~(unread[c] = 0 /\ held[c] /\ deadline[c] > clock)

\* A notice the parent was handed is not handed again: an offer is only for a
\* number past the one the parent read. The record goes on before the offer,
\* so the restarted daemon cannot count a notice it never made.
NoLostNotice ==
  \A c \in Children : unread[c] = 0 \/ unread[c] > lastDelivered[c]

====
