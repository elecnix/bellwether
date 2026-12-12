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
EXTENDS Naturals, FiniteSets

\* SendFirst: the parent sends the grant before it saves it as pending.
\* NoMax: the far write takes the ceiling it is sent, not the larger one.
\* HelloLowers: the session's hello writes its environment's ceiling over the record's.
\* FreeOverwrites: the freeing writes the parent's recorded ceiling over the session's.
\* RaiseUnfreed: a session raises its own ceiling while its parent still holds it.
CONSTANTS SendFirst, NoMax, HelloLowers, FreeOverwrites, RaiseUnfreed

\* Two grants with two ceilings, the second lower than the first, so a write out
\* of order is a write that would lower. Env is the ceiling the child's spawn put
\* in its environment.
Requests == {1, 2}
Ceiling(r) == IF r = 1 THEN 4 ELSE 3
Env == 2
\* The ceiling a freed session raises itself to, above every grant.
Own == 5

Max2(x, y) == IF x > y THEN x ELSE y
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
VARIABLES recorded, pending, unsaved, started, far, applied, net, answers, peak, freed

vars == <<recorded, pending, unsaved, started, far, applied, net, answers, peak, freed>>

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

\* A parent grants: it saves the pending request first, or, with SendFirst, it sends first.
Grant(r) ==
  /\ ~freed
  /\ r \notin started
  /\ started' = started \cup {r}
  /\ IF SendFirst
       THEN /\ net' = net \cup {r}
            /\ unsaved' = unsaved \cup {r}
            /\ UNCHANGED pending
       ELSE /\ pending' = pending \cup {r}
            /\ UNCHANGED <<net, unsaved>>
  /\ UNCHANGED <<recorded, far, applied, answers, peak, freed>>

\* A SendFirst parent saves what it already sent.
Save(r) ==
  /\ r \in unsaved
  /\ pending' = pending \cup {r}
  /\ unsaved' = unsaved \ {r}
  /\ UNCHANGED <<recorded, started, far, applied, net, answers, peak, freed>>

\* A pending request goes over the link, at the grant and again at each link that comes up.
Send(r) ==
  /\ r \in pending
  /\ net' = net \cup {r}
  /\ UNCHANGED <<recorded, pending, unsaved, started, far, applied, answers, peak, freed>>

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

\* The answer settles the pending request and records the grant on the parent's record.
Settle(r) ==
  /\ r \in answers
  /\ answers' = answers \ {r}
  /\ IF r \in pending
       THEN /\ recorded' = Max2(recorded, Ceiling(r))
            /\ pending' = pending \ {r}
       ELSE UNCHANGED <<recorded, pending>>
  /\ UNCHANGED <<unsaved, started, far, applied, net, peak, freed>>

\* The child's session says hello to its own machine's daemon with its environment's ceiling.
Hello ==
  /\ LET next == IF HelloLowers THEN Env ELSE Max2(far, Env) IN
       /\ far' = next
       /\ peak' = Max2(peak, next)
  /\ UNCHANGED <<recorded, pending, unsaved, started, applied, net, answers, freed>>

\* The link drops a message either way.
Drop ==
  \/ \E r \in net : net' = net \ {r} /\ UNCHANGED <<recorded, pending, unsaved, started, far, applied, answers, peak, freed>>
  \/ \E r \in answers : answers' = answers \ {r} /\ UNCHANGED <<recorded, pending, unsaved, started, far, applied, net, peak, freed>>

\* The parent's daemon stops: what it held only in memory is gone, and the records stay.
ParentStops ==
  /\ unsaved # {}
  /\ unsaved' = {}
  /\ answers' = {}
  /\ UNCHANGED <<recorded, pending, started, far, applied, net, peak, freed>>

\* The parent frees the child: the session's own record keeps the larger of its
\* ceiling and the one the parent recorded, and the parent grants nothing more.
Free ==
  /\ ~freed
  /\ freed' = TRUE
  /\ LET next == IF FreeOverwrites THEN recorded ELSE Max2(far, recorded) IN
       /\ far' = next
       /\ peak' = Max2(peak, next)
  /\ UNCHANGED <<recorded, pending, unsaved, started, applied, net, answers>>

\* A freed session raises its own ceiling, keeping the larger.
SelfRaise ==
  /\ freed \/ RaiseUnfreed
  /\ far' = Max2(far, Own)
  /\ peak' = Max2(peak, Max2(far, Own))
  /\ UNCHANGED <<recorded, pending, unsaved, started, applied, net, answers, freed>>

Next ==
  \/ \E r \in Requests : Grant(r) \/ Save(r) \/ Send(r) \/ FarWrite(r) \/ Settle(r)
  \/ Hello \/ Drop \/ ParentStops \/ Free \/ SelfRaise

Spec == Init /\ [][Next]_vars

\* The far ceiling never comes down, so a spawn there never loses a level it was granted.
NeverLowers == far = peak

\* The parent never records a grant the far machine does not hold.
GrantHolds == recorded <= far

\* While the parent holds the child, every raise the far machine holds is recorded at the parent or still pending there, so it is never one the parent does not know of. A freed session's own raises are its own.
PendingBeforeFarWrite == freed \/ far <= MaxOf({recorded, Env} \cup {Ceiling(r) : r \in pending})

====
