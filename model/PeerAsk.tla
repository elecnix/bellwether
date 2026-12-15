---- MODULE PeerAsk ----
\* A request to link (issue #836). agent_peer to a session the caller neither
\* holds nor is held by writes a request into both books and no token, and
\* tells the target once. Either session of the pair can ask, so two requests
\* can cross. A call back from the target accepts. On one machine the call
\* writes both sides; for an asker on another machine the target writes its
\* own side and the answer waits in its machine's relay outbox until the
\* asker's daemon collects it. A decline stands for one window on both sides.
\*
\* An ask has three steps. The asker reserves its own side under its book's
\* lock, the target's machine writes the request or answers that one waits,
\* and the reply returns. A reply can be lost after the target's side was
\* written, as a relay answer can, and the reservation stays. Each answer
\* names the request it answers, by the time the asker asked, and only that
\* request takes it.
\*
\* The questions are whether a token or a message exists only after both
\* sessions agreed, whether both books agree once no answer is in flight, and
\* whether a target that declined hears nothing more inside the window.
EXTENDS Naturals

\* Far: the two sessions run on different machines, so an answer crosses the relay.
\* Lose: the asker's book can lose its request, as a lost file would.
\* NoConsent: an ask links at once, as agent_peer did before the consent step.
\* NoTargetGate: the target's side takes a new request over a decline it keeps.
\* NoReserve: the asker writes its side only from the reply, and only for a first request.
\* AnyRequest: an answer applies to whichever request the asker's book keeps, not the one it names.
\* MaxAsks bounds the asks each session makes.
CONSTANTS Far, Lose, NoConsent, NoTargetGate, NoReserve, AnyRequest, MaxAsks

S == {"a", "b"}
Other(s) == IF s = "a" THEN "b" ELSE "a"

\* out[s]: s's own request to the other: "none", "waiting", "declined", or
\* "lapsed", which the book keeps through the grace so a late answer finds it.
\* gen[s]: which of s's requests out[s] is, counted by asks[s].
\* in[s], inGen[s]: the request s keeps from the other, and which one it is.
\* link[s]: whether s's book keeps the pair's token.
\* answers[s]: the other's answers to s's requests in the relay outbox, each a
\* record of its kind and the request it answers. Any one can be collected next.
\* agreed[s]: s asked for the link or accepted it (a ghost, for the invariants).
\* delivered[s]: a message from s reached the other's session.
\* toldAfterDecline[s]: request notices s read while its decline stood.
\* pc[s]: where s's ask stands. asks[s]: how many asks s made.
VARIABLES out, gen, in, inGen, link, answers, agreed, delivered, toldAfterDecline, pc, asks

vars == <<out, gen, in, inGen, link, answers, agreed, delivered, toldAfterDecline, pc, asks>>

Init ==
  /\ out = [s \in S |-> "none"] /\ gen = [s \in S |-> 0]
  /\ in = [s \in S |-> "none"] /\ inGen = [s \in S |-> 0]
  /\ link = [s \in S |-> FALSE]
  /\ answers = [s \in S |-> {}]
  /\ agreed = [s \in S |-> FALSE] /\ delivered = [s \in S |-> FALSE]
  /\ toldAfterDecline = [s \in S |-> 0]
  /\ pc = [s \in S |-> "idle"] /\ asks = [s \in S |-> 0]

\* Both books keep the token, and neither keeps a request.
LinkBoth ==
  /\ link' = [s \in S |-> TRUE]
  /\ out' = [s \in S |-> "none"] /\ in' = [s \in S |-> "none"]

\* Step 1: the asker checks its own book and reserves its side, under the lock.
Reserve(s) ==
  /\ pc[s] = "idle" /\ asks[s] < MaxAsks /\ ~link[s]
  /\ out[s] \in {"none", "lapsed"}
  /\ asks' = [asks EXCEPT ![s] = @ + 1]
  /\ gen' = [gen EXCEPT ![s] = asks[s] + 1]
  /\ agreed' = [agreed EXCEPT ![s] = TRUE]
  /\ out' = IF NoReserve THEN out ELSE [out EXCEPT ![s] = "waiting"]
  /\ pc' = [pc EXCEPT ![s] = "sent"]
  /\ UNCHANGED <<in, inGen, link, answers, delivered, toldAfterDecline>>

\* Step 2: the target's machine takes the ask. A target that asked first, or that
\* already keeps the link, consents, so both books get the token in this call.
\* Otherwise it writes the request and tells the target once, refuses over a
\* decline it keeps, or says one waits.
Arrive(s) ==
  /\ pc[s] = "sent"
  /\ LET t == Other(s) IN
     IF NoConsent \/ out[t] = "waiting" \/ link[t]
       THEN /\ LinkBoth
            /\ pc' = [pc EXCEPT ![s] = "idle"]
            /\ UNCHANGED <<gen, inGen, answers, agreed, delivered, toldAfterDecline, asks>>
     ELSE IF in[t] = "declined" /\ ~NoTargetGate
       THEN \* Refused: the asker takes its reservation back.
            /\ out' = [out EXCEPT ![s] = "none"]
            /\ pc' = [pc EXCEPT ![s] = "idle"]
            /\ UNCHANGED <<gen, in, inGen, link, answers, agreed, delivered, toldAfterDecline, asks>>
     ELSE IF in[t] = "waiting"
       THEN \* The asker's side now names the request the target keeps.
            /\ gen' = [gen EXCEPT ![s] = inGen[t]]
            /\ pc' = [pc EXCEPT ![s] = "again"]
            /\ UNCHANGED <<out, in, inGen, link, answers, agreed, delivered, toldAfterDecline, asks>>
     ELSE /\ in' = [in EXCEPT ![t] = "waiting"]
          /\ inGen' = [inGen EXCEPT ![t] = gen[s]]
          /\ toldAfterDecline' = IF in[t] = "declined" THEN [toldAfterDecline EXCEPT ![t] = @ + 1] ELSE toldAfterDecline
          /\ pc' = [pc EXCEPT ![s] = "first"]
          /\ UNCHANGED <<out, gen, link, answers, agreed, delivered, asks>>

\* Step 3: the reply returns and the asker writes its side.
Reply(s) ==
  /\ pc[s] \in {"first", "again"}
  /\ out' = IF NoReserve /\ pc[s] = "again" THEN out ELSE [out EXCEPT ![s] = "waiting"]
  /\ pc' = [pc EXCEPT ![s] = "idle"]
  /\ UNCHANGED <<gen, in, inGen, link, answers, agreed, delivered, toldAfterDecline, asks>>

\* The reply is lost after the target's side was written. The reservation stays.
LoseReply(s) ==
  /\ pc[s] \in {"first", "again"}
  /\ pc' = [pc EXCEPT ![s] = "idle"]
  /\ UNCHANGED <<out, gen, in, inGen, link, answers, agreed, delivered, toldAfterDecline, asks>>

\* The target accepts the request it keeps. On one machine its call reaches the
\* asker's book, which links when the asker's request waits; for a far asker it
\* writes its own side and leaves the answer in its relay outbox.
Accept(t) ==
  /\ pc[t] = "idle"
  /\ in[t] = "waiting"
  /\ LET s == Other(t) IN
     /\ agreed' = [agreed EXCEPT ![t] = TRUE]
     /\ IF Far
          THEN /\ link' = [link EXCEPT ![t] = TRUE]
               /\ in' = [in EXCEPT ![t] = "none"]
               /\ out' = [out EXCEPT ![t] = "none"]
               /\ answers' = [answers EXCEPT ![s] = @ \cup {[kind |-> "accepted", gen |-> inGen[t]]}]
               /\ UNCHANGED inGen
          ELSE IF out[s] = "waiting"
            THEN /\ LinkBoth /\ UNCHANGED <<answers, inGen>>
            ELSE \* The asker's side lost its request: the call becomes a request the other way.
                 /\ in' = [in EXCEPT ![t] = "none", ![s] = "waiting"]
                 /\ inGen' = [inGen EXCEPT ![s] = 0]
                 /\ out' = [out EXCEPT ![t] = "waiting"]
                 /\ UNCHANGED <<link, answers>>
  /\ UNCHANGED <<gen, delivered, toldAfterDecline, pc, asks>>

\* The target declines, and keeps the decline for the window.
Decline(t) ==
  /\ pc[t] = "idle"
  /\ in[t] = "waiting"
  /\ LET s == Other(t) IN
     /\ in' = [in EXCEPT ![t] = "declined"]
     /\ IF Far
          THEN /\ answers' = [answers EXCEPT ![s] = @ \cup {[kind |-> "declined", gen |-> inGen[t]]}]
               /\ UNCHANGED out
          ELSE /\ out' = (IF out[s] = "none" THEN out ELSE [out EXCEPT ![s] = "declined"])
               /\ UNCHANGED answers
  /\ UNCHANGED <<gen, inGen, link, agreed, delivered, toldAfterDecline, pc, asks>>

\* The asker's daemon collects one answer. It takes it only for the request it
\* names, while the asker's book keeps that request; any other answer goes.
Collect(s) ==
  \E a \in answers[s] :
    /\ answers' = [answers EXCEPT ![s] = @ \ {a}]
    /\ IF out[s] \in {"waiting", "lapsed", "declined"} /\ (AnyRequest \/ gen[s] = a.gen)
         THEN IF a.kind = "accepted"
                THEN /\ link' = [link EXCEPT ![s] = TRUE]
                     /\ out' = [out EXCEPT ![s] = "none"]
                ELSE /\ out' = [out EXCEPT ![s] = "declined"] /\ UNCHANGED link
         ELSE UNCHANGED <<out, link>>
    /\ UNCHANGED <<gen, in, inGen, agreed, delivered, toldAfterDecline, pc, asks>>

\* The asker's book loses its request, or the decline it learnt.
LoseAsk(s) ==
  /\ Lose
  /\ out[s] # "none"
  /\ out' = [out EXCEPT ![s] = "none"]
  /\ UNCHANGED <<gen, in, inGen, link, answers, agreed, delivered, toldAfterDecline, pc, asks>>

\* The window passes. Both sides counted it from the same time, so both lapse
\* together: the target's copy and a decline go, and a waiting request on the
\* asker's book stays as lapsed through the grace, while an answer may still
\* arrive (PEER_ASK_GRACE_MS, and wanted() keeps the relay link open). No ask
\* is in flight when it passes: a round trip takes seconds, and the copy a
\* target writes keeps the asker's time, so it would lapse at once.
Lapse ==
  /\ \A s \in S : pc[s] = "idle"
  /\ \E s \in S : out[s] \in {"waiting", "declined"} \/ in[s] # "none"
  /\ out' = [s \in S |-> IF out[s] = "waiting" THEN "lapsed" ELSE IF out[s] = "declined" THEN "none" ELSE out[s]]
  /\ in' = [s \in S |-> "none"]
  /\ toldAfterDecline' = [s \in S |-> 0]
  /\ UNCHANGED <<gen, inGen, link, answers, agreed, delivered, pc, asks>>

\* The grace passes, and the asker's book drops a lapsed request. The model takes
\* the grace to outlast any answer and any ask in flight.
Prune(s) ==
  /\ out[s] = "lapsed" /\ answers[s] = {} /\ pc[s] = "idle"
  /\ out' = [out EXCEPT ![s] = "none"]
  /\ UNCHANGED <<gen, in, inGen, link, answers, agreed, delivered, toldAfterDecline, pc, asks>>

\* A session sends a message. The other's daemon takes it only when the other's book keeps the token.
Send(s) ==
  /\ link[s]
  /\ delivered' = [delivered EXCEPT ![s] = @ \/ link[Other(s)]]
  /\ UNCHANGED <<out, gen, in, inGen, link, answers, agreed, toldAfterDecline, pc, asks>>

Next == \/ Lapse
        \/ \E s \in S : Reserve(s) \/ Arrive(s) \/ Reply(s) \/ LoseReply(s) \/ Accept(s) \/ Decline(s) \/ Collect(s) \/ LoseAsk(s) \/ Prune(s) \/ Send(s)

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ \A s \in S : out[s] \in {"none", "waiting", "declined", "lapsed"} /\ in[s] \in {"none", "waiting", "declined"}
  /\ \A s \in S : link[s] \in BOOLEAN /\ gen[s] \in 0..MaxAsks /\ inGen[s] \in 0..MaxAsks

\* No token exists on either side before both sessions agreed to the link.
TokenAfterConsent == (\E s \in S : link[s]) => \A s \in S : agreed[s]

\* No message reaches a session before both agreed.
ConsentFirst == (\E s \in S : delivered[s]) => \A s \in S : agreed[s]

\* Once no ask and no answer is in flight, both books agree on whether the pair is linked.
Agree == (\A s \in S : answers[s] = {} /\ pc[s] = "idle") => link["a"] = link["b"]

\* A session that declined hears no further request inside the window.
QuietAfterDecline == \A s \in S : toldAfterDecline[s] = 0

====
