---- MODULE FarSelfRestart ----
\* A child on another machine restarts itself through its parent's daemon
\* (issue #880). The daemon on the child's machine holds no registry, only a
\* relay record, so the request waits in its relay outbox as a relay report
\* that names `restart`. The parent's daemon records it on the child's record,
\* waits for the turn to end on the child's machine, and then sends the
\* relay-restart it already sends for a parent's own agent_restart.
\*
\* What the spec judges:
\*   OneRestart          one request never runs two restarts, though its ack
\*                       is lost and the same entry arrives again
\*   RestartWaitsTurn    nothing runs before herdr reports the turn over
\*   NeverLost           a request in the outbox is on the record, or still waits
\*   AnsweredRan         the record says answered only after a restart ran
\*
\* Two ways to get it wrong are constants, so a configuration turns each on
\* alone:
\*   Dedupe        the parent's record keeps the receipt it took, so a second
\*                 delivery of the same request is answered and records nothing
\*   WaitForTurn   the act waits for herdr to report the child's turn over
EXTENDS Naturals

CONSTANTS Dedupe,
          WaitForTurn

VARIABLES
  outbox,    \* the child machine's relay outbox entry for the request: "none" or "waiting"
  relay,     \* the relay connection to the parent's machine: "up" or "down"
  parent,    \* the parent's daemon, with the service of the parent's session: "up" or "down"
  waiter,    \* the parent's service holds a wait on the request
  rec,       \* the request on the parent's record: "none", "waiting", "acted", "answered" or "stalled"
  receipt,   \* the receipt of the request the parent's record took, or "none"
  restarts,  \* how many restarts ran on the child's machine
  turn,      \* the child's turn: "working" or "ended"
  asked      \* the child has asked to restart itself

vars == <<outbox, relay, parent, waiter, rec, receipt, restarts, turn, asked>>

Init == /\ outbox = "none"
        /\ relay = "up"
        /\ parent = "up"
        /\ waiter = FALSE
        /\ rec = "none"
        /\ receipt = "none"
        /\ restarts = 0
        /\ turn = "working"
        /\ asked = FALSE

\* ---------------- the child asks ----------------
\* The child's call answers at once with the request saved, whatever the relay and the parent daemon say.
Ask == /\ outbox = "none"
       /\ rec = "none"
       /\ outbox' = "waiting"
       /\ asked' = TRUE
       /\ UNCHANGED <<relay, parent, waiter, rec, receipt, restarts, turn>>

RelayDrop == /\ relay = "up" /\ relay' = "down"
             /\ UNCHANGED <<outbox, parent, waiter, rec, receipt, restarts, turn, asked>>
RelayUp == /\ relay = "down" /\ relay' = "up"
           /\ UNCHANGED <<outbox, parent, waiter, rec, receipt, restarts, turn, asked>>

\* ---------------- the parent's daemon collects the entry ----------------
\* The first delivery records the request: waiting on the child's pane, with its receipt, and the
\* service of the parent's session starts the wait. The ack either reaches the child's machine or
\* is lost with the connection, which leaves the entry in the outbox.
Deliver == /\ outbox = "waiting"
           /\ relay = "up"
           /\ parent = "up"
           /\ rec = "none"
           /\ rec' = "waiting"
           /\ receipt' = "r1"
           /\ waiter' = TRUE
           /\ outbox' \in {"none", "waiting"}
           /\ UNCHANGED <<relay, parent, restarts, turn, asked>>

\* A second delivery of the same receipt. With Dedupe the record answers it from what it holds and
\* changes nothing. Without Dedupe, an entry delivered again after the restart ran records a new
\* request, and a second restart follows.
AgainDelivered == /\ outbox = "waiting"
                  /\ relay = "up"
                  /\ parent = "up"
                  /\ rec /= "none"
                  /\ (IF ~Dedupe /\ rec = "answered"
                      THEN /\ rec' = "waiting" /\ waiter' = TRUE
                           /\ UNCHANGED receipt
                      ELSE /\ rec' = rec /\ waiter' = waiter
                           /\ UNCHANGED receipt)
                  /\ outbox' = "none"
                  /\ UNCHANGED <<relay, parent, restarts, turn, asked>>

\* ---------------- the parent's daemon stops, and the next one starts ----------------
\* A daemon that stops mid-wait leaves the request waiting for the next service, which arms it again.
\* A daemon that stops mid-act leaves the request in acted, and the next daemon ends it as lost:
\* nothing closes twice, and the record says so.
ParentDown == /\ parent = "up"
              /\ parent' = "down"
              /\ waiter' = FALSE
              /\ (IF rec = "acted" THEN rec' = "stalled" ELSE rec' = rec)
              /\ UNCHANGED <<outbox, relay, receipt, restarts, turn, asked>>
ParentUp == /\ parent = "down"
            /\ parent' = "up"
            /\ waiter' = (rec = "waiting")
            /\ rec' = rec
            /\ UNCHANGED <<outbox, relay, receipt, restarts, turn, asked>>

\* ---------------- the turn ends, and the act runs ----------------
TurnEnds == /\ turn = "working"
            /\ turn' = "ended"
            /\ UNCHANGED <<outbox, relay, parent, waiter, rec, receipt, restarts, asked>>

\* The wait ends with the turn over (or, with WaitForTurn off, on the bound alone) and the act takes
\* the request. The turn check reads the record when the wait ends.
Take == /\ rec = "waiting"
        /\ waiter
        /\ parent = "up"
        /\ relay = "up"
        /\ (WaitForTurn => turn = "ended")
        /\ rec' = "acted"
        /\ UNCHANGED <<outbox, relay, parent, waiter, receipt, restarts, turn, asked>>

\* The relay went down before the act took the request: the act is refused and nothing closes.
RefusedRelay == /\ rec = "waiting"
                /\ waiter
                /\ parent = "up"
                /\ relay = "down"
                /\ rec' = "stalled"
                /\ waiter' = FALSE
                /\ UNCHANGED <<outbox, relay, parent, receipt, restarts, turn, asked>>

\* The wait ran out with the turn still running, or the far machine refused the restart.
Expire == /\ rec = "waiting"
          /\ waiter
          /\ rec' = "stalled"
          /\ waiter' = FALSE
          /\ UNCHANGED <<outbox, relay, parent, receipt, restarts, turn, asked>>
RefusedFar == /\ rec = "acted"
              /\ parent = "up"
              /\ rec' = "stalled"
              /\ waiter' = FALSE
              /\ UNCHANGED <<outbox, relay, parent, receipt, restarts, turn, asked>>

\* The far daemon restarted the child on the same session and the answer reached the parent's record.
Run == /\ rec = "acted"
       /\ parent = "up"
       /\ relay = "up"
       /\ restarts' = restarts + 1
       /\ rec' = "answered"
       /\ waiter' = FALSE
       /\ UNCHANGED <<outbox, relay, parent, receipt, turn, asked>>

Next == Ask \/ RelayDrop \/ RelayUp \/ Deliver \/ AgainDelivered \/ ParentDown \/ ParentUp
        \/ TurnEnds \/ Take \/ RefusedRelay \/ Expire \/ RefusedFar \/ Run
Spec == Init /\ [][Next]_vars

\* ---- Invariants ----
\* One request never runs two restarts, though its ack is lost and the entry is delivered again.
OneRestart == restarts <= 1
\* Nothing restarts the child before herdr reports its turn over.
RestartWaitsTurn == restarts > 0 => turn = "ended"
\* A request is never lost: once asked, it waits in the outbox or is on the parent's record.
NeverLost == asked => (outbox = "waiting" \/ rec /= "none" \/ receipt = "r1")
\* The record says answered only after the restart ran, and that run is on the record.
AnsweredRan == rec = "answered" => restarts = 1
====
