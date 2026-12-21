---- MODULE ChildIdentity ----
\* Which session holds a child id (issues #849 and #877). A child's pane
\* runs its live session, the one its record names. A process the child
\* starts from its own shell, such as a headless `claude -p` probe, inherits
\* the child id and the pane and says hello as the child, with a session of
\* its own, and then exits. herdr reports the live session in the pane for
\* the whole run. A linked peer sends the child messages by its child id, and
\* each one lands in the spool of the record the daemon routes the id to.
\*
\* The question is whether a message can land with a session that left while
\* the live session runs, whether a send that reaches no running session can
\* answer Sent, and whether the messages an older daemon's routing left in a
\* dead spool reach the live session.
EXTENDS Naturals

\* Each constant turns off one guard the code keeps:
\* NoCheck:   the hello takes every claim on the child id, as before #877.
\* NoChoose:  routing takes the first record listed that claims the id, which
\*            is the probe's, because its registry id sorts first.
\* NoHeld:    a send answers Sent whatever became of the session.
\* NoReclaim: the live session's hello leaves a stale claimant's spool and claim as they are.
\* Stale:     the run starts from what an older daemon left on disk: the
\*            probe's record claims the id, and a message waits in its spool.
CONSTANTS NoCheck, NoChoose, NoHeld, NoReclaim, Stale, MaxSends

Live == "live"
Probe == "probe"
Sessions == {Live, Probe}

VARIABLES
  connected, \* the sessions whose adapter is connected now
  claims,    \* the sessions whose registry record claims the child id
  spool,     \* unread peer messages in each session's spool
  read,      \* messages the live session read
  sends,     \* how many messages the peer sent
  probeDone, \* the probe exited, so it never says hello again
  helloed,   \* ghost: the live session said hello at least once
  sentGone,  \* ghost: a send answered Sent with no running session to take it
  misrouted  \* ghost: a message landed with the probe while the live session claimed the id

vars == <<connected, claims, spool, read, sends, probeDone, helloed, sentGone, misrouted>>

Init ==
  /\ connected = {}
  /\ claims = IF Stale THEN {Probe} ELSE {}
  /\ spool = [s \in Sessions |-> IF Stale /\ s = Probe THEN 1 ELSE 0]
  /\ read = 0
  /\ sends = 0
  /\ probeDone = Stale
  /\ helloed = FALSE
  /\ sentGone = FALSE
  /\ misrouted = FALSE

\* The claim holds unless a second fact names another session as the child:
\* herdr reports the live session in the pane for the whole run.
Holds(s) == NoCheck \/ s = Live

\* The live session says hello, again after each time it left. Its hello takes
\* what a stale claimant's spool kept unread, and the stale claimant loses the id.
HelloLive ==
  /\ Live \notin connected
  /\ connected' = connected \cup {Live}
  /\ helloed' = TRUE
  /\ IF NoReclaim
       THEN /\ claims' = claims \cup {Live}
            /\ UNCHANGED spool
       ELSE /\ claims' = {Live}
            /\ spool' = [s \in Sessions |-> IF s = Live THEN spool[Live] + spool[Probe] ELSE 0]
  /\ UNCHANGED <<read, sends, probeDone, sentGone, misrouted>>

\* The probe says hello once, with the inherited child id and pane.
HelloProbe ==
  /\ ~probeDone /\ Probe \notin connected
  /\ connected' = connected \cup {Probe}
  /\ claims' = IF Holds(Probe) THEN claims \cup {Probe} ELSE claims
  /\ UNCHANGED <<spool, read, sends, probeDone, helloed, sentGone, misrouted>>

\* The probe exits five seconds after it starts.
ProbeExits ==
  /\ Probe \in connected
  /\ connected' = connected \ {Probe}
  /\ probeDone' = TRUE
  /\ UNCHANGED <<claims, spool, read, sends, helloed, sentGone, misrouted>>

\* The live session's adapter leaves, as a daemon hand-over or a restart makes it.
LiveLeaves ==
  /\ Live \in connected
  /\ connected' = connected \ {Live}
  /\ UNCHANGED <<claims, spool, read, sends, probeDone, helloed, sentGone, misrouted>>

\* The record a send lands in: the one the child record's session holds, then
\* a connected claimant, then any. NoChoose takes the first listed instead.
Target ==
  IF NoChoose
    THEN IF Probe \in claims THEN Probe ELSE Live
    ELSE IF Live \in claims THEN Live
    ELSE IF Probe \in claims THEN Probe
    ELSE Live

\* A linked peer sends the child a message. The spool keeps it either way, and
\* the answer says Sent only when the target's session is connected.
Send ==
  /\ sends < MaxSends
  /\ LET t == Target IN
       /\ spool' = [spool EXCEPT ![t] = @ + 1]
       /\ sentGone' = (sentGone \/ (t \notin connected /\ NoHeld))
       /\ misrouted' = (misrouted \/ (t = Probe /\ helloed))
  /\ sends' = sends + 1
  /\ UNCHANGED <<connected, claims, read, probeDone, helloed>>

\* The live session's watcher reads its spool at its next turn.
ReadLive ==
  /\ Live \in connected /\ spool[Live] > 0
  /\ read' = read + spool[Live]
  /\ spool' = [spool EXCEPT ![Live] = 0]
  /\ UNCHANGED <<connected, claims, sends, probeDone, helloed, sentGone, misrouted>>

Next == HelloLive \/ HelloProbe \/ ProbeExits \/ LiveLeaves \/ Send \/ ReadLive

Spec == Init /\ [][Next]_vars

\* Once the live session said hello, no other session claims its child id.
OneClaimant == helloed => claims \subseteq {Live}

\* No message lands with the probe after the live session said hello.
NoMisroute == ~misrouted

\* No send answers Sent for a session that is not connected.
NoSentForGone == ~sentGone

\* While the live session is connected, no message waits in the probe's spool.
NothingStranded == Live \in connected => spool[Probe] = 0

TypeOK ==
  /\ connected \subseteq Sessions /\ claims \subseteq Sessions
  /\ spool \in [Sessions -> 0..(MaxSends + 1)]
  /\ read \in 0..(MaxSends + 1) /\ sends \in 0..MaxSends
  /\ probeDone \in BOOLEAN /\ helloed \in BOOLEAN /\ sentGone \in BOOLEAN /\ misrouted \in BOOLEAN
====
