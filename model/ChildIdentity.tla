---- MODULE ChildIdentity ----
\* Which session holds a child id (issues #849, #877 and #893). A child's pane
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
\*
\* The pane's own process can also change its session in place, as `/clear`
\* does (issue #893): it leaves as the live session and says hello as the
\* cleared one. herdr and the child record go on naming the live session. The
\* daemon tells that hello from the probe's by the process table alone: the
\* probe's harness runs under the child's, and the cleared session's harness
\* is the child's own. A further question is whether that hello is refused.
\*
\* A detached app (issue #849) is a session of a desktop app the child
\* started, which init adopted, so no harness runs above it. The daemon takes
\* its claim at the hello like any other, and judges it just after, whichever
\* of the two said hello last. It refuses the app while the child's own process
\* is connected from the pane. When herdr doesn't answer, the claim stands
\* until the next hello for the child.
EXTENDS Naturals

\* Each constant turns off one guard the code keeps:
\* NoCheck:   the hello takes every claim on the child id, as before #877.
\* NoChoose:  routing takes the first record listed that claims the id, which
\*            is the probe's, because its registry id sorts first.
\* NoHeld:    a send answers Sent whatever became of the session.
\* NoReclaim: the live session's hello leaves a stale claimant's spool and claim as they are.
\* Stale:     the run starts from what an older daemon left on disk: the
\*            probe's record claims the id, and a message waits in its spool.
\* ByHerdr:   the claim holds only for the session herdr and the record
\*            name, the rule 0.1.44 shipped, in place of the process table.
\* RecordFirst: routing takes the record of the session the child record
\*            names before a connected claimant, as 0.1.44 did.
\* NoDisplaced: a detached app's claim always holds, the rule before the displaced one.
\* NoAgain:   the app's claim is judged after its own hello only.
\* NoHandBack: a refusal leaves the app's unread messages in its spool.
CONSTANTS NoHandBack, NoDisplaced, NoAgain, NoCheck, NoChoose, NoHeld, NoReclaim, Stale, ByHerdr, RecordFirst, MaxSends

Live == "live"
Probe == "probe"
Cleared == "cleared"
App == "app"
Sessions == {Live, Probe, Cleared, App}
\* The sessions the pane's own harness process runs, one after the other.
Own == {Live, Cleared}

VARIABLES
  connected, \* the sessions whose adapter is connected now
  claims,    \* the sessions whose registry record claims the child id
  spool,     \* unread peer messages in each session's spool
  read,      \* messages the live session read
  sends,     \* how many messages the peer sent
  probeDone, \* the probe exited, so it never says hello again
  helloed,   \* ghost: the live session said hello at least once
  sentGone,  \* ghost: a send answered Sent with no running session to take it
  misrouted, \* ghost: a message landed with the probe, or with a session that left while another claimant is connected
  cleared,   \* the pane's process changed its session in place
  refusedOwn, \* ghost: the daemon refused a hello from the pane's own process
  holds,     \* the app's connection holds the child id
  judging,   \* a hello for the child came, and the app is not judged since
  blind      \* herdr gave no answer for this app connection when the daemon last judged it

app == <<holds, judging, blind>>
vars == <<app, connected, claims, spool, read, sends, probeDone, helloed, sentGone, misrouted, cleared, refusedOwn>>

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
  /\ cleared = FALSE
  /\ refusedOwn = FALSE
  /\ holds = FALSE /\ judging = FALSE /\ blind = FALSE

\* The claim holds unless the hello's harness runs under another harness
\* process. ByHerdr holds it only for the session herdr reports, which is the
\* live one for the whole run.
Holds(s) == NoCheck \/ (IF ByHerdr THEN s = Live ELSE s \in Own)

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
            /\ spool' = [s \in Sessions |-> IF s = Live THEN spool[Live] + spool[Probe] + spool[App] ELSE 0]
  /\ judging' = (judging \/ (holds /\ ~NoAgain))
  /\ UNCHANGED <<holds, blind, read, sends, probeDone, sentGone, misrouted, cleared, refusedOwn>>

\* The probe says hello once, with the inherited child id and pane.
HelloProbe ==
  /\ ~probeDone /\ Probe \notin connected
  /\ connected' = connected \cup {Probe}
  /\ claims' = IF Holds(Probe) THEN claims \cup {Probe} ELSE claims
  /\ UNCHANGED <<app, spool, read, sends, probeDone, helloed, sentGone, misrouted, cleared, refusedOwn>>

\* The probe exits five seconds after it starts.
ProbeExits ==
  /\ Probe \in connected
  /\ connected' = connected \ {Probe}
  /\ probeDone' = TRUE
  /\ UNCHANGED <<app, claims, spool, read, sends, helloed, sentGone, misrouted, cleared, refusedOwn>>

\* The live session's adapter leaves, as a daemon hand-over or a restart makes it.
LiveLeaves ==
  /\ Live \in connected
  /\ connected' = connected \ {Live}
  /\ UNCHANGED <<app, claims, spool, read, sends, probeDone, helloed, sentGone, misrouted, cleared, refusedOwn>>

\* The pane's process changes its session in place, as /clear does: the live
\* session leaves, and its record keeps its claim on the id.
Clear ==
  /\ Live \in connected /\ ~cleared
  /\ connected' = connected \ {Live}
  /\ cleared' = TRUE
  /\ UNCHANGED <<app, claims, spool, read, sends, probeDone, helloed, sentGone, misrouted, refusedOwn>>

\* The same process says hello as the cleared session. It takes no stranded
\* messages, because only the session the child record names does.
HelloCleared ==
  /\ cleared /\ Cleared \notin connected
  /\ connected' = connected \cup {Cleared}
  /\ claims' = IF Holds(Cleared) THEN claims \cup {Cleared} ELSE claims
  /\ refusedOwn' = (refusedOwn \/ ~Holds(Cleared))
  /\ judging' = (judging \/ (holds /\ ~NoAgain))
  /\ UNCHANGED <<holds, blind, spool, read, sends, probeDone, helloed, sentGone, misrouted, cleared>>

\* The app says hello with the inherited child id, whenever it is not connected.
\* The claim holds at once. With the child away there is nobody to judge it by.
ChildHere == Own \cap connected # {}
HelloApp ==
  /\ App \notin connected
  /\ connected' = connected \cup {App}
  /\ holds' = TRUE /\ blind' = FALSE
  /\ claims' = claims \cup {App}
  /\ judging' = ChildHere
  /\ UNCHANGED <<spool, read, sends, probeDone, helloed, sentGone, misrouted, cleared, refusedOwn>>

\* The app's connection closes. Its registry record keeps what it claimed.
AppLeaves ==
  /\ App \in connected
  /\ connected' = connected \ {App}
  /\ holds' = FALSE /\ judging' = FALSE /\ blind' = FALSE
  /\ UNCHANGED <<claims, spool, read, sends, probeDone, helloed, sentGone, misrouted, cleared, refusedOwn>>

\* The daemon judges the app after a hello for the child, its own included. A refusal takes
\* the id off the app's record and moves its unread messages to the child.
JudgeAgain ==
  /\ judging /\ judging' = FALSE
  /\ blind' \in BOOLEAN
  /\ IF NoDisplaced \/ blind' \/ ~ChildHere
       THEN UNCHANGED <<holds, claims, spool>>
       ELSE LET to == IF Live \in connected THEN Live ELSE Cleared IN
            /\ holds' = FALSE
            /\ claims' = claims \ {App}
            /\ spool' = IF NoHandBack THEN spool ELSE [s \in Sessions |-> IF s = to THEN spool[to] + spool[App] ELSE IF s = App THEN 0 ELSE spool[s]]
  /\ UNCHANGED <<connected, read, sends, probeDone, helloed, sentGone, misrouted, cleared, refusedOwn>>

\* The records a send can land in: a connected claimant, the child record's
\* session first, then the child record's session while away, then any. Between
\* the child's own session after a /clear and the app, the newer record wins, so either can.
\* RecordFirst takes the child record's session first, connected or not, and
\* NoChoose takes the first listed.
First(set) == IF Live \in set THEN {Live} ELSE IF set \cap {Cleared, App} # {} THEN set \cap {Cleared, App} ELSE {Probe}
Targets ==
  IF NoChoose
    THEN IF Probe \in claims THEN {Probe} ELSE IF Live \in claims THEN {Live} ELSE IF Cleared \in claims THEN {Cleared} ELSE {Live}
  ELSE IF RecordFirst /\ Live \in claims THEN {Live}
  ELSE IF claims \cap connected # {} THEN First(claims \cap connected)
  ELSE IF claims # {} THEN First(claims)
  ELSE {Live}

\* A linked peer sends the child a message. The spool keeps it either way, and
\* the answer says Sent only when the target's session is connected.
Send ==
  /\ sends < MaxSends
  /\ \E t \in Targets :
       /\ spool' = [spool EXCEPT ![t] = @ + 1]
       /\ sentGone' = (sentGone \/ (t \notin connected /\ NoHeld))
       /\ misrouted' = (misrouted \/ (t = Probe /\ helloed) \/ (t = App /\ ChildHere /\ ~judging /\ ~blind) \/ (t \notin connected /\ claims \cap connected # {}))
  /\ sends' = sends + 1
  /\ UNCHANGED <<app, connected, claims, read, probeDone, helloed, cleared, refusedOwn>>

\* The pane's session reads its spool at its next turn.
ReadOwn ==
  \E s \in Own :
    /\ s \in connected /\ spool[s] > 0
    /\ read' = read + spool[s]
    /\ spool' = [spool EXCEPT ![s] = 0]
    /\ UNCHANGED <<app, connected, claims, sends, probeDone, helloed, sentGone, misrouted, cleared, refusedOwn>>

Next == HelloLive \/ HelloProbe \/ ProbeExits \/ LiveLeaves \/ Clear \/ HelloCleared \/ HelloApp \/ AppLeaves \/ JudgeAgain \/ Send \/ ReadOwn

Spec == Init /\ [][Next]_vars

\* Once the live session said hello, no nested run claims its child id.
OneClaimant == helloed => Probe \notin claims

\* While the child is connected, an app the daemon judged with herdr's answer
\* does not hold the child id.
NoDisplacedClaim == (ChildHere /\ ~judging /\ ~blind) => ~holds

\* While the child is connected, no message lands with an app, save one whose
\* judging got no answer from herdr or is still to come after a hello. None lands
\* with the probe after the live session said hello, nor any
\* with a session that left while a connected session claims the id.
NoMisroute == ~misrouted

\* No hello from the pane's own process is refused, whatever session it names.
NoFalseRefusal == ~refusedOwn

\* No send answers Sent for a session that is not connected.
NoSentForGone == ~sentGone

\* While the pane's session is connected, no message waits in the probe's
\* spool, nor in that of a connected app the daemon judged with herdr's answer.
NothingStranded == ChildHere => (spool[Probe] = 0 /\ ((App \in connected /\ ~judging /\ ~blind) => spool[App] = 0))

TypeOK ==
  /\ connected \subseteq Sessions /\ claims \subseteq Sessions
  /\ spool \in [Sessions -> 0..(MaxSends + 1)]
  /\ read \in 0..(MaxSends + 1) /\ sends \in 0..MaxSends
  /\ probeDone \in BOOLEAN /\ helloed \in BOOLEAN /\ sentGone \in BOOLEAN /\ misrouted \in BOOLEAN
  /\ holds \in BOOLEAN /\ judging \in BOOLEAN /\ blind \in BOOLEAN
  /\ cleared \in BOOLEAN /\ refusedOwn \in BOOLEAN
====
