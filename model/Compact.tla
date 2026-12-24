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
\* The act on a far child runs on its machine, and the relay can lose its answer
\* (LoseAnswer) or the parent's daemon can stop (Stop) while that act goes on,
\* so it can still type and compact after the request ended here. A far act that
\* typed and saw no boundary in its bound says so in its answer (FarExpire). A
\* far machine of an older release (Older) sends its reason alone, for that and
\* for a refusal alike, so the parent cannot tell the two apart.
\*
\* What the spec judges:
\*   NeverTypesInATurn    nothing is typed while the session's turn runs
\*   NeverTypesOverADraft nothing is typed into a box that holds a draft
\*   AtMostOnce           one request types /compact at most once
\*   ReportedOnProof      "answered" only once the boundary is in the transcript
\*   NotRunOnProof        "stalled", told as not run, only when nothing was typed
\*                        and nothing can type any more
\*
\* Ways to get it wrong are constants, so a configuration turns each on alone:
\*   CheckStatus   the gate requires the turn to be over
\*   CheckDraft    the gate requires an empty input box
\*   Claim         the act takes the request before it types
\*   Resume        a daemon that stops mid-act leaves the request lost, not armed
\*   Proof         "answered" waits for the boundary
\*   Dedupe        the record keeps the receipt it took past the request's end
\*   Unknown       an act that ends with no proof either way is told as unknown
\*   Unconfirmed   an answer that does not say which it was is told as unknown
\* Older is no fault: it is a far machine whose release predates the outcome.
EXTENDS Naturals

CONSTANTS CheckStatus, CheckDraft, Claim, Resume, Proof, Dedupe, Unknown, Older, Unconfirmed

VARIABLES
  asked,     \* the session asked to be compacted
  outbox,    \* the far machine's relay outbox entry: "none" or "waiting"
  receipt,   \* the record keeps the receipt of the request it took
  rec,       \* the request: "none", "waiting", "acted", "answered", "stalled"
             \* (told as not run) or "unknown"
  waiters,   \* whether a service holds a wait or an act on it
  adrift,    \* a far act goes on though nothing here waits for its answer
  token,     \* acts that took the request and have not typed yet
  turn,      \* the session's turn: "working" or "ended"
  draft,     \* a person has unsent text in the input box
  typed,     \* how often /compact was typed, up to 2
  boundary,  \* the transcript holds the new boundary
  inTurn,    \* history: something was typed while a turn ran
  overDraft  \* history: something was typed over a draft

vars == <<asked, outbox, receipt, rec, waiters, adrift, token, turn, draft, typed, boundary, inTurn, overDraft>>

Init == /\ asked = FALSE
        /\ outbox = "none"
        /\ receipt = FALSE
        /\ rec = "none"
        /\ waiters = 0
        /\ adrift = FALSE
        /\ token = 0
        /\ turn = "working"
        /\ draft = FALSE
        /\ typed = 0
        /\ boundary = FALSE
        /\ inTurn = FALSE
        /\ overDraft = FALSE

Same == UNCHANGED <<typed, boundary, inTurn, overDraft>>
Kept == UNCHANGED <<token, adrift>>

\* How a request ends when the session may have been asked and no proof came.
NoProof == IF Unknown THEN "unknown" ELSE "stalled"

\* How a request ends on an answer from an older far machine, which gives a reason and no outcome.
NoOutcome == IF Unconfirmed THEN "unknown" ELSE "stalled"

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
           /\ IF rec = "none" \/ (~Dedupe /\ rec \in {"answered", "stalled", "unknown"})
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
        /\ Same /\ UNCHANGED <<adrift, asked, outbox, receipt, waiters, turn, draft>>

\* The gate reads the pane and, in the same step here, types. A gate that
\* refuses stalls the request with nothing typed.
Type == /\ (rec = "acted" /\ waiters > 0) \/ adrift
        /\ token > 0 /\ typed < 2
        /\ token' = token - 1
        /\ CheckStatus => turn = "ended"
        /\ CheckDraft => ~draft
        /\ typed' = typed + 1
        /\ inTurn' = (inTurn \/ turn = "working")
        /\ overDraft' = (overDraft \/ draft)
        /\ turn' = "working"
        /\ UNCHANGED <<adrift, asked, outbox, receipt, rec, waiters, draft, boundary>>

\* A refusal of an act adrift reaches nobody, so the request stays as it ended.
Refuse == /\ token > 0 /\ (~Older \/ adrift)
          /\ draft \/ turn = "working"
          /\ \/ rec = "acted" /\ waiters > 0 /\ rec' = "stalled" /\ waiters' = 0
             \/ adrift /\ waiters = 0 /\ UNCHANGED <<rec, waiters>>
          /\ token' = 0
          /\ Same /\ UNCHANGED <<adrift, asked, outbox, receipt, turn, draft>>

\* The gate of an older far machine refuses, and its answer does not say that nothing was typed.
OlderRefuse == /\ Older /\ token > 0
               /\ draft \/ turn = "working"
               /\ rec = "acted" /\ waiters > 0 /\ rec' = NoOutcome /\ waiters' = 0
               /\ token' = 0
               /\ Same /\ UNCHANGED <<adrift, asked, outbox, receipt, turn, draft>>

\* The harness finishes the compaction, or never does.
Compacts == /\ typed > 0 /\ ~boundary
            /\ boundary' = TRUE /\ turn' = "ended"
            /\ UNCHANGED <<asked, outbox, receipt, rec, waiters, adrift, token, draft, typed, inTurn, overDraft>>

Answer == /\ rec = "acted" /\ waiters > 0 /\ typed > 0
          /\ Proof => boundary
          /\ rec' = "answered" /\ waiters' = 0
          /\ Same /\ Kept /\ UNCHANGED <<asked, outbox, receipt, turn, draft>>

\* The bound passes on the wait for the turn, with nothing typed, or on the wait
\* for the boundary, with /compact typed.
Expire == /\ waiters > 0
          /\ \/ rec = "waiting" /\ rec' = "stalled"
             \/ rec = "acted" /\ typed > 0 /\ rec' = NoProof
          /\ waiters' = 0
          /\ Same /\ Kept /\ UNCHANGED <<asked, outbox, receipt, turn, draft>>

\* The bound passes on a far machine that typed, and its answer comes back.
FarExpire == /\ rec = "acted" /\ waiters > 0 /\ typed > 0
             /\ rec' = (IF Older THEN NoOutcome ELSE NoProof) /\ waiters' = 0
             /\ Same /\ Kept /\ UNCHANGED <<asked, outbox, receipt, turn, draft>>

\* The relay to a far machine loses the answer. The act there goes on.
LoseAnswer == /\ rec = "acted" /\ waiters > 0
              /\ rec' = NoProof /\ waiters' = 0 /\ adrift' = TRUE
              /\ Same /\ UNCHANGED <<token, asked, outbox, receipt, turn, draft>>

\* ---------------- daemons and services ----------------
\* A daemon stops; nothing here waits any more. An act it ran itself stops with
\* it, and one on a far machine goes on.
Stop == /\ waiters > 0 /\ waiters' = 0
        /\ \/ token' = 0 /\ UNCHANGED adrift
           \/ rec = "acted" /\ adrift' = TRUE /\ UNCHANGED token
        /\ Same /\ UNCHANGED <<asked, outbox, receipt, rec, turn, draft>>

\* The next service finds the request. A waiting one is armed again. One the
\* act took ends as lost, its result unknown, or, without Resume, typed again.
Arm == /\ waiters = 0
       /\ \/ rec = "waiting" /\ waiters' = 1 /\ UNCHANGED <<rec, token>>
          \/ rec = "acted" /\ IF Resume
                              THEN rec' = NoProof /\ UNCHANGED <<waiters, token>>
                              ELSE waiters' = 1 /\ token' = 1 /\ UNCHANGED rec
       /\ Same /\ UNCHANGED <<adrift, asked, outbox, receipt, turn, draft>>

Next == \/ Ask \/ Deliver \/ TurnEnds \/ TurnStarts \/ Drafts \/ Take \/ Type \/ Refuse \/ OlderRefuse
        \/ Compacts \/ Answer \/ Expire \/ FarExpire \/ LoseAnswer \/ Stop \/ Arm

Spec == Init /\ [][Next]_vars

NeverTypesInATurn == ~inTurn
NeverTypesOverADraft == ~overDraft
AtMostOnce == typed <= 1
ReportedOnProof == rec = "answered" => boundary
NotRunOnProof == rec = "stalled" => typed = 0 /\ ~(adrift /\ token > 0)
====
