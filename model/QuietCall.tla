---- MODULE QuietCall ----
\* A quiet stretch with one tool call open, where the stuck notice for the
\* call and the inactivity notice meet (issue #693). StuckCall.tla checks the
\* call's own notice, and Inactivity.tla the notices of a quiet spell; this
\* spec composes the two at small bounds. When the call's stuck event comes due
\* in a pass where an inactivity step is also due, the classifier marks that
\* step as spoken (firedInactiveFor, inactiveNotices, lastInactiveAt and
\* inactiveKind 'call'), so the stuck event stands for the step and no
\* inactive event repeats it. The watcher writes the call's id and then the
\* spell's count on the record, each before the offer, and a daemon can stop
\* between any two of those steps.
\*
\* One child, one call open for the whole stretch, one threshold for both
\* rules, two inactivity steps due at Threshold and 2 * Threshold, and at most
\* one restart. A call that returns is activity, which starts a new spell, so
\* the stretch the spec checks ends there.
EXTENDS Naturals

\* StuckNoMark: the stuck branch leaves the inactivity step as it was.
CONSTANTS Threshold, Steps, MaxRestarts, StuckNoMark

ASSUME Threshold \in Nat /\ Threshold > 0
ASSUME Steps \in Nat /\ Steps > 0
ASSUME MaxRestarts \in Nat
ASSUME StuckNoMark \in BOOLEAN

\* Due(s): how long the stretch has been quiet when step s comes due, doubling.
Due(s) == Threshold * (2 ^ s)
Horizon == Due(Steps - 1)

\* quiet: how long the stretch has been quiet, capped where nothing changes.
\* open: whether the harness's record shows the call open, which it does throughout. The record keeps
\* rTold, whether a stuck event named the call, and rNotices, how many notices
\* the spell sent. mTold and mNotices are the daemon's memory of the same.
\* pending: a stuck or inactive event the pass decided, with the step it stands
\* for, whose record writes are under way: phase counts them. sent[s] counts
\* the notices offered for step s; stuckOut counts the stuck events offered.
VARIABLES quiet, open, rTold, rNotices, mTold, mNotices, pending, phase, sent, stuckOut, down, restarts

vars == <<quiet, open, rTold, rNotices, mTold, mNotices, pending, phase, sent, stuckOut, down, restarts>>

NoStep == Steps
None == [kind |-> "none", step |-> NoStep]

Init ==
  /\ quiet = 0
  /\ open = TRUE
  /\ rTold = FALSE /\ rNotices = 0
  /\ mTold = FALSE /\ mNotices = 0
  /\ pending = None
  /\ phase = 0
  /\ sent = [s \in 0..Steps |-> 0]
  /\ stuckOut = 0
  /\ down = FALSE
  /\ restarts = 0

Tick ==
  /\ quiet < Horizon
  /\ quiet' = quiet + 1
  /\ UNCHANGED <<open, rTold, rNotices, mTold, mNotices, pending, phase, sent, stuckOut, down, restarts>>

\* The step the spell's next notice stands for, and whether it is due.
StepDue == mNotices < Steps /\ quiet >= Due(mNotices)

\* A watcher pass with the call open past the threshold and not yet told: the
\* stuck rule comes first. When an inactivity step is due too, the stuck event
\* stands for it and marks it, unless StuckNoMark.
StuckPass ==
  /\ ~down
  /\ pending.kind = "none"
  /\ open
  /\ ~mTold
  /\ quiet >= Threshold
  /\ mTold' = TRUE
  /\ IF StepDue /\ ~StuckNoMark
       THEN /\ mNotices' = mNotices + 1
            /\ pending' = [kind |-> "stuck", step |-> mNotices]
       ELSE /\ mNotices' = mNotices
            /\ pending' = [kind |-> "stuck", step |-> IF StepDue THEN mNotices ELSE NoStep]
  /\ phase' = 0
  /\ UNCHANGED <<quiet, open, rTold, rNotices, sent, stuckOut, down, restarts>>

\* A pass with no stuck event to raise: the inactivity notice for the due step.
InactivePass ==
  /\ ~down
  /\ pending.kind = "none"
  /\ ~(open /\ ~mTold /\ quiet >= Threshold)
  /\ StepDue
  /\ mNotices' = mNotices + 1
  /\ pending' = [kind |-> "inactive", step |-> mNotices]
  /\ phase' = 1
  /\ UNCHANGED <<quiet, open, rTold, rNotices, mTold, sent, stuckOut, down, restarts>>

\* The record writes before the offer: the call's id, then the spell's count.
WriteTold ==
  /\ ~down
  /\ pending.kind = "stuck"
  /\ phase = 0
  /\ rTold' = mTold
  /\ phase' = 1
  /\ UNCHANGED <<quiet, open, rNotices, mTold, mNotices, pending, sent, stuckOut, down, restarts>>

WriteNotices ==
  /\ ~down
  /\ pending.kind # "none"
  /\ phase = 1
  /\ rNotices' = mNotices
  /\ phase' = 2
  /\ UNCHANGED <<quiet, open, rTold, mTold, mNotices, pending, sent, stuckOut, down, restarts>>

Offer ==
  /\ ~down
  /\ pending.kind # "none"
  /\ phase = 2
  /\ sent' = [sent EXCEPT ![pending.step] = @ + 1]
  /\ stuckOut' = IF pending.kind = "stuck" THEN stuckOut + 1 ELSE stuckOut
  /\ pending' = None
  /\ phase' = 0
  /\ UNCHANGED <<quiet, open, rTold, rNotices, mTold, mNotices, down, restarts>>

\* The daemon stops: its memory and the pass it was in go.
Crash ==
  /\ ~down
  /\ restarts < MaxRestarts
  /\ down' = TRUE
  /\ pending' = None
  /\ phase' = 0
  /\ UNCHANGED <<quiet, open, rTold, rNotices, mTold, mNotices, sent, stuckOut, restarts>>

\* A new daemon seeds its memory from the record.
Restart ==
  /\ down
  /\ down' = FALSE
  /\ restarts' = restarts + 1
  /\ mTold' = rTold
  /\ mNotices' = rNotices
  /\ UNCHANGED <<quiet, open, rTold, rNotices, pending, phase, sent, stuckOut>>

Next == Tick \/ StuckPass \/ InactivePass \/ WriteTold \/ WriteNotices \/ Offer \/ Crash \/ Restart

Spec == Init /\ [][Next]_vars

\* Each inactivity step of the stretch gets one notice at most: a stuck event
\* for the call or an inactive event, never both, and never one twice.
OneNoticePerStep ==
  \A s \in 0..(Steps - 1) : sent[s] <= 1

====
