---- MODULE Subscribe ----
\* What a parent's daemon puts on the relay wire, and when the child list it names
\* reaches the machine its children run on (issue #465). Written with the change that
\* makes the link reconcile at its hello instead of trusting a list it never sent.
\*
\* A subscribe carries the child ids the parent's registry holds on the other machine,
\* and the daemon there prunes a relay record the list leaves out (issue #428). The
\* link recorded those lists as the ones the far end held whenever a change asked for a
\* reconcile, including the moment before the far end had answered the hello, when no
\* subscribe could go out. The far end writes its list before it answers, so a change
\* made in that window stayed on this machine: the answer's own reconcile compared the
\* registry against the lists it had recorded, found nothing to send, and the record of
\* a child its parent had dropped lived on.
\*
\* The window is a race between a poll and a round trip, and a loaded machine widens
\* it: the integration case saw the far end save the list, the parent read the hello
\* ten milliseconds later, and the record outlived a twenty-second bound.
\*
\* The invariants ask what the far machine holds once nothing is left to do. Turning
\* RecordOnConnecting on is the code before this fix: a reconcile with no link to write
\* to records the lists as sent.
EXTENDS Naturals

CONSTANTS RecordOnConnecting \* the code before this fix: a reconcile while connecting records what it never sent (#465)

Ids == {"a", "b"}

VARIABLES
  wanted,   \* the child ids the parent's registry holds on that machine
  believed, \* the lists the link last recorded as what it sent
  far,      \* the child list the other machine keeps for this parent
  wire,     \* the list the newest subscribe names, which counts only while inFlight
  inFlight, \* a subscribe has gone out and the other machine has not saved it yet
  link,     \* "down", "connecting" (the subscribe went out and no hello came back), or "up"
  pending   \* a change of the registry has not been reconciled

vars == <<wanted, believed, far, wire, inFlight, link, pending>>

Init ==
  /\ wanted \in SUBSET Ids
  /\ believed = {}
  /\ far = {}
  /\ wire = {}
  /\ inFlight = FALSE
  /\ link = "down"
  /\ pending = FALSE

\* The link opens, and the connect writes the lists it holds, whichever they are by then.
Dial ==
  /\ link = "down"
  /\ link' = "connecting"
  /\ wire' = wanted
  /\ inFlight' = TRUE
  /\ believed' = wanted
  /\ UNCHANGED <<wanted, far, pending>>

\* A child enters the parent's registry on that machine, or leaves it.
Add ==
  /\ \E id \in Ids \ wanted : wanted' = wanted \cup {id}
  /\ pending' = TRUE
  /\ UNCHANGED <<believed, far, wire, inFlight, link>>

Drop ==
  /\ \E id \in wanted : wanted' = wanted \ {id}
  /\ pending' = TRUE
  /\ UNCHANGED <<believed, far, wire, inFlight, link>>

\* The other machine saved the list the subscribe named. It does that before it answers.
FarSaves ==
  /\ inFlight
  /\ far' = wire
  /\ inFlight' = FALSE
  /\ UNCHANGED <<wanted, believed, wire, link, pending>>

\* The parent reads the hello, which is the moment the link can take a subscribe again.
\* A build that reconciles only on the far end's drained answer reconciles here too,
\* which is the generous case for the code before this fix.
Hello ==
  /\ link = "connecting"
  /\ link' = "up"
  /\ pending' = TRUE
  /\ UNCHANGED <<wanted, believed, far, wire, inFlight>>

\* The reconcile a change asks for, and the one a hello asks for. A subscribe goes out
\* when the link is up and the lists the far end is believed to hold are not the ones
\* the registry has. A second subscribe can follow one that is still on the wire: the
\* other machine saves requests in the order they arrive, so the newer list is the one
\* it ends with, and the list the newer one replaces needs no save of its own.
Reconcile ==
  LET sends == link = "up" /\ believed /= wanted IN
  /\ pending
  /\ pending' = FALSE
  /\ wire' = IF sends THEN wanted ELSE wire
  /\ inFlight' = IF sends THEN TRUE ELSE inFlight
  /\ believed' = IF sends \/ RecordOnConnecting THEN wanted ELSE believed
  /\ UNCHANGED <<wanted, far, link>>

Next == \/ Dial \/ Add \/ Drop \/ FarSaves \/ Hello \/ Reconcile
Spec == Init /\ [][Next]_vars

\* Whatever a person's registry says, the other machine is never left holding a list
\* that no subscribe named and that nothing will send: when the link is up, no change
\* waits, and no subscribe is on the wire, the far list is the parent's.
FarListSettles ==
  (link = "up" /\ ~pending /\ ~inFlight) => far = wanted

\* The far machine holds the list the last subscribe named, and the link's record of
\* what it sent never runs ahead of the wire.
FarGotWhatWasSent ==
  ~inFlight => far = believed

====
