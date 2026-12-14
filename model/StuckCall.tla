---- MODULE StuckCall ----
\* The stuck notice for one tool call (issue #693). The classifier reads a
\* turn's activity from the harness's own record: the pi extension's events,
\* or the transcript. A call that record shows open is stuck once it is older
\* than the stuck threshold, and it is told once, by its id, which the child
\* record keeps. The call's age counts from the call's own start, which comes
\* after its turn's start, so the quiet before the turn is never charged to it
\* (issue #623). A redraw of the screen is not an action here: it changes
\* nothing the classifier reads (issue #584).
\*
\* The daemon keeps the clock in memory, and a crash loses it. A restart
\* rebuilds it from the harness's record, which still shows the call open, and
\* reads the told id back from the child record. This spec sits beside
\* Inactivity.tla rather than inside it: the two share no variable, and their
\* product passes the checker's memory ceiling.
EXTENDS Naturals

\* StuckWriteAfterPublish: the call a stuck event named goes on the record
\* after the event is offered, so a crash between the two tells the call
\* again. IdleGapCounts: the age a stuck event reads keeps the quiet from before
\* the call, as the clock read from the screen did.
CONSTANTS Children, StuckThreshold, MaxCalls, StuckWriteAfterPublish, IdleGapCounts

ASSUME StuckThreshold \in Nat /\ StuckThreshold > 0
ASSUME MaxCalls \in Nat /\ MaxCalls > 0
ASSUME StuckWriteAfterPublish \in BOOLEAN
ASSUME IdleGapCounts \in BOOLEAN

\* call: the id of the call the harness's record shows open, or zero. calls:
\* how many calls the child has made, so each gets a new id. callAge: how long
\* the open call has run. age: the age the classifier reads for it. told: the
\* call id the child record says a stuck event named. toldMem: the same, in the
\* daemon's memory. stuckOut: the stuck events offered for the open call.
\* firedAge: the call's own age when its stuck event was offered. down:
\* whether the daemon stands between a crash and its restart.
VARIABLES call, calls, callAge, age, told, toldMem, stuckOut, firedAge, down

vars == <<call, calls, callAge, age, told, toldMem, stuckOut, firedAge, down>>

\* An age past the stuck threshold reads as the threshold: every rule reads it alike.
Cap(n) == IF n > StuckThreshold THEN StuckThreshold ELSE n

Init ==
  /\ call = [c \in Children |-> 0]
  /\ calls = [c \in Children |-> 0]
  /\ callAge = [c \in Children |-> 0]
  /\ age = [c \in Children |-> 0]
  /\ told = [c \in Children |-> 0]
  /\ toldMem = [c \in Children |-> 0]
  /\ stuckOut = [c \in Children |-> 0]
  /\ firedAge = [c \in Children |-> 0]
  /\ down = FALSE

\* Time passes. An open call gets older, and so does the quiet a clock reads.
Tick ==
  /\ callAge' = [c \in Children |-> IF call[c] # 0 THEN Cap(callAge[c] + 1) ELSE callAge[c]]
  /\ age' = [c \in Children |-> Cap(age[c] + 1)]
  /\ UNCHANGED <<call, calls, told, toldMem, stuckOut, firedAge, down>>

\* A turn starts and makes a call, or a running turn makes its next one: the
\* harness records the call starting. The age the stuck rule reads starts with
\* it, unless IdleGapCounts keeps the quiet from before.
StartCall(c) ==
  /\ call[c] = 0
  /\ calls[c] < MaxCalls
  /\ calls' = [calls EXCEPT ![c] = calls[c] + 1]
  /\ call' = [call EXCEPT ![c] = calls[c] + 1]
  /\ callAge' = [callAge EXCEPT ![c] = 0]
  /\ age' = [age EXCEPT ![c] = IF IdleGapCounts THEN age[c] ELSE 0]
  /\ stuckOut' = [stuckOut EXCEPT ![c] = 0]
  /\ firedAge' = [firedAge EXCEPT ![c] = 0]
  /\ UNCHANGED <<told, toldMem, down>>

\* The call returns: the harness records its result.
EndCall(c) ==
  /\ call[c] # 0
  /\ call' = [call EXCEPT ![c] = 0]
  /\ UNCHANGED <<calls, callAge, age, told, toldMem, stuckOut, firedAge, down>>

\* A pass finds the open call past the stuck threshold and offers one stuck
\* event naming it, unless the call was already told. The call's id goes on
\* the record before the offer, unless StuckWriteAfterPublish puts it after.
Stuck(c) ==
  /\ ~down
  /\ call[c] # 0
  /\ toldMem[c] # call[c]
  /\ age[c] >= StuckThreshold
  /\ toldMem' = [toldMem EXCEPT ![c] = call[c]]
  /\ told' = IF StuckWriteAfterPublish THEN told ELSE [told EXCEPT ![c] = call[c]]
  /\ stuckOut' = [stuckOut EXCEPT ![c] = stuckOut[c] + 1]
  /\ firedAge' = [firedAge EXCEPT ![c] = callAge[c]]
  /\ UNCHANGED <<call, calls, callAge, age, down>>

\* With StuckWriteAfterPublish, the record catches up after the offer.
StuckWritten(c) ==
  /\ StuckWriteAfterPublish
  /\ ~down
  /\ told[c] # toldMem[c]
  /\ told' = [told EXCEPT ![c] = toldMem[c]]
  /\ UNCHANGED <<call, calls, callAge, age, toldMem, stuckOut, firedAge, down>>

\* The daemon stops. Its memory goes; the record and the harness's own record stay.
Crash ==
  /\ ~down
  /\ down' = TRUE
  /\ UNCHANGED <<call, calls, callAge, age, told, toldMem, stuckOut, firedAge>>

\* A new daemon reads the told id from the record.
Restart ==
  /\ down
  /\ down' = FALSE
  /\ toldMem' = told
  /\ UNCHANGED <<call, calls, callAge, age, told, stuckOut, firedAge>>

Next ==
  \/ Tick
  \/ \E c \in Children : StartCall(c)
  \/ \E c \in Children : EndCall(c)
  \/ \E c \in Children : Stuck(c)
  \/ \E c \in Children : StuckWritten(c)
  \/ Crash
  \/ Restart

Spec == Init /\ [][Next]_vars

\* One call is told once, across a daemon that starts again.
OneStuckPerCall ==
  \A c \in Children : stuckOut[c] <= 1

\* A stuck event speaks only for a call older than the threshold.
StuckPastThreshold ==
  \A c \in Children : stuckOut[c] > 0 => firedAge[c] >= StuckThreshold

====
