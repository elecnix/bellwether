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
EXTENDS Naturals, FiniteSets

\* SendFirst: the parent sends the grant before it saves it as pending.
\* NoMax: the far write takes the ceiling it is sent, not the larger one.
\* HelloLowers: the session's hello writes its environment's ceiling over the record's.
\* FreeOverwrites: the freeing writes the parent's recorded ceiling over the session's.
\* RaiseUnfreed: a session raises its own ceiling while its parent still holds it.
\* SettleAgain: the child's daemon settles the grandchild's request without checking it is still forwarded.
\* NoMin: the grandchild's grant takes the ceiling it asked for, not the smaller of that and the child's.
\* ForgetRefusal: the parent drops its saved refusal as it sends it, not when the answer comes.
CONSTANTS SendFirst, NoMax, HelloLowers, FreeOverwrites, RaiseUnfreed, SettleAgain, NoMin, ForgetRefusal

\* Two grants with two ceilings, the second lower than the first, so a write out
\* of order is a write that would lower. Env is the ceiling the child's spawn put
\* in its environment.
\* F is the parent's grant of the request the child forwards for its own child.
F == 3
Requests == {1, 2, F}
Ceiling(r) == IF r = 1 THEN 4 ELSE 3
\* The ceiling the grandchild asks for, above the parent's grant F.
Wanted == 4
Env == 2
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
VARIABLES recorded, pending, unsaved, started, far, applied, net, answers, peak, freed,
  gState, gCeil, told, up, atA, refSaved, refNet, refAns, farRefused

fwd == <<gState, gCeil, told, up, atA, refSaved, refNet, refAns, farRefused>>
vars == <<recorded, pending, unsaved, started, far, applied, net, answers, peak, freed, fwd>>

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

\* A parent grants: it saves the pending request first, or, with SendFirst, it sends first.
\* It grants F only once the forwarded request reached it and it has not refused it.
Grant(r) ==
  /\ ~freed
  /\ r \notin started
  /\ started' = started \cup {r}
  /\ IF r = F THEN atA = "needs" /\ atA' = "granted" ELSE UNCHANGED atA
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
  /\ UNCHANGED fwd

\* A pending request goes over the link, at the grant and again at each link that comes up.
Send(r) ==
  /\ r \in pending
  /\ net' = net \cup {r}
  /\ UNCHANGED <<recorded, pending, unsaved, started, far, applied, answers, peak, freed>>
  /\ UNCHANGED fwd

\* The far machine writes the ceiling and answers. A request it already applied only answers.
FarWrite(r) ==
  /\ r \in net
  /\ LET next == IF r \in applied THEN far ELSE IF NoMax THEN Ceiling(r) ELSE Max2(far, Ceiling(r)) IN
       /\ far' = next
       /\ peak' = Max2(peak, next)
  /\ applied' = applied \cup {r}
  /\ net' = net \ {r}
  /\ answers' = answers \cup {r}
  /\ UNCHANGED <<recorded, pending, unsaved, started, freed>>
  /\ UNCHANGED fwd

\* The answer settles the pending request and records the grant on the parent's record.
Settle(r) ==
  /\ r \in answers
  /\ answers' = answers \ {r}
  /\ IF r \in pending
       THEN /\ recorded' = Max2(recorded, Ceiling(r))
            /\ pending' = pending \ {r}
       ELSE UNCHANGED <<recorded, pending>>
  /\ UNCHANGED <<unsaved, started, far, applied, net, peak, freed>>
  /\ UNCHANGED fwd

\* The child's session says hello to its own machine's daemon with its environment's ceiling.
Hello ==
  /\ LET next == IF HelloLowers THEN Env ELSE Max2(far, Env) IN
       /\ far' = next
       /\ peak' = Max2(peak, next)
  /\ UNCHANGED <<recorded, pending, unsaved, started, applied, net, answers, freed>>
  /\ UNCHANGED fwd

\* The link drops a message either way.
Drop ==
  \/ \E r \in net : net' = net \ {r} /\ UNCHANGED <<recorded, pending, unsaved, started, far, applied, answers, peak, freed>> /\ UNCHANGED fwd
  \/ \E r \in answers : answers' = answers \ {r} /\ UNCHANGED <<recorded, pending, unsaved, started, far, applied, net, peak, freed>> /\ UNCHANGED fwd
  \/ refNet /\ refNet' = FALSE /\ UNCHANGED <<recorded, pending, unsaved, started, far, applied, net, answers, peak, freed>>
       /\ UNCHANGED <<gState, gCeil, told, up, atA, refSaved, refAns, farRefused>>
  \/ refAns /\ refAns' = FALSE /\ UNCHANGED <<recorded, pending, unsaved, started, far, applied, net, answers, peak, freed>>
       /\ UNCHANGED <<gState, gCeil, told, up, atA, refSaved, refNet, farRefused>>

\* The parent's daemon stops: what it held only in memory is gone, and the records stay.
ParentStops ==
  /\ unsaved # {}
  /\ unsaved' = {}
  /\ answers' = {}
  /\ UNCHANGED <<recorded, pending, started, far, applied, net, peak, freed>>
  /\ UNCHANGED fwd

\* The parent frees the child: the session's own record keeps the larger of its
\* ceiling and the one the parent recorded, and the parent grants nothing more.
Free ==
  /\ ~freed
  /\ freed' = TRUE
  /\ LET next == IF FreeOverwrites THEN recorded ELSE Max2(far, recorded) IN
       /\ far' = next
       /\ peak' = Max2(peak, next)
  /\ UNCHANGED <<recorded, pending, unsaved, started, applied, net, answers>>
  /\ UNCHANGED fwd

\* A freed session raises its own ceiling, keeping the larger.
SelfRaise ==
  /\ freed \/ RaiseUnfreed
  /\ far' = Max2(far, Own)
  /\ peak' = Max2(peak, Max2(far, Own))
  /\ UNCHANGED <<recorded, pending, unsaved, started, applied, net, answers, freed>>
  /\ UNCHANGED fwd

base == <<recorded, pending, unsaved, started, far, applied, net, answers, peak, freed>>

\* The grandchild's request passes the child's ceiling: the child's daemon puts
\* the upstream request in its relay outbox and marks the grandchild's forwarded.
Forward ==
  /\ gState = "pending"
  /\ ~freed
  /\ gState' = "forwarded"
  /\ up' = TRUE
  /\ UNCHANGED base
  /\ UNCHANGED <<gCeil, told, atA, refSaved, refNet, refAns, farRefused>>

\* The parent's daemon takes the upstream request, at each link while it waits,
\* and records it once by its request id.
Deliver ==
  /\ up
  /\ atA' = IF atA = "none" THEN "needs" ELSE atA
  /\ UNCHANGED base
  /\ UNCHANGED <<gState, gCeil, told, up, refSaved, refNet, refAns, farRefused>>

\* The parent's daemon acknowledges it, and the outbox drops its copy.
AckUp ==
  /\ up
  /\ atA # "none"
  /\ up' = FALSE
  /\ UNCHANGED base
  /\ UNCHANGED <<gState, gCeil, told, atA, refSaved, refNet, refAns, farRefused>>

\* A parent's daemon too old to take the forward: the child's outbox refuses it
\* on its own machine, and its relay record holds the refusal.
RefuseHere ==
  /\ up
  /\ atA = "none"
  /\ up' = FALSE
  /\ farRefused' = TRUE
  /\ UNCHANGED base
  /\ UNCHANGED <<gState, gCeil, told, atA, refSaved, refNet, refAns>>

\* The parent refuses the forwarded request and saves the refusal before it sends it.
Refuse ==
  /\ atA = "needs"
  /\ F \notin started
  /\ atA' = "refused"
  /\ refSaved' = TRUE
  /\ UNCHANGED base
  /\ UNCHANGED <<gState, gCeil, told, up, refNet, refAns, farRefused>>

\* A saved refusal goes over the link, at the refusal and again at each link.
SendRefusal ==
  /\ refSaved
  /\ refNet' = TRUE
  /\ refSaved' = IF ForgetRefusal THEN FALSE ELSE refSaved
  /\ UNCHANGED base
  /\ UNCHANGED <<gState, gCeil, told, up, atA, refAns, farRefused>>

\* The child's daemon records the refusal once by its request id and answers.
FarRefuse ==
  /\ refNet
  /\ refNet' = FALSE
  /\ farRefused' = TRUE
  /\ refAns' = TRUE
  /\ UNCHANGED base
  /\ UNCHANGED <<gState, gCeil, told, up, atA, refSaved>>

\* The answer drops the saved refusal.
RefusalAnswered ==
  /\ refAns
  /\ refAns' = FALSE
  /\ refSaved' = FALSE
  /\ UNCHANGED base
  /\ UNCHANGED <<gState, gCeil, told, up, atA, refNet, farRefused>>

\* The child's daemon settles the grandchild's request from its relay record:
\* granted once the parent's grant F is written there, refused once a refusal is.
\* It settles only a request still forwarded, unless SettleAgain. told stops at 2,
\* which is enough to break ForwardOnce and keeps the states finite.
SettleForward ==
  /\ IF SettleAgain THEN gState # "pending" /\ told < 2 ELSE gState = "forwarded"
  /\ \/ /\ F \in applied
        /\ gState' = "granted"
        /\ gCeil' = IF NoMin THEN Wanted ELSE Min2(Wanted, far)
     \/ /\ farRefused
        /\ F \notin applied
        /\ gState' = "refused"
        /\ UNCHANGED gCeil
  /\ told' = told + 1
  /\ UNCHANGED base
  /\ UNCHANGED <<up, atA, refSaved, refNet, refAns, farRefused>>

Next ==
  \/ \E r \in Requests : Grant(r) \/ Save(r) \/ Send(r) \/ FarWrite(r) \/ Settle(r)
  \/ Hello \/ Drop \/ ParentStops \/ Free \/ SelfRaise
  \/ Forward \/ Deliver \/ AckUp \/ RefuseHere \/ Refuse \/ SendRefusal \/ FarRefuse \/ RefusalAnswered \/ SettleForward

Spec == Init /\ [][Next]_vars

\* The far ceiling never comes down, so a spawn there never loses a level it was granted.
NeverLowers == far = peak

\* The parent never records a grant the far machine does not hold.
GrantHolds == recorded <= far

\* While the parent holds the child, every raise the far machine holds is recorded at the parent or still pending there, so it is never one the parent does not know of. A freed session's own raises are its own.
PendingBeforeFarWrite == freed \/ far <= MaxOf({recorded, Env} \cup {Ceiling(r) : r \in pending})

\* The grandchild hears an answer to its forwarded request once.
ForwardOnce == told <= 1

\* The grandchild's grant never passes the ceiling the child holds, so the top of the tree bounds it.
ForwardWithinFar == gState = "granted" => gCeil <= far

\* The grandchild's answer is the one the parent gave, or the refusal its own machine gave for an older parent.
ForwardAgrees ==
  /\ gState = "granted" => atA = "granted"
  /\ gState = "refused" => atA \in {"none", "refused"}

\* A refusal the parent gave stays saved until the child's machine holds it, so a lost one goes again.
RefusalKept == (atA = "refused" /\ ~farRefused) => (refSaved \/ refNet)

====
