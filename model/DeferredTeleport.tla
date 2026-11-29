---- MODULE DeferredTeleport ----
\* A parent teleports a child that is working (issue #398): the request waits
\* for herdr to report the child's turn over, the parent can cancel it until
\* the crossing takes it, and the bound ends it when the turn never comes.
\*
\* Written before the code, from the design the request states. One parent, one
\* child, two machines. What the spec judges is who holds the child: the record
\* names the machine that serves it, and a machine that runs the child holds it
\* too. Both machines must never hold it, the child must never end up with the
\* record naming one and nothing running anywhere, and the parent's withdraw
\* must keep it where it was.
\*
\* The steps that matter are the take and the landing. The take only claims the
\* request; the record moves to the destination at the landing, after the source
\* has stopped the child. A cancel is read again when the wait ends, and once
\* claimed the request belongs to the crossing.
\*
\* Four ways to get the order wrong are constants, so a configuration turns
\* each on alone:
\*   GuardAfter        the cancel guard read the request at the ask, not when
\*                     the wait ends, so a withdrawn ask still moves the child
\*   BothArmed         both services arm one request, so one ask acts twice
\*   CancelAfterTake   a cancel reaches a request the crossing already took,
\*                     so the child stops on the source with nothing to carry it
\*   FireOnDeadline    the wait fires on its bound instead of on the turn,
\*                     which is the poll this design refuses
\*   TellBoth          the crossing tells both machines, not the parent's one
EXTENDS Naturals, FiniteSets

CONSTANTS GuardAfter,
          BothArmed,
          CancelAfterTake,
          FireOnDeadline,
          TellBoth

M == {"src", "dst"}
NONE == "none"

VARIABLES
  req,      \* the request: "none", "asked", "taken", "moving", "moved", "stalled" or "cancelled"
  withdrawn, \* the parent cancelled the ask at some point, which the record keeps
  holder,   \* the machine whose record names the child, and which serves it
  run,      \* run[m]: where the child runs: "running" or NONE
  waits,    \* waits[m]: the service of m holds a wait on the request
  told,     \* told[m]: m heard how the teleport ended
  lock,     \* the child lock: "free" or "take"
  turn      \* the child's turn: "working" or "ended"

vars == <<req, withdrawn, holder, run, waits, told, lock, turn>>

Init == /\ req = NONE
        /\ withdrawn = FALSE
        /\ holder = "src"
        /\ run = [m \in M |-> IF m = "src" THEN "running" ELSE NONE]
        /\ waits = [m \in M |-> FALSE]
        /\ told = [m \in M |-> FALSE]
        /\ lock = "free"
        /\ turn = "working"

\* The machine a child is held by: the one it runs on, and the one whose record
\* names it. A record whose child runs nowhere, with no crossing under way,
\* holds a stopped child, which this spec leaves out.
heldBy(m) == m = holder \/ run[m] /= NONE
Held == {m \in M : heldBy(m)}

\* ---------------- the parent asks ----------------
\* The parent's service waits on its own record; a self-teleport's waits on the
\* child's own. With BothArmed both do, which is the defect that gives one ask
\* two waiters.
Ask == /\ req = NONE
       /\ req' = "asked"
       /\ waits' = [m \in M |-> m = holder \/ BothArmed]
       /\ UNCHANGED <<withdrawn, holder, run, told, lock, turn>>

\* ---------------- the parent cancels ----------------
\* The cancel reaches the ask while it still waits: the request leaves the
\* record and the daemon's wait ends, so nothing acts on the turn's end.
Cancel == /\ ~CancelAfterTake
          /\ req = "asked"
          /\ lock = "free"
          /\ req' = "cancelled"
          /\ withdrawn' = TRUE
          /\ waits' = [m \in M |-> FALSE]
          /\ UNCHANGED <<holder, run, told, lock, turn>>

\* The calibration: the wait never learns of the cancel, because its daemon read
\* the record when it armed and never again.
CancelUnseen == /\ GuardAfter
                /\ req = "asked"
                /\ lock = "free"
                /\ req' = "cancelled"
                /\ withdrawn' = TRUE
                /\ UNCHANGED <<holder, run, waits, told, lock, turn>>

\* The calibration: a cancel that clears a request the crossing already took,
\* and the crossing has stopped the child by then.
CancelTaken == /\ CancelAfterTake
               /\ req \in {"taken", "moving"}
               /\ req' = NONE
               /\ withdrawn' = TRUE
               /\ waits' = [m \in M |-> FALSE]
               /\ lock' = "free"
               /\ run' = [run EXCEPT !["src"] = NONE]
               /\ UNCHANGED <<holder, told, turn>>

\* ---------------- the turn ends, and the crossing takes the request ----------------
\* herdr reports the turn over, as an event, and only then does anything act.
TurnEnds == /\ turn = "working"
            /\ turn' = "ended"
            /\ UNCHANGED <<req, withdrawn, holder, run, waits, told, lock>>

\* The wait ends, the daemon reads the record again (a cancelled ask is gone),
\* and the act claims the request under the child lock. The record still names
\* the source: the child still runs there, and it does until the crossing stops
\* it.
Take == /\ lock = "free"
        /\ waits[holder] = TRUE
        /\ turn = "ended"
        /\ req = "asked"
        /\ lock' = "take"
        /\ req' = "taken"
        /\ UNCHANGED <<withdrawn, holder, run, waits, told, turn>>

\* The calibration: the guard read the ask before the wait, so a withdrawn ask
\* is taken as if it still stood.
TakeUnguarded == /\ GuardAfter
                 /\ lock = "free"
                 /\ waits[holder] = TRUE
                 /\ req = "cancelled"
                 /\ lock' = "take"
                 /\ req' = "taken"
                 /\ UNCHANGED <<withdrawn, holder, run, waits, told, turn>>

\* The calibration: fire on the bound, with no turn reported, so the child stops
\* mid-turn.
TakeOnDeadline == /\ FireOnDeadline
                  /\ lock = "free"
                  /\ \E m \in M : waits[m]
                  /\ req = "asked"
                  /\ lock' = "take"
                  /\ req' = "taken"
                  /\ UNCHANGED <<withdrawn, holder, run, waits, told, turn>>

\* The calibration: both services armed the ask, so the second waiter crosses
\* the child while the first carries it.
SecondAct == /\ BothArmed
            /\ waits["src"]
            /\ waits["dst"]
            /\ req \in {"taken", "moving"}
            /\ run["dst"] = NONE
            /\ run' = [run EXCEPT !["dst"] = "running"]
            /\ UNCHANGED <<req, withdrawn, holder, waits, told, lock, turn>>

\* ---------------- the crossing carries the child ----------------
\* The child stops on the source, in the crossing that claimed the request, and
\* the record still names the source until the destination runs it.
Cross == /\ lock = "take"
         /\ req = "taken"
         /\ req' = "moving"
         /\ run' = [run EXCEPT !["src"] = NONE]
         /\ UNCHANGED <<withdrawn, holder, waits, told, lock, turn>>

Land == /\ lock = "take"
        /\ req = "moving"
        /\ run["src"] = NONE
        /\ req' = "moved"
        /\ run' = [run EXCEPT !["dst"] = "running"]
        /\ holder' = "dst"
        /\ told' = [m \in M |-> IF m = "src" \/ TellBoth THEN TRUE ELSE FALSE]
        /\ lock' = "free"
        /\ UNCHANGED <<withdrawn, waits, turn>>

\* The crossing fails after it claimed the request: the child starts again on
\* the source, which the record names throughout.
RollBack == /\ lock = "take"
            /\ req = "moving"
            /\ req' = "stalled"
            /\ run' = [run EXCEPT !["src"] = "running"]
            /\ waits' = [m \in M |-> FALSE]
            /\ told' = [m \in M |-> IF m = "src" \/ TellBoth THEN TRUE ELSE FALSE]
            /\ lock' = "free"
            /\ UNCHANGED <<withdrawn, holder, turn>>

\* The bound passes with the turn still running: nothing moves, and the parent
\* hears why.
Expire == /\ req = "asked"
          /\ lock = "free"
          /\ req' = "stalled"
          /\ waits' = [m \in M |-> FALSE]
          /\ told' = [m \in M |-> IF m = "src" \/ TellBoth THEN TRUE ELSE FALSE]
          /\ UNCHANGED <<withdrawn, holder, run, lock, turn>>

\* ---------------- the daemon stops, and the next one arms the request again ----------------
Crash == /\ waits[holder] = TRUE
         /\ waits' = [m \in M |-> FALSE]
         /\ lock' = IF lock = "take" THEN "free" ELSE lock
         /\ UNCHANGED <<req, withdrawn, holder, run, told, turn>>

\* The service of the machine that names the record reads it and waits again.
\* It reads the request when it arms, so a cancelled ask is never re-armed.
Rearm == /\ req = "asked"
         /\ waits[holder] = FALSE
         /\ waits' = [m \in M |-> m = holder]
         /\ UNCHANGED <<req, withdrawn, holder, run, told, lock, turn>>

Next == Ask \/ Cancel \/ CancelUnseen \/ CancelTaken \/ TurnEnds \/ Take \/ TakeUnguarded
        \/ TakeOnDeadline \/ SecondAct \/ Cross \/ Land \/ RollBack \/ Expire
        \/ Crash \/ Rearm
Spec == Init /\ [][Next]_vars

\* ---- Invariants ----
\* 6 of the request: after a parent moves a child, both machines must never
\* believe they hold it. One holder is the record's machine, or the machine
\* that runs the child, and never two.
NoTwoOwners == Cardinality(Held) <= 1
\* The child never ends up with the source stopped and nothing running
\* anywhere, with no crossing under way to carry it.
NeverStranded == run["src"] = NONE => (req \in {"taken", "moving"} \/ run["dst"] = "running")
\* The parent's withdraw is honoured: a request the parent cancelled never
\* moves the child off the source.
CancelledNeverMoves == withdrawn => holder = "src" /\ run["dst"] = NONE /\ req /= "moved"
\* Nothing acts before herdr reports the turn over.
TurnBeforeMove == req \in {"taken", "moving"} => turn = "ended"
\* The parent hears how it ended, once.
ToldOnce == Cardinality({m \in M : told[m]}) <= 1
====
