---- MODULE CardGate ----
\* What a retirement does with the cards its session posted in the person's
\* inbox. An answer is delivered to the session that posted the card, so a
\* retirement that ends that session with a card still open leaves the person's
\* answer with nowhere to go: the inbox shows the card's agent as offline. The
\* retirement now asks the inbox for the session's cards and refuses while one
\* waits, naming it, and `orphan_cards` is the caller's word to leave them.
\*
\* The question is whether a card can be orphaned without that word, and
\* whether an answer the person gave can be lost in silence.
EXTENDS Naturals

\* NoGate: the code before this change, which retires without asking.
CONSTANTS NoGate

\* The card's state: none posted, open, answered but not read, or read.
VARIABLES card, retired, orphanWord, orphaned, answerLost

vars == <<card, retired, orphanWord, orphaned, answerLost>>

Init ==
  /\ card \in {"none", "open", "answered", "read"}
  /\ retired = FALSE /\ orphanWord = FALSE
  /\ orphaned = FALSE /\ answerLost = FALSE

\* The person answers an open card.
Answer == card = "open" /\ card' = "answered"
          /\ UNCHANGED <<retired, orphanWord, orphaned, answerLost>>

\* The session reads the answer it was given.
Read == card = "answered" /\ card' = "read"
        /\ UNCHANGED <<retired, orphanWord, orphaned, answerLost>>

\* The caller passes `orphan_cards` with the retirement.
OrphanWord == ~orphanWord /\ orphanWord' = TRUE
              /\ UNCHANGED <<card, retired, orphaned, answerLost>>

\* A card that still waits when the session ends: the person's answer, if any,
\* reaches nobody, and the card reads orphaned.
LeftBehind == card \in {"open", "answered"} /\ retired /\ ~orphaned
              /\ orphaned' = TRUE
              /\ answerLost' = (card = "answered")
              /\ UNCHANGED <<card, orphanWord, retired>>

\* The retirement ends the session. Without the gate it always goes ahead;
\* with it, only when no card waits, or when the caller said to leave them.
Retire == ~retired
          /\ (NoGate \/ card \in {"none", "read"} \/ orphanWord)
          /\ retired' = TRUE
          /\ UNCHANGED <<card, orphanWord, orphaned, answerLost>>

Next == Answer \/ Read \/ OrphanWord \/ Retire \/ LeftBehind

Spec == Init /\ [][Next]_vars

\* No card is orphaned unless the caller said it leaves its cards.
NoOrphanUnlessSaid == orphaned => orphanWord

\* An answer the person gave is never lost in silence: a session that retires
\* with one unread leaves it only when the caller said to.
AnswerNotLost == answerLost => orphanWord

TypeOK == /\ card \in {"none", "open", "answered", "read"}
          /\ retired \in BOOLEAN /\ orphanWord \in BOOLEAN
          /\ orphaned \in BOOLEAN /\ answerLost \in BOOLEAN
====
