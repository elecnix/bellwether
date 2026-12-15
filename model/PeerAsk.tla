---- MODULE PeerAsk ----
\* A request to link (issue #836). agent_peer to a session the caller neither
\* holds nor is held by writes a request into both books and no token, and
\* tells the target once. The target accepts by calling back, which writes its
\* own side with a token, or declines. For a target on another machine, that
\* answer waits in the target machine's relay outbox, and the asker's daemon
\* writes the asker's side when it collects it. A decline stands for one window
\* on both sides, and a request without an answer lapses after the same window.
\*
\* The questions are whether a token or a message exists only after the
\* target accepted, and whether a target that declined hears nothing more from
\* the asker inside the window, even when the asker's own book lost the
\* decline.
EXTENDS Naturals

\* Far: the target runs on another machine, so its answer crosses the relay.
\* Lose: the asker's book can lose its request, as a lost file or a session
\* that reads another book would.
\* NoConsent: an ask links at once, as agent_peer did before the consent step.
\* NoTargetGate: the target's side takes a new request over a decline it keeps.
\* MaxAsks bounds the asks the asker makes.
CONSTANTS Far, Lose, NoConsent, NoTargetGate, MaxAsks

\* outA: the asker's request ("none", "waiting", "declined").
\* inB: the target's copy of it.
\* linkA, linkB: whether each book keeps the pair's token.
\* answer: the target's answer in the relay outbox, for a far target.
\* consented: the target chose to accept (a ghost, for the invariants).
\* delivered: a message from the asker reached the target's session.
\* told: how many request notices the target read.
\* toldAfterDecline: request notices the target read while its decline stood.
\* asks: how many asks the asker made.
VARIABLES outA, inB, linkA, linkB, answer, consented, delivered, told, toldAfterDecline, asks

vars == <<outA, inB, linkA, linkB, answer, consented, delivered, told, toldAfterDecline, asks>>

States == {"none", "waiting", "declined"}

Init ==
  /\ outA = "none" /\ inB = "none"
  /\ linkA = FALSE /\ linkB = FALSE
  /\ answer = "none"
  /\ consented = FALSE /\ delivered = FALSE
  /\ told = 0 /\ toldAfterDecline = 0 /\ asks = 0

\* The asker asks. Its own side refuses while a request waits or a decline stands.
\* The target's side writes the request and tells the target only when it keeps none;
\* a decline it keeps refuses the ask without telling it.
Ask ==
  /\ asks < MaxAsks
  /\ ~linkA
  /\ outA = "none"
  /\ asks' = asks + 1
  /\ IF NoConsent
       THEN /\ linkA' = TRUE /\ linkB' = TRUE
            /\ told' = told + 1
            /\ UNCHANGED <<outA, inB, answer, consented, delivered, toldAfterDecline>>
       ELSE IF inB = "declined" /\ ~NoTargetGate
         THEN UNCHANGED <<outA, inB, linkA, linkB, answer, consented, delivered, told, toldAfterDecline>>
       ELSE IF inB = "waiting"
         THEN /\ outA' = "waiting"
              /\ UNCHANGED <<inB, linkA, linkB, answer, consented, delivered, told, toldAfterDecline>>
       ELSE /\ outA' = "waiting"
            /\ inB' = "waiting"
            /\ told' = told + 1
            /\ toldAfterDecline' = IF inB = "declined" THEN toldAfterDecline + 1 ELSE toldAfterDecline
            /\ UNCHANGED <<linkA, linkB, answer, consented, delivered>>

\* The target accepts a request it keeps. Its own side gets the token. On this
\* machine the asker's side is written in the same call; for a far asker the
\* answer waits in the relay outbox.
Accept ==
  /\ inB = "waiting"
  /\ consented' = TRUE
  /\ linkB' = TRUE
  /\ inB' = "none"
  /\ IF Far
       THEN /\ answer' = "accepted"
            /\ UNCHANGED <<outA, linkA>>
       ELSE /\ linkA' = (outA = "waiting")
            /\ outA' = IF outA = "waiting" THEN "none" ELSE outA
            /\ UNCHANGED answer
  /\ UNCHANGED <<delivered, told, toldAfterDecline, asks>>

\* The target declines, and keeps the decline for the window.
Decline ==
  /\ inB = "waiting"
  /\ inB' = "declined"
  /\ IF Far
       THEN /\ answer' = "declined" /\ UNCHANGED outA
       ELSE /\ outA' = (IF outA = "none" THEN "none" ELSE "declined")
            /\ UNCHANGED answer
  /\ UNCHANGED <<linkA, linkB, consented, delivered, told, toldAfterDecline, asks>>

\* The asker's daemon collects the answer. It takes one only for a request its book keeps.
Collect ==
  /\ answer # "none"
  /\ answer' = "none"
  /\ IF outA = "none"
       THEN UNCHANGED <<outA, linkA>>
       ELSE IF answer = "accepted"
         THEN /\ linkA' = TRUE /\ outA' = "none"
         ELSE /\ outA' = "declined" /\ UNCHANGED linkA
  /\ UNCHANGED <<inB, linkB, consented, delivered, told, toldAfterDecline, asks>>

\* The asker's book loses its request, or the decline it learnt.
LoseAsk ==
  /\ Lose
  /\ outA # "none"
  /\ outA' = "none"
  /\ UNCHANGED <<inB, linkA, linkB, answer, consented, delivered, told, toldAfterDecline, asks>>

\* The window passes. Both sides counted it from the same time, so both lapse together.
Lapse ==
  /\ outA # "none" \/ inB # "none"
  /\ outA' = "none" /\ inB' = "none"
  /\ toldAfterDecline' = 0
  /\ UNCHANGED <<linkA, linkB, answer, consented, delivered, told, asks>>

\* The asker sends a message. The target's daemon takes it only when the target's book keeps the token.
Send ==
  /\ linkA
  /\ delivered' = (delivered \/ linkB)
  /\ UNCHANGED <<outA, inB, linkA, linkB, answer, consented, told, toldAfterDecline, asks>>

Next == Ask \/ Accept \/ Decline \/ Collect \/ LoseAsk \/ Lapse \/ Send

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ outA \in States /\ inB \in States
  /\ linkA \in BOOLEAN /\ linkB \in BOOLEAN
  /\ answer \in {"none", "accepted", "declined"}

\* No token exists on either side before the target accepted.
TokenAfterConsent == (linkA \/ linkB) => consented

\* No message from the asker reaches the target before it accepted.
ConsentFirst == delivered => consented

\* A target that declined hears no further request from the asker inside the window.
QuietAfterDecline == toldAfterDecline = 0

====
