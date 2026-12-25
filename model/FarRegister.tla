---- MODULE FarRegister ----
\* A resume finds a child of this parent alive in its own pane on another machine,
\* although the parent's record says it ended, as after a failed restart whose
\* harness came up late (issue #1045). The daemon there prunes the relay record of
\* a child that the parent's list leaves out, and an ended child is on no list. So
\* the record may be gone already, or go at any moment until a list names the child
\* again. Without it, the child's reports, messages and restarts are refused there.
\*
\* The resume clears the end on the parent's record. It sends the list that follows
\* from that, and then asks the machine there to confirm the child. The daemon there
\* writes the record when it has none and nobody else holds the pane, in the same step
\* as it looks. Only its answer lets the resume say that the child is back. The list
\* and the question cross one connection in that order. That machine's daemon handles
\* one request or one prune at a time.
\*
\* The machine may stop answering at any step, and its answer may get lost after it
\* wrote. The resume then says so and puts the end back on the parent's record. A
\* second resume starts over, whatever the first one left. While the record is gone,
\* another session there may adopt the pane.
\*
\* Two things are left out. The watcher or a stop can end the run while the machine is
\* asked, and the resume then leaves that end alone. A parent's daemon that stops while
\* it asks leaves the end cleared, and the next resume asks again.
\*
\* NoRegister: the code before this change, which clears the end and asks nothing.
\* AskFirst: the resume asks, and registers, before it clears the end, so the list
\* there still leaves the child out while it asks.
\* KeepCleared: a resume that nobody answered leaves the end cleared.
\* Blind: the daemon there writes the record without a look at who holds the pane.
\*
\* The parent's watcher asks that machine about its running children too. A question
\* that fails leaves a doubt on the record, and every resume is refused while it stays.
\* The watcher asks no more about a child that ended. It also leaves a doubt when the
\* machine answers that the child's adapter hasn't connected. The model writes the doubt
\* only on a question without an answer.
\*
\* EndedNoDoubt speaks only for the end that a resume clears and puts back. A pane that
\* closes while its child carries a doubt ends the child with the doubt still there, and
\* this model has no step for it.
\* DoubtEnded: the watcher writes the doubt without a look at whether the child ended.
\* KeepDoubt: the resume puts the end back and leaves the doubt.
EXTENDS Naturals

CONSTANTS NoRegister, AskFirst, Blind, KeepCleared, DoubtEnded, KeepDoubt

VARIABLES
  ended,   \* the parent's record says that the child ended
  listed,  \* the newest list the other machine holds names the child
  record,  \* the other machine has its relay record of the child
  taken,   \* another session there adopted the child's pane
  answers, \* the other machine answers
  tries,   \* resumes that may still start
  pc,      \* the resume: "idle", "cleared", "sent", "asked", "back", "unsure", "refused"
  was,     \* whether the record said ended when this resume began
  owed,    \* the parent's record changed and the list that follows has not gone out
  doubt    \* the parent's record says that nobody confirmed the running child

vars == <<ended, listed, record, taken, answers, tries, pc, was, owed, doubt>>

Init ==
  /\ ended = TRUE
  /\ listed = FALSE
  /\ record \in BOOLEAN
  /\ taken = FALSE
  /\ answers = TRUE
  /\ tries = 2
  /\ pc = "idle"
  /\ was = TRUE
  /\ owed = FALSE
  /\ doubt = FALSE

\* The daemon there removes a record whose child the list leaves out.
Prune ==
  /\ record /\ ~listed
  /\ record' = FALSE
  /\ UNCHANGED <<ended, listed, taken, answers, tries, pc, was, owed, doubt>>

\* With no record of the child, nothing there keeps another session off its pane.
Adopt ==
  /\ ~record /\ ~taken
  /\ taken' = TRUE
  /\ UNCHANGED <<ended, listed, record, answers, tries, pc, was, owed, doubt>>

\* The machine stops answering, and answers again.
Outage ==
  /\ answers' = ~answers
  /\ UNCHANGED <<ended, listed, record, taken, tries, pc, was, owed, doubt>>

\* The parent's daemon sends its list outside a resume, as after any other tool call.
SendList ==
  /\ owed /\ answers
  /\ listed' = ~ended
  /\ owed' = FALSE
  /\ UNCHANGED <<ended, record, taken, answers, tries, pc, was, doubt>>

Start ==
  /\ pc \in {"idle", "back", "unsure", "refused"} /\ tries > 0 /\ ~doubt
  /\ tries' = tries - 1
  /\ was' = ended
  /\ IF AskFirst
       THEN /\ pc' = "sent" /\ UNCHANGED <<ended, owed>>
       ELSE /\ pc' = IF NoRegister THEN "back" ELSE "cleared"
            /\ ended' = FALSE
            /\ owed' = (owed \/ ended)
  /\ UNCHANGED <<listed, record, taken, answers, doubt>>

\* A resume without a confirmation puts the end back, and the list follows it later.
PutBack ==
  /\ ended' = IF was /\ ~KeepCleared THEN TRUE ELSE ended
  /\ owed' = (owed \/ ended' # ended)
  /\ doubt' = IF ended' /\ ~KeepDoubt THEN FALSE ELSE doubt

\* The resume sends the list itself, so the machine there has it before the question.
Send ==
  /\ pc = "cleared"
  /\ IF answers
       THEN pc' = "sent" /\ listed' = ~ended /\ owed' = FALSE /\ UNCHANGED <<ended, doubt>>
       ELSE pc' = "unsure" /\ UNCHANGED listed /\ PutBack
  /\ UNCHANGED <<record, taken, answers, tries, was>>

Ask ==
  /\ pc = "sent"
  /\ IF ~answers
       THEN pc' = "unsure" /\ UNCHANGED record
       ELSE IF taken /\ ~Blind
         THEN pc' = "refused" /\ UNCHANGED record
         ELSE pc' \in {"asked", "unsure"} /\ record' = TRUE
  /\ IF pc' = "asked" THEN UNCHANGED <<ended, owed, doubt>> ELSE PutBack
  /\ UNCHANGED <<listed, taken, answers, tries, was>>

Tell ==
  /\ pc = "asked"
  /\ pc' = "back"
  /\ ended' = FALSE
  /\ owed' = (owed \/ ended)
  /\ UNCHANGED <<listed, record, taken, answers, tries, was, doubt>>

\* The watcher's question went out while the child ran, and gets no answer. The child may have ended since.
Doubt ==
  /\ pc # "idle" /\ ~answers /\ (DoubtEnded \/ ~ended)
  /\ doubt' = TRUE
  /\ UNCHANGED <<ended, listed, record, taken, answers, tries, pc, was, owed>>

\* The watcher asks again about a running child, and the machine answers.
Settle ==
  /\ doubt /\ answers /\ ~ended
  /\ doubt' = FALSE
  /\ UNCHANGED <<ended, listed, record, taken, answers, tries, pc, was, owed>>

Next == Doubt \/ Settle \/ Prune \/ Adopt \/ Outage \/ SendList \/ Start \/ Send \/ Ask \/ Tell
Spec == Init /\ [][Next]_vars

\* Once a resume has said that the child is back, its machine has the record.
BackHasRecord == pc = "back" => record

\* An answer that says the record is there stays true: no older list can still remove it.
RecordStays == pc \in {"asked", "back"} => (record /\ listed)

\* A child whose end no machine contradicted still counts as ended.
UnconfirmedEnded == (pc \in {"unsure", "refused"} /\ was) => ended

\* A child that ended carries no doubt, because nobody would settle it, and a resume could never bring it back.
EndedNoDoubt == ended => ~doubt

\* Two parents never hold one pane there.
OneHolder == ~(record /\ taken)

TypeOK ==
  /\ ended \in BOOLEAN /\ listed \in BOOLEAN /\ record \in BOOLEAN
  /\ taken \in BOOLEAN /\ answers \in BOOLEAN /\ owed \in BOOLEAN /\ was \in BOOLEAN /\ doubt \in BOOLEAN /\ tries \in 0..2
  /\ pc \in {"idle", "cleared", "sent", "asked", "back", "unsure", "refused"}
====
