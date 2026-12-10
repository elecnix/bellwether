---- MODULE QuietCall ----
\* A quiet stretch with a tool call open, where the stuck notice for the call
\* and the inactivity notice meet (issue #693). StuckCall.tla checks the call's
\* own notice, and Inactivity.tla the notices of a quiet spell; this spec
\* composes the two at small bounds. When the call's stuck event comes due in a
\* pass where an inactivity step is also due, the classifier marks that step as
\* spoken (firedInactiveFor, inactiveNotices, lastInactiveAt and inactiveKind
\* 'call'), so the stuck event stands for the step and no inactive event
\* repeats it. The watcher writes the call's id and then the spell's count on
\* the record, each before the offer, and a daemon can stop between any two of
\* those steps.
\*
\* One child, calls in sequence up to MaxCalls, one threshold for both rules,
\* Steps inactivity steps due at Threshold, 2 * Threshold and so on, and at
\* most MaxRestarts restarts. A call returns only when the next one follows.
\* Its result and the next call's start are activity, which starts a new
\* spell: the clock restarts and the step counter with it. The record keeps
\* the id of the last call a stuck event named, so a second call's stuck event
\* is told once and the first call's mark does not hold it back.
EXTENDS Naturals

\* StuckNoMark: the stuck branch leaves the inactivity step as it was.
\* ToldByChild: the told mark is one per child rather than one per call id.
CONSTANTS Threshold, Steps, MaxCalls, MaxRestarts, StuckNoMark, ToldByChild

ASSUME Threshold \in Nat /\ Threshold > 0
ASSUME Steps \in Nat /\ Steps > 0
ASSUME MaxCalls \in Nat /\ MaxCalls > 0
ASSUME MaxRestarts \in Nat
ASSUME StuckNoMark \in BOOLEAN
ASSUME ToldByChild \in BOOLEAN

\* Due(s): how long the spell has been quiet when step s comes due, doubling.
Due(s) == Threshold * (2 ^ s)
Horizon == Due(Steps - 1)
Spells == 0..(2 * MaxCalls)
Calls == 1..MaxCalls

\* quiet: how long the spell has been quiet, capped where nothing changes; the
\* open call's age is the same, because its start began the spell. open: the
\* id of the call the harness's record shows open. spell: which quiet spell
\* this is. The record keeps rTold, the id of the last call a stuck event
\* named (0 for none), and rNotices with rSpellOf, how many notices the spell
\* rSpellOf sent. The m-variables are the daemon's memory of the same.
\* pending: an event a pass decided, with the spell and step it stands for,
\* whose record writes are under way, which phase counts. sent[k][s] counts
\* the notices offered for step s of spell k, stuckOut[c] the stuck events
\* offered for call c, and named[c] whether the record took c's stuck event.
VARIABLES quiet, open, calls, spell, rTold, rNotices, rSpellOf, mTold, mNotices, mSpellOf,
          pending, phase, sent, stuckOut, named, down, restarts

vars == <<quiet, open, calls, spell, rTold, rNotices, rSpellOf, mTold, mNotices, mSpellOf,
          pending, phase, sent, stuckOut, named, down, restarts>>

NoStep == Steps
None == [kind |-> "none", call |-> 0, spell |-> 0, step |-> NoStep]

Init ==
  /\ quiet = 0
  /\ open = 1
  /\ calls = 1
  /\ spell = 0
  /\ rTold = 0 /\ rNotices = 0 /\ rSpellOf = 0
  /\ mTold = 0 /\ mNotices = 0 /\ mSpellOf = 0
  /\ pending = None
  /\ phase = 0
  /\ sent = [k \in Spells |-> [s \in 0..Steps |-> 0]]
  /\ stuckOut = [c \in Calls |-> 0]
  /\ named = [c \in Calls |-> FALSE]
  /\ down = FALSE
  /\ restarts = 0

Tick ==
  /\ quiet < Horizon
  /\ quiet' = quiet + 1
  /\ UNCHANGED <<open, calls, spell, rTold, rNotices, rSpellOf, mTold, mNotices, mSpellOf, pending, phase, sent, stuckOut, named, down, restarts>>

\* The open call returns and the next one starts. Each is activity, so a new
\* spell begins from a quiet of zero. A pass in flight finishes first.
NextCall ==
  /\ calls < MaxCalls
  /\ pending.kind = "none"
  /\ calls' = calls + 1
  /\ open' = calls + 1
  /\ spell' = spell + 2
  /\ quiet' = 0
  /\ UNCHANGED <<rTold, rNotices, rSpellOf, mTold, mNotices, mSpellOf, pending, phase, sent, stuckOut, named, down, restarts>>

\* How many notices this spell has sent, as the classifier reads it: a count
\* kept for an earlier spell counts as none.
Spoken == IF mSpellOf = spell THEN mNotices ELSE 0
StepDue == Spoken < Steps /\ quiet >= Due(Spoken)

\* Whether the open call is already told: its own id, or any call at all when
\* the mark is one per child.
Told == IF ToldByChild THEN mTold # 0 ELSE mTold = open
StuckDue == ~Told /\ quiet >= Threshold

\* A watcher pass with the call open past the threshold and not yet told: the
\* stuck rule comes first. When an inactivity step is due too, the stuck event
\* stands for it and marks it, unless StuckNoMark.
StuckPass ==
  /\ ~down
  /\ pending.kind = "none"
  /\ StuckDue
  /\ mTold' = open
  /\ IF StepDue /\ ~StuckNoMark
       THEN /\ mNotices' = Spoken + 1
            /\ mSpellOf' = spell
            /\ pending' = [kind |-> "stuck", call |-> open, spell |-> spell, step |-> Spoken]
       ELSE /\ UNCHANGED <<mNotices, mSpellOf>>
            /\ pending' = [kind |-> "stuck", call |-> open, spell |-> spell, step |-> IF StepDue THEN Spoken ELSE NoStep]
  /\ phase' = 0
  /\ UNCHANGED <<quiet, open, calls, spell, rTold, rNotices, rSpellOf, sent, stuckOut, named, down, restarts>>

\* A pass with no stuck event to raise: the inactivity notice for the due step.
InactivePass ==
  /\ ~down
  /\ pending.kind = "none"
  /\ ~StuckDue
  /\ StepDue
  /\ mNotices' = Spoken + 1
  /\ mSpellOf' = spell
  /\ pending' = [kind |-> "inactive", call |-> open, spell |-> spell, step |-> Spoken]
  /\ phase' = 1
  /\ UNCHANGED <<quiet, open, calls, spell, rTold, rNotices, rSpellOf, mTold, sent, stuckOut, named, down, restarts>>

\* The record writes before the offer: the call's id, then the spell's count.
WriteTold ==
  /\ ~down
  /\ pending.kind = "stuck"
  /\ phase = 0
  /\ rTold' = mTold
  /\ named' = [named EXCEPT ![pending.call] = TRUE]
  /\ phase' = 1
  /\ UNCHANGED <<quiet, open, calls, spell, rNotices, rSpellOf, mTold, mNotices, mSpellOf, pending, sent, stuckOut, down, restarts>>

WriteNotices ==
  /\ ~down
  /\ pending.kind # "none"
  /\ phase = 1
  /\ rNotices' = mNotices
  /\ rSpellOf' = mSpellOf
  /\ phase' = 2
  /\ UNCHANGED <<quiet, open, calls, spell, rTold, mTold, mNotices, mSpellOf, pending, sent, stuckOut, named, down, restarts>>

Offer ==
  /\ ~down
  /\ pending.kind # "none"
  /\ phase = 2
  /\ sent' = [sent EXCEPT ![pending.spell][pending.step] = @ + 1]
  /\ stuckOut' = IF pending.kind = "stuck" THEN [stuckOut EXCEPT ![pending.call] = @ + 1] ELSE stuckOut
  /\ pending' = None
  /\ phase' = 0
  /\ UNCHANGED <<quiet, open, calls, spell, rTold, rNotices, rSpellOf, mTold, mNotices, mSpellOf, named, down, restarts>>

\* The daemon stops: its memory and the pass it was in go.
Crash ==
  /\ ~down
  /\ restarts < MaxRestarts
  /\ down' = TRUE
  /\ pending' = None
  /\ phase' = 0
  /\ UNCHANGED <<quiet, open, calls, spell, rTold, rNotices, rSpellOf, mTold, mNotices, mSpellOf, sent, stuckOut, named, restarts>>

\* A new daemon seeds its memory from the record.
Restart ==
  /\ down
  /\ down' = FALSE
  /\ restarts' = restarts + 1
  /\ mTold' = rTold
  /\ mNotices' = rNotices
  /\ mSpellOf' = rSpellOf
  /\ UNCHANGED <<quiet, open, calls, spell, rTold, rNotices, rSpellOf, pending, phase, sent, stuckOut, named>>

Next == Tick \/ NextCall \/ StuckPass \/ InactivePass \/ WriteTold \/ WriteNotices \/ Offer \/ Crash \/ Restart

Spec == Init /\ [][Next]_vars

\* The watcher's passes run, the writes of a pass finish, and a stopped daemon starts again.
Fair == Spec /\ WF_vars(StuckPass) /\ WF_vars(WriteTold) /\ WF_vars(WriteNotices) /\ WF_vars(Offer) /\ WF_vars(Restart)

\* Each inactivity step of a spell gets one notice at most: a stuck event for
\* the call or an inactive event, never both, and never one twice.
OneNoticePerStep ==
  \A k \in Spells : \A s \in 0..(Steps - 1) : sent[k][s] <= 1

\* Each call's stuck event goes out once at most, across a restart.
OneStuckPerCall ==
  \A c \in Calls : stuckOut[c] <= 1

\* A call that stays open past the threshold gets its own stuck event on the
\* record, whatever an earlier call was told.
EachCallTold ==
  \A c \in Calls : (open = c /\ quiet >= Threshold) ~> (named[c] \/ open # c)

====
