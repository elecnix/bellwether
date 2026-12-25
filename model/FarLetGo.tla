---- MODULE FarLetGo ----
\* Who judges a far child after a resume brings it back (issue #1045). FarJudge.tla
\* gives the hand-over between the two judges and the epochs. There, only the far
\* daemon hands judging back. Here the parent also lets go of a judge by itself, on
\* the far daemon's answer to its question about the child's relay record.
\*
\* The machine there may have kept the record or removed it. It writes a missing one
\* under an epoch above any the parent knows, and starts to follow the child when its
\* adapter is connected. A judge announces itself before its first verdict. One that
\* fails after that hands judging back, and one that fails before says nothing. The
\* answer is yes when a judge there has announced itself, and no otherwise. An older
\* daemon keeps a record and doesn't say. On anything but a yes, the parent lets go of
\* the epoch it knew when it asked.
\*
\* An older daemon that still follows the child after that isn't heard, and the parent
\* judges alone. The model leaves out the turns, which FarJudge.tla has.
\*
\* The parent takes no announcement for a child that counts as ended. When a first
\* resume loses its answer, the announcement can arrive then, and a second resume gets a
\* yes for a judge that the parent doesn't know. Both sides then judge, and an inactivity
\* or dialog notice can come twice. A turn's end can't, because the parent's record names
\* the turn it told (FarJudge.tla, OneIdlePerTurn). The model has no step for this.
\*
\* SaysFollowing: the answer is yes as soon as the far daemon follows the child.
\* LateEpoch: the parent lets go of the epoch its record names when the answer arrives.
\* TrustSilence: the parent keeps the judge it knew when an older daemon doesn't say.
EXTENDS Naturals

CONSTANTS SaysFollowing, LateEpoch, TrustSilence

VARIABLES
  pFar,      \* the epoch of the judge the parent leaves the child to, 0 for itself
  pReleased, \* the highest epoch that is over for the parent
  known,     \* pFar when the parent asked
  old,       \* the far daemon predates the answer
  kept,      \* the relay record is still there when the question arrives
  epoch,     \* the relay record's epoch
  announced, \* the relay record says that this machine judges the child
  following, \* the far daemon follows the child
  net,       \* the announcements and hand-backs under way to the parent
  answer,    \* "none", "yes", "no" or "silent"
  pc,        \* "start", "asked", "answered", "done"
  fails,     \* times the judge may still fail
  stray      \* a hand-back is under way from a judge the parent never heard of

vars == <<pFar, pReleased, known, old, kept, epoch, announced, following, net, answer, pc, fails, stray>>
Max(a, b) == IF a > b THEN a ELSE b

\* A judge that announced itself may have stopped at an end the resume clears. A
\* removed record leaves its hand-back under way, or none.
Init ==
  /\ pReleased = 0 /\ known = 0 /\ epoch = 1 /\ answer = "none" /\ pc = "start" /\ fails = 2
  /\ old \in BOOLEAN /\ kept \in BOOLEAN /\ (old => kept)
  /\ pFar \in {0, 1}
  /\ announced = (kept /\ pFar = 1)
  /\ following \in BOOLEAN /\ (following => kept)
  /\ net \in {{}, {<<"released", 1>>}} /\ (kept => net = {})
  /\ stray = (pFar = 0 /\ net # {})

Ask ==
  /\ pc = "start" /\ pc' = "asked" /\ known' = pFar
  /\ UNCHANGED <<pFar, pReleased, old, kept, epoch, announced, following, net, answer, fails, stray>>

\* The write, the start of the judge and the answer are one step of the far daemon.
Answer ==
  /\ pc = "asked" /\ pc' = "answered"
  /\ IF kept
       THEN UNCHANGED <<epoch, announced, following>>
       ELSE epoch' = Max(pReleased, known) + 1 /\ announced' = FALSE /\ following' \in BOOLEAN
  /\ kept' = TRUE
  /\ answer' = IF old THEN "silent" ELSE IF following' /\ (announced' \/ SaysFollowing) THEN "yes" ELSE "no"
  /\ UNCHANGED <<pFar, pReleased, known, old, net, fails, stray>>

LetGo(e) ==
  /\ pReleased' = Max(pReleased, e)
  /\ pFar' = IF pFar <= e THEN 0 ELSE pFar

Hear ==
  /\ pc = "answered" /\ pc' = "done"
  /\ IF answer = "no" \/ (answer = "silent" /\ ~TrustSilence)
       THEN LetGo(IF LateEpoch THEN pFar ELSE known)
       ELSE UNCHANGED <<pFar, pReleased>>
  /\ UNCHANGED <<known, old, kept, epoch, announced, following, net, answer, fails, stray>>

Announce ==
  /\ following /\ ~announced
  /\ announced' = TRUE /\ net' = net \cup {<<"judging", epoch>>}
  /\ UNCHANGED <<pFar, pReleased, known, old, kept, epoch, following, answer, pc, fails, stray>>

Fail ==
  /\ following /\ fails > 0
  /\ fails' = fails - 1 /\ following' = FALSE
  /\ IF announced
       THEN net' = net \cup {<<"released", epoch>>} /\ epoch' = epoch + 1 /\ announced' = FALSE
       ELSE UNCHANGED <<net, epoch, announced>>
  /\ UNCHANGED <<pFar, pReleased, known, old, kept, answer, pc, stray>>

\* The parent takes the entries in any order.
Take(m) ==
  /\ m \in net /\ net' = net \ {m}
  /\ IF m[1] = "judging"
       THEN pFar' = (IF m[2] > pReleased /\ m[2] >= pFar THEN m[2] ELSE pFar) /\ UNCHANGED pReleased
       ELSE LetGo(m[2])
  /\ UNCHANGED <<known, old, kept, epoch, announced, following, answer, pc, fails, stray>>

Next == Ask \/ Answer \/ Hear \/ Announce \/ Fail \/ \E m \in net : Take(m)
Spec == Init /\ [][Next]_vars

Settled == pc = "done" /\ net = {}

\* Once the resume is over and every entry has arrived, the parent leaves the child
\* only to a judge that is there.
SomeoneJudges == (Settled /\ pFar # 0) => (following /\ announced /\ pFar = epoch)

\* A judge that announced itself under a record this question wrote or confirmed is heard.
\* With a stray hand-back, the new record can start in the epoch that it ends. The parent
\* then judges alone, as with an older daemon.
JudgeHeard == (Settled /\ ~old /\ ~stray /\ following /\ announced) => pFar = epoch
====
