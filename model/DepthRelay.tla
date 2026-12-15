---- MODULE DepthRelay ----
\* A depth grant to a child on another machine (issue #610). The parent's
\* daemon keeps the child's record, and the far machine's daemon keeps the
\* ceiling the child's next spawn reads, on the child session's own record
\* there. A grant writes both, over a relay link that can drop a message, and
\* either daemon can stop between any two steps.
\*
\* The parent saves the grant as a pending request on the child's record before
\* it sends it, with the request id. The far write keeps the larger of the
\* ceiling it holds and the one it is sent, and a request id it already applied
\* changes nothing. Its answer settles the pending request and records the
\* grant. A pending request goes again at every link, so a lost message or a
\* stopped daemon leaves it pending, never a raised ceiling the parent does not
\* know of. The child session's hello carries the ceiling its spawn put in its
\* environment, and keeps the larger of that and the one its record holds.
\*
\* The parent can free the child (issue #796). The freeing copies the ceiling
\* the parent recorded onto the child session's own record, keeping the larger,
\* and the parent grants nothing more. From then on the freed session raises its
\* own ceiling, again keeping the larger. Only a freed session raises its own.
\*
\* The questions are whether the far ceiling ever comes down, whether the parent
\* ever records a grant the far machine does not hold, and whether every raise
\* the far machine holds is recorded at the parent or still pending there, for
\* as long as the parent holds the child.
\*
\* The child can have a child of its own on its machine, which asks for more
\* depth than the child's ceiling allows (issue #843). The child's daemon marks
\* that request forwarded and puts an upstream request in its relay outbox,
\* where it waits until the parent's daemon takes it. The parent records it
\* once by its request id. It grants it the way it grants any request, as F,
\* or refuses it, and a refusal is saved on the child's record before it goes
\* back over the link, like a grant. The child's daemon records either answer
\* on its relay record. Then it settles the grandchild's request once, and
\* only while that request is still forwarded, at the smaller of the ceiling
\* asked for and the one the child now holds. A parent's daemon too old to
\* take the forward never sees it: the child's outbox refuses it on that
\* machine, by name, and the grandchild hears the refusal.
\*
\* The child's daemon marks the grandchild's request forwarded before it writes
\* the outbox entry, so an answer always finds a forwarded request. A stop
\* between the two leaves a forwarded request nobody asked about, and the
\* child's daemon writes the entry again at its next start, under the same id.
\* The far write of a grant records it on the relay record before it raises the
\* session's ceiling, and a stop between the two leaves the ceiling low until
\* the grant comes again. So the settle caps the grandchild at the larger of
\* the child's ceiling and the grant's. A second grandchild forwards a request
\* whose ceiling the first grant already gives the child. The parent settles it
\* granted, raising nothing, and its grant still crosses, because the second
\* grandchild waits for it there.
EXTENDS Naturals, FiniteSets

\* SendFirst: the parent sends the grant before it saves it as pending.
\* NoMax: the far write takes the ceiling it is sent, not the larger one.
\* HelloLowers: the session's hello writes its environment's ceiling over the record's.
\* FreeOverwrites: the freeing writes the parent's recorded ceiling over the session's.
\* RaiseUnfreed: a session raises its own ceiling while its parent still holds it.
\* SettleAgain: the child's daemon settles the grandchild's request without checking it is still forwarded.
\* NoMin: the grandchild's grant takes the ceiling it asked for, not the smaller of that and the child's.
\* ForgetRefusal: the parent drops its saved refusal as it sends it, not when the answer comes.
\* EnqueueFirst: the child's daemon writes the outbox entry before it marks the request forwarded.
\* NoCover: the parent refuses a forward whose ceiling its record already gives the child.
\* NoGrantCap: the settle caps the grandchild at the child session's ceiling alone, not the grant's.
CONSTANTS SendFirst, NoMax, HelloLowers, FreeOverwrites, RaiseUnfreed, SettleAgain, NoMin, ForgetRefusal,
  EnqueueFirst, NoCover, NoGrantCap

\* Two grants with two ceilings, the second lower than the first, so a write out
\* of order is a write that would lower. Env is the ceiling the child's spawn put
\* in its environment.
\* F is the parent's grant of the request the child forwards for its own child.
F == 3
\* F2 is the parent's grant of the second grandchild's forward, which asks for the ceiling F gives.
F2 == 4
Requests == {1, 2, F, F2}
Ceiling(r) == IF r = 1 THEN 4 ELSE 3
\* The ceiling the grandchild asks for, above the parent's grant F.
Wanted == 4
Env == 2
\* The ceiling each grandchild holds before its grant, which the child's spawn gave it.
GBefore == Env
\* The ceiling a freed session raises itself to, above every grant.
Own == 5

Max2(x, y) == IF x > y THEN x ELSE y
Min2(x, y) == IF x < y THEN x ELSE y
MaxOf(S) == CHOOSE m \in S : \A s \in S : s <= m

\* recorded: the ceiling the parent's child record holds.
\* pending: the grants saved as pending requests on that record.
\* unsaved: grants a SendFirst parent sent and has not saved yet, lost when it stops.
\* started: grants the parent began.
\* far: the ceiling on the child session's record on its own machine.
\* applied: request ids the far machine wrote.
\* net: grants on the wire to the far machine. answers: answers on the wire back.
\* peak: the highest ceiling the far record ever held.
\* freed: the parent freed the child, which left its registry.
\* gState: the grandchild's request on the child's machine, from pending to forwarded to granted or refused.
\* gCeil: the ceiling the grandchild's grant gives it. told: how many times the grandchild heard an answer.
\* up: the upstream request waits in the child's relay outbox.
\* atA: what the parent's daemon holds of the upstream request: none, needs (recorded, unanswered), granted or refused.
\* refSaved: the refusal waits on the parent's child record. refNet, refAns: the refusal and its answer on the wire.
\* farRefused: the child's relay record holds the refusal.
\* g2State, g2Ceil: the second grandchild's request and its grant. atA2: what the parent holds of it.
\* g2Covered: the parent's record already gave the child its ceiling when the parent refused it.
VARIABLES recorded, pending, unsaved, started, far, applied, net, answers, peak, freed,
  gState, gCeil, told, up, atA, refSaved, refNet, refAns, farRefused,
  g2State, g2Ceil, atA2, g2Covered

fwd == <<gState, gCeil, told, up, atA, refSaved, refNet, refAns, farRefused>>
fwd2 == <<g2State, g2Ceil, atA2, g2Covered>>
vars == <<recorded, pending, unsaved, started, far, applied, net, answers, peak, freed, fwd, fwd2>>

Init ==
  /\ recorded = Env
  /\ pending = {}
  /\ unsaved = {}
  /\ started = {}
  /\ far = Env
  /\ applied = {}
  /\ net = {}
  /\ answers = {}
  /\ peak = Env
  /\ freed = FALSE
  /\ gState = "pending"
  /\ gCeil = 0
  /\ told = 0
  /\ up = FALSE
  /\ atA = "none"
  /\ refSaved = FALSE
  /\ refNet = FALSE
  /\ refAns = FALSE
  /\ farRefused = FALSE
  /\ g2State = "pending"
  /\ g2Ceil = 0
  /\ atA2 = "none"
  /\ g2Covered = FALSE

\* A parent grants: it saves the pending request first, or, with SendFirst, it sends first.
\* It grants F only once the forwarded request reached it and it has not refused it,
\* and F2 the same way. F2 is a grant even when the record already gives the child
\* its ceiling, unless NoCover.
Grant(r) ==
  /\ ~freed
  /\ r \notin started
  /\ started' = started \cup {r}
  /\ IF r = F THEN atA = "needs" /\ atA' = "granted" ELSE UNCHANGED atA
  /\ IF r = F2 THEN /\ atA2 = "needs" /\ atA2' = "granted"
                    /\ NoCover => recorded < Ceiling(F2)
               ELSE UNCHANGED atA2
  /\ UNCHANGED <<g2State, g2Ceil, g2Covered>>
  /\ IF SendFirst
       THEN /\ net' = net \cup {r}
            /\ unsaved' = unsaved \cup {r}
            /\ UNCHANGED pending
       ELSE /\ pending' = pending \cup {r}
            /\ UNCHANGED <<net, unsaved>>
  /\ UNCHANGED <<recorded, far, applied, answers, peak, freed>>
  /\ UNCHANGED <<gState, gCeil, told, up, refSaved, refNet, refAns, farRefused>>

\* A SendFirst parent saves what it already sent.
Save(r) ==
  /\ r \in unsaved
  /\ pending' = pending \cup {r}
  /\ unsaved' = unsaved \ {r}
  /\ UNCHANGED <<recorded, started, far, applied, net, answers, peak, freed>>
  /\ UNCHANGED <<fwd, fwd2>>

\* A pending request goes over the link, at the grant and again at each link that comes up.
Send(r) ==
  /\ r \in pending
  /\ net' = net \cup {r}
  /\ UNCHANGED <<recorded, pending, unsaved, started, far, applied, answers, peak, freed>>
  /\ UNCHANGED <<fwd, fwd2>>

\* The far machine records the grant on its relay record, once by its request id.
\* A stop here, before the raise, drops the message: Drop is that stop.
FarRecord(r) ==
  /\ r \in net
  /\ r \notin applied
  /\ applied' = applied \cup {r}
  /\ UNCHANGED <<recorded, pending, unsaved, started, far, net, answers, peak, freed>>
  /\ UNCHANGED <<fwd, fwd2>>

\* Then it raises the session's ceiling, keeping the larger, and answers. A grant
\* it already recorded raises again, which keeps the larger, and answers.
FarWrite(r) ==
  /\ r \in net
  /\ r \in applied
  /\ LET next == IF NoMax THEN Ceiling(r) ELSE Max2(far, Ceiling(r)) IN
       /\ far' = next
       /\ peak' = Max2(peak, next)
  /\ net' = net \ {r}
  /\ answers' = answers \cup {r}
  /\ UNCHANGED <<recorded, pending, unsaved, started, applied, freed>>
  /\ UNCHANGED <<fwd, fwd2>>

\* The answer settles the pending request and records the grant on the parent's record.
Settle(r) ==
  /\ r \in answers
  /\ answers' = answers \ {r}
  /\ IF r \in pending
       THEN /\ recorded' = Max2(recorded, Ceiling(r))
            /\ pending' = pending \ {r}
       ELSE UNCHANGED <<recorded, pending>>
  /\ UNCHANGED <<unsaved, started, far, applied, net, peak, freed>>
  /\ UNCHANGED <<fwd, fwd2>>

\* The child's session says hello to its own machine's daemon with its environment's ceiling.
Hello ==
  /\ LET next == IF HelloLowers THEN Env ELSE Max2(far, Env) IN
       /\ far' = next
       /\ peak' = Max2(peak, next)
  /\ UNCHANGED <<recorded, pending, unsaved, started, applied, net, answers, freed>>
  /\ UNCHANGED <<fwd, fwd2>>

\* The link drops a message either way.
Drop ==
  \/ \E r \in net : net' = net \ {r} /\ UNCHANGED <<recorded, pending, unsaved, started, far, applied, answers, peak, freed>> /\ UNCHANGED <<fwd, fwd2>>
  \/ \E r \in answers : answers' = answers \ {r} /\ UNCHANGED <<recorded, pending, unsaved, started, far, applied, net, peak, freed>> /\ UNCHANGED <<fwd, fwd2>>
  \/ refNet /\ refNet' = FALSE /\ UNCHANGED <<recorded, pending, unsaved, started, far, applied, net, answers, peak, freed>>
       /\ UNCHANGED <<gState, gCeil, told, up, atA, refSaved, refAns, farRefused>> /\ UNCHANGED fwd2
  \/ refAns /\ refAns' = FALSE /\ UNCHANGED <<recorded, pending, unsaved, started, far, applied, net, answers, peak, freed>>
       /\ UNCHANGED <<gState, gCeil, told, up, atA, refSaved, refNet, farRefused>> /\ UNCHANGED fwd2

\* The parent's daemon stops: what it held only in memory is gone, and the records stay.
ParentStops ==
  /\ unsaved # {}
  /\ unsaved' = {}
  /\ answers' = {}
  /\ UNCHANGED <<recorded, pending, started, far, applied, net, peak, freed>>
  /\ UNCHANGED <<fwd, fwd2>>

\* The parent frees the child: the session's own record keeps the larger of its
\* ceiling and the one the parent recorded, and the parent grants nothing more.
Free ==
  /\ ~freed
  /\ freed' = TRUE
  /\ LET next == IF FreeOverwrites THEN recorded ELSE Max2(far, recorded) IN
       /\ far' = next
       /\ peak' = Max2(peak, next)
  /\ UNCHANGED <<recorded, pending, unsaved, started, applied, net, answers>>
  /\ UNCHANGED <<fwd, fwd2>>

\* A freed session raises its own ceiling, keeping the larger.
SelfRaise ==
  /\ freed \/ RaiseUnfreed
  /\ far' = Max2(far, Own)
  /\ peak' = Max2(peak, Max2(far, Own))
  /\ UNCHANGED <<recorded, pending, unsaved, started, applied, net, answers, freed>>
  /\ UNCHANGED <<fwd, fwd2>>

base == <<recorded, pending, unsaved, started, far, applied, net, answers, peak, freed>>

\* The grandchild's request passes the child's ceiling: the child's daemon marks
\* it forwarded, under the upstream request's id. With EnqueueFirst, it marks it
\* only after the outbox entry is written.
MarkForwarded ==
  /\ gState = "pending"
  /\ ~freed
  /\ EnqueueFirst => (up \/ atA # "none" \/ farRefused)
  /\ gState' = "forwarded"
  /\ UNCHANGED base
  /\ UNCHANGED <<gCeil, told, up, atA, refSaved, refNet, refAns, farRefused>>
  /\ UNCHANGED fwd2

\* The child's daemon writes the upstream request into its relay outbox, after
\* the mark, and again at its next start while no answer is on its relay record,
\* under the same id. With EnqueueFirst, it writes it while the request is pending.
Enqueue ==
  /\ IF EnqueueFirst THEN gState \in {"pending", "forwarded"} /\ ~freed ELSE gState = "forwarded"
  /\ ~up
  /\ F \notin applied
  /\ ~farRefused
  /\ up' = TRUE
  /\ UNCHANGED base
  /\ UNCHANGED <<gState, gCeil, told, atA, refSaved, refNet, refAns, farRefused>>
  /\ UNCHANGED fwd2

\* The parent's daemon takes the upstream request, at each link while it waits,
\* and records it once by its request id.
Deliver ==
  /\ up
  /\ atA' = IF atA = "none" THEN "needs" ELSE atA
  /\ UNCHANGED base
  /\ UNCHANGED <<gState, gCeil, told, up, refSaved, refNet, refAns, farRefused>>
  /\ UNCHANGED fwd2

\* The parent's daemon acknowledges it, and the outbox drops its copy.
AckUp ==
  /\ up
  /\ atA # "none"
  /\ up' = FALSE
  /\ UNCHANGED base
  /\ UNCHANGED <<gState, gCeil, told, atA, refSaved, refNet, refAns, farRefused>>
  /\ UNCHANGED fwd2

\* A parent's daemon too old to take the forward: the child's outbox refuses it
\* on its own machine, and its relay record holds the refusal.
RefuseHere ==
  /\ up
  /\ atA = "none"
  /\ up' = FALSE
  /\ farRefused' = TRUE
  /\ UNCHANGED base
  /\ UNCHANGED <<gState, gCeil, told, atA, refSaved, refNet, refAns>>
  /\ UNCHANGED fwd2

\* The parent refuses the forwarded request and saves the refusal before it sends it.
Refuse ==
  /\ atA = "needs"
  /\ F \notin started
  /\ atA' = "refused"
  /\ refSaved' = TRUE
  /\ UNCHANGED base
  /\ UNCHANGED <<gState, gCeil, told, up, refNet, refAns, farRefused>>
  /\ UNCHANGED fwd2

\* A saved refusal goes over the link, at the refusal and again at each link.
SendRefusal ==
  /\ refSaved
  /\ refNet' = TRUE
  /\ refSaved' = IF ForgetRefusal THEN FALSE ELSE refSaved
  /\ UNCHANGED base
  /\ UNCHANGED <<gState, gCeil, told, up, atA, refAns, farRefused>>
  /\ UNCHANGED fwd2

\* The child's daemon records the refusal once by its request id and answers.
FarRefuse ==
  /\ refNet
  /\ refNet' = FALSE
  /\ farRefused' = TRUE
  /\ refAns' = TRUE
  /\ UNCHANGED base
  /\ UNCHANGED <<gState, gCeil, told, up, atA, refSaved>>
  /\ UNCHANGED fwd2

\* The answer drops the saved refusal.
RefusalAnswered ==
  /\ refAns
  /\ refAns' = FALSE
  /\ refSaved' = FALSE
  /\ UNCHANGED base
  /\ UNCHANGED <<gState, gCeil, told, up, atA, refNet, farRefused>>
  /\ UNCHANGED fwd2

\* The child's daemon settles the grandchild's request from its relay record:
\* granted once the parent's grant F is written there, refused once a refusal is.
\* It settles only a request still forwarded, unless SettleAgain. told stops at 2,
\* which is enough to break ForwardOnce and keeps the states finite.
SettleForward ==
  /\ IF SettleAgain THEN gState # "pending" /\ told < 2 ELSE gState = "forwarded"
  /\ \/ /\ F \in applied
        /\ LET c == IF NoMin THEN Wanted ELSE IF NoGrantCap THEN Min2(Wanted, far) ELSE Min2(Wanted, Max2(far, Ceiling(F))) IN
             /\ gState' = IF c > GBefore \/ Wanted <= GBefore THEN "granted" ELSE "refused"
             /\ gCeil' = c
     \/ /\ farRefused
        /\ F \notin applied
        /\ gState' = "refused"
        /\ UNCHANGED gCeil
  /\ told' = told + 1
  /\ UNCHANGED base
  /\ UNCHANGED <<up, atA, refSaved, refNet, refAns, farRefused>>
  /\ UNCHANGED fwd2

\* The second grandchild forwards its request, which the parent records. The first
\* grandchild's forward checks the outbox and the stop between its two steps.
Forward2 ==
  /\ g2State = "pending"
  /\ ~freed
  /\ g2State' = "forwarded"
  /\ atA2' = "needs"
  /\ UNCHANGED base
  /\ UNCHANGED <<fwd, g2Ceil, g2Covered>>

\* The parent refuses it, only while its record does not give the child that
\* ceiling, unless NoCover. Its refusal crosses as the first one's does.
Refuse2 ==
  /\ atA2 = "needs"
  /\ F2 \notin started
  /\ recorded < Ceiling(F2) \/ NoCover
  /\ atA2' = "refused"
  /\ g2Covered' = (recorded >= Ceiling(F2))
  /\ UNCHANGED base
  /\ UNCHANGED <<fwd, g2State, g2Ceil>>

\* The child's daemon settles the second grandchild's request once, from its relay record.
SettleForward2 ==
  /\ g2State = "forwarded"
  /\ \/ /\ F2 \in applied
        /\ g2State' = "granted"
        /\ g2Ceil' = Min2(Wanted, Max2(far, Ceiling(F2)))
     \/ /\ atA2 = "refused"
        /\ g2State' = "refused"
        /\ UNCHANGED g2Ceil
  /\ UNCHANGED base
  /\ UNCHANGED <<fwd, atA2, g2Covered>>

Next ==
  \/ \E r \in Requests : Grant(r) \/ Save(r) \/ Send(r) \/ FarRecord(r) \/ FarWrite(r) \/ Settle(r)
  \/ Hello \/ Drop \/ ParentStops \/ Free \/ SelfRaise
  \/ MarkForwarded \/ Enqueue \/ Deliver \/ AckUp \/ RefuseHere \/ Refuse \/ SendRefusal \/ FarRefuse \/ RefusalAnswered \/ SettleForward
  \/ Forward2 \/ Refuse2 \/ SettleForward2

Spec == Init /\ [][Next]_vars

\* The far ceiling never comes down, so a spawn there never loses a level it was granted.
NeverLowers == far = peak

\* The parent never records a grant the far machine does not hold.
GrantHolds == recorded <= far

\* While the parent holds the child, every raise the far machine holds is recorded at the parent or still pending there, so it is never one the parent does not know of. A freed session's own raises are its own.
PendingBeforeFarWrite == freed \/ far <= MaxOf({recorded, Env} \cup {Ceiling(r) : r \in pending})

\* The grandchild hears an answer to its forwarded request once.
ForwardOnce == told <= 1

\* The ceiling the child holds on its machine: its session's, or a grant its relay record holds, which its next hello takes.
FarHeld == MaxOf({far} \cup {Ceiling(r) : r \in applied})

\* A grandchild's grant never passes the ceiling the child holds, so the top of the tree bounds it.
ForwardWithinFar ==
  /\ gState = "granted" => gCeil <= FarHeld
  /\ g2State = "granted" => g2Ceil <= FarHeld

\* The grandchild's answer is the one the parent gave, or the refusal its own machine gave for an older parent.
ForwardAgrees ==
  /\ gState = "granted" => atA = "granted"
  /\ gState = "refused" => atA \in {"none", "refused"}
  /\ g2State = "granted" => atA2 = "granted"
  /\ g2State = "refused" => atA2 = "refused"

\* A refusal the parent gave stays saved until the child's machine holds it, so a lost one goes again.
RefusalKept == (atA = "refused" /\ ~farRefused) => (refSaved \/ refNet)

\* An answer to the forward, or the parent's record of it, always finds the grandchild's request forwarded.
AnswerFindsRequest == (F \in applied \/ farRefused \/ atA # "none") => gState # "pending"

\* The parent never refuses a forward whose ceiling its record already gives the child.
CoveredGranted == g2State = "refused" => ~g2Covered

====
