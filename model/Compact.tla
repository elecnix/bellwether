---- MODULE Compact ----
\* agent_compact: a session is asked to compact once its turn ends. The request
\* sits on a record, a daemon waits for the turn, takes the request, asks the
\* session to compact, and reports it only on a new boundary in the transcript.
\* A Claude Code session is asked by typing /compact into its own pane, so what
\* the spec judges first is what that typing may land on. A child on another
\* machine asks through its machine's relay outbox, which can deliver twice.
\*
\* The gate and the typing are one step here. A person who starts a draft
\* between the pane read and the keys is outside what Bellwether can see.
\*
\* What the spec judges:
\*   NeverTypesInATurn    nothing is typed while the session's turn runs
\*   NeverTypesOverADraft nothing is typed into a box that holds a draft
\*   AtMostOnce           one request types /compact at most once
\*   ReportedOnProof      "answered" only once the boundary is in the transcript
\*
\* Ways to get it wrong are constants, so a configuration turns each on alone:
\*   CheckStatus   the gate requires the turn to be over
\*   CheckDraft    the gate requires an empty input box
\*   Claim         the act takes the request before it types
\*   Resume        a daemon that stops mid-act leaves the request lost, not armed
\*   Proof         "answered" waits for the boundary
\*   Dedupe        the record keeps the receipt it took past the request's end
EXTENDS Naturals

CONSTANTS CheckStatus, CheckDraft, Claim, Resume, Proof, Dedupe

VARIABLES
  asked,     \* the session asked to be compacted
  outbox,    \* the far machine's relay outbox entry: "none" or "waiting"
  receipt,   \* the record keeps the receipt of the request it took
  rec,       \* the request: "none", "waiting", "acted", "answered" or "stalled"
  waiters,   \* whether a service holds a wait or an act on it
  token,     \* acts that took the request and have not typed yet
  turn,      \* the session's turn: "working" or "ended"
  draft,     \* a person has unsent text in the input box
  typed,     \* how often /compact was typed, up to 2
  boundary,  \* the transcript holds the new boundary
  inTurn,    \* history: something was typed while a turn ran
  overDraft  \* history: something was typed over a draft

vars == <<asked, outbox, receipt, rec, waiters, token, turn, draft, typed, boundary, inTurn, overDraft>>

Init == /\ asked = FALSE
        /\ outbox = "none"
        /\ receipt = FALSE
        /\ rec = "none"
        /\ waiters = 0
        /\ token = 0
        /\ turn = "working"
        /\ draft = FALSE
        /\ typed = 0
        /\ boundary = FALSE
        /\ inTurn = FALSE
        /\ overDraft = FALSE

Same == UNCHANGED <<typed, boundary, inTurn, overDraft>>
Kept == UNCHANGED token

\* ---------------- the session asks ----------------
\* A far session's request goes to the outbox first; a near one is Deliver at once.
Ask == /\ ~asked
       /\ asked' = TRUE
       /\ outbox' = "waiting"
       /\ Same /\ Kept /\ UNCHANGED <<receipt, rec, waiters, turn, draft>>

\* The parent's daemon takes the entry. The ack can be lost, which leaves it
\* there to come again. With Dedupe, the receipt kept on the record answers a
\* second delivery, though the request it made has ended.
Deliver == /\ outbox = "waiting"
           /\ IF rec = "none" \/ (~Dedupe /\ rec \in {"answered", "stalled"})
              THEN /\ rec' = "waiting" /\ waiters' = 1 /\ receipt' = Dedupe
              ELSE UNCHANGED <<rec, waiters, receipt>>
           /\ outbox' \in {"none", "waiting"}
           /\ Same /\ Kept /\ UNCHANGED <<asked, turn, draft>>

\* ---------------- the session and the person ----------------
TurnEnds == /\ turn = "working" /\ turn' = "ended"
            /\ Same /\ Kept /\ UNCHANGED <<asked, outbox, receipt, rec, waiters, draft>>
\* A message or a person starts another turn at any time.
TurnStarts == /\ turn = "ended" /\ turn' = "working"
              /\ Same /\ Kept /\ UNCHANGED <<asked, outbox, receipt, rec, waiters, draft>>
Drafts == /\ draft' = ~draft
          /\ Same /\ Kept /\ UNCHANGED <<asked, outbox, receipt, rec, waiters, turn>>

\* ---------------- the act ----------------
\* The wait ends and the act takes the request. Without Claim, a second waiter
\* acts on a request another already took.
Take == /\ waiters > 0
        /\ rec = "waiting" \/ (~Claim /\ rec = "acted")
        /\ CheckStatus => turn = "ended"
        /\ rec' = "acted"
        /\ token' = token + 1 /\ token < 2
        /\ Same /\ UNCHANGED <<asked, outbox, receipt, waiters, turn, draft>>

\* The gate reads the pane and, in the same step here, types. A gate that
\* refuses stalls the request with nothing typed.
Type == /\ rec = "acted" /\ waiters > 0 /\ token > 0 /\ typed < 2
        /\ token' = token - 1
        /\ CheckStatus => turn = "ended"
        /\ CheckDraft => ~draft
        /\ typed' = typed + 1
        /\ inTurn' = (inTurn \/ turn = "working")
        /\ overDraft' = (overDraft \/ draft)
        /\ turn' = "working"
        /\ UNCHANGED <<asked, outbox, receipt, rec, waiters, draft, boundary>>

Refuse == /\ rec = "acted" /\ token > 0
          /\ draft \/ turn = "working"
          /\ rec' = "stalled" /\ waiters' = 0 /\ token' = 0
          /\ Same /\ UNCHANGED <<asked, outbox, receipt, turn, draft>>

\* The harness finishes the compaction, or never does.
Compacts == /\ typed > 0 /\ ~boundary
            /\ boundary' = TRUE /\ turn' = "ended"
            /\ UNCHANGED <<asked, outbox, receipt, rec, waiters, token, draft, typed, inTurn, overDraft>>

Answer == /\ rec = "acted" /\ waiters > 0 /\ typed > 0
          /\ Proof => boundary
          /\ rec' = "answered" /\ waiters' = 0
          /\ Same /\ Kept /\ UNCHANGED <<asked, outbox, receipt, turn, draft>>

\* The bound passes: on the wait for the turn, or on the wait for the boundary.
Expire == /\ rec \in {"waiting", "acted"} /\ waiters > 0
          /\ rec' = "stalled" /\ waiters' = 0
          /\ Same /\ Kept /\ UNCHANGED <<asked, outbox, receipt, turn, draft>>

\* ---------------- daemons and services ----------------
\* A daemon stops; nothing waits any more.
Stop == /\ waiters > 0 /\ waiters' = 0 /\ token' = 0
        /\ Same /\ UNCHANGED <<asked, outbox, receipt, rec, turn, draft>>

\* The next service finds the request. A waiting one is armed again. One the
\* act took is stalled as lost, or, without Resume, typed again.
Arm == /\ waiters = 0
       /\ \/ rec = "waiting" /\ waiters' = 1 /\ UNCHANGED <<rec, token>>
          \/ rec = "acted" /\ IF Resume
                              THEN rec' = "stalled" /\ UNCHANGED <<waiters, token>>
                              ELSE waiters' = 1 /\ token' = 1 /\ UNCHANGED rec
       /\ Same /\ UNCHANGED <<asked, outbox, receipt, turn, draft>>

Next == \/ Ask \/ Deliver \/ TurnEnds \/ TurnStarts \/ Drafts \/ Take \/ Type \/ Refuse
        \/ Compacts \/ Answer \/ Expire \/ Stop \/ Arm

Spec == Init /\ [][Next]_vars

NeverTypesInATurn == ~inTurn
NeverTypesOverADraft == ~overDraft
AtMostOnce == typed <= 1
ReportedOnProof == rec = "answered" => boundary
====
