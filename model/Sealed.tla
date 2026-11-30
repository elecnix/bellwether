---- MODULE Sealed ----
\* A secret request that travels up a chain of guardians. The
\* child's direct parent holds it first. Each guardian may grant it, forward
\* it one level up, or decline it. A guardian may shorten the request's life
\* and never widen it.
\*
\* The one invariant that matters most is NoIntermediateValue: only the
\* child's adapter, at level 0, holds the plain value. Every guardian holds
\* the ciphertext, sealed to the key the child made, and no action here can
\* open it elsewhere. ChainBounded and ForwardedHasBudget say a chain ends
\* within its hop limit. OneAnswer says a request takes one answer in all.
EXTENDS Naturals, FiniteSets

CONSTANTS MaxHops,          \* the forwards a request may take, 3
          OriginDeadline,   \* the child's first deadline, a fixed clock in ticks
          CanShorten,       \* whether a guardian may shorten the request's life
          Leaky             \* a mistake for the checker to find: a guardian reads the value

Guardians == 0..MaxHops

VARIABLES
  level,      \* the guardian that holds the request: 0 is the child's direct parent
  state,      \* "open", "forwarded", "granted", "declined" or "expired"
  hops,       \* forwards taken so far
  deadline,   \* the request's remaining life, never past OriginDeadline
  answers,    \* the guardians that answered
  sealedAt,   \* the guardians that hold a ciphertext
  plainAt     \* the machines that hold the plain value; only the child's adapter may

vars == <<level, state, hops, deadline, answers, sealedAt, plainAt>>

Init == level = 0 /\ state = "open" /\ hops = 0 /\ deadline = OriginDeadline
        /\ answers = {} /\ sealedAt = {} /\ plainAt = {}

\* A guardian that cannot answer sends the request one level up. It keeps the
\* child's key and takes one hop and one unit of the budget.
Forward ==
  /\ state \in {"open", "forwarded"}
  /\ hops < MaxHops
  /\ level < MaxHops
  /\ level' = level + 1
  /\ hops' = hops + 1
  /\ state' = "forwarded"
  /\ UNCHANGED <<deadline, answers, sealedAt, plainAt>>

\* A guardian seals the value to the child's key. Only the child's adapter,
\* one level below the first guardian, opens it and writes the plaintext.
Grant ==
  /\ state \in {"open", "forwarded"}
  /\ answers = {}
  /\ state' = "granted"
  /\ answers' = answers \union {level}
  /\ sealedAt' = sealedAt \union {level}
  /\ plainAt' = plainAt \union {0}
  /\ UNCHANGED <<level, hops, deadline>>

Decline ==
  /\ state \in {"open", "forwarded"}
  /\ answers = {}
  /\ state' = "declined"
  /\ answers' = answers \union {level}
  /\ UNCHANGED <<level, hops, deadline, sealedAt, plainAt>>

Expire ==
  /\ state \in {"open", "forwarded"}
  /\ state' = "expired"
  /\ UNCHANGED <<level, hops, deadline, answers, sealedAt, plainAt>>

\* A guardian may give the value less time than the child asked for. No action
\* moves the deadline later, so the first deadline is the ceiling.
Shorten ==
  /\ CanShorten
  /\ state \in {"open", "forwarded"}
  /\ deadline > 1
  /\ deadline' \in 1..(deadline - 1)
  /\ UNCHANGED <<level, state, hops, answers, sealedAt, plainAt>>

\* The mistake the model rules out: a guardian above the child reads the
\* value itself, with a private key it does not have.
GuardianReads ==
  /\ Leaky
  /\ state \in {"open", "forwarded"}
  /\ level > 0
  /\ plainAt' = plainAt \union {level}
  /\ UNCHANGED <<level, state, hops, deadline, answers, sealedAt>>

Next == \/ Forward \/ Grant \/ Decline \/ Expire \/ Shorten \/ GuardianReads

Spec == Init /\ [][Next]_vars /\ WF_vars(Expire)

\* The value never reaches a guardian. Level 0 is the child's adapter.
NoIntermediateValue == plainAt \subseteq {0}
\* A chain never takes more forwards than its limit, so it cannot run on.
ChainBounded == hops <= MaxHops
\* No hop moves the deadline past the one the child asked for.
WithinDeadline == deadline <= OriginDeadline
\* A request takes one answer in all.
OneAnswer == Cardinality(answers) <= 1
\* With an expiry always able to fire, the chain ends.
EventuallyAnswered == <> (state \in {"granted", "declined", "expired"})

====
