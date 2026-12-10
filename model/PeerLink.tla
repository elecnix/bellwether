---- MODULE PeerLink ----
\* Linking two running sessions as peers (issue #686). One link writes two peer
\* books: the target's, on the machine that runs the target, and then the
\* caller's own. Each machine writes its own book under a lock, but nothing
\* orders two links of one pair that start at its two ends at once, one on each
\* machine. Each link first probes the target's book, which writes nothing and
\* answers the token that book keeps for the caller, then offers one token, and
\* every writer of a book keeps the smaller of the token it holds and the one it
\* is offered.
\*
\* The questions are whether two links that cross leave both books with one
\* token, whether a link of a pair that already has a token keeps it rather
\* than mint a second, and whether a pair whose far book was lost heals on the
\* next link.
EXTENDS Naturals

\* NewestWins: a writer keeps the token it is offered, not the smaller one.
\* NoProbe: a link always offers a new token instead of the one the pair has.
\* Start: "none" for a pair with no link yet, "linked" for a pair whose books
\* both keep token 3, "lost" for one whose target book was lost.
CONSTANTS NewestWins, NoProbe, Start

Sessions == {"a", "b"}
Other(s) == IF s = "a" THEN "b" ELSE "a"

\* book[s]: the token s's book keeps for the other session, 0 for none.
\* pc[s]: where the link s started stands. seen[s]: what its probe read.
\* offer[s]: the token the link chose from what it read. answer[s]: the token
\* the target's book kept after the offer. fresh[s]: the new token the link
\* would mint, distinct for the two links and below 3.
VARIABLES book, pc, seen, offer, answer, fresh

vars == <<book, pc, seen, offer, answer, fresh>>

Init ==
  /\ book = IF Start = "linked" THEN [s \in Sessions |-> 3]
            ELSE IF Start = "lost" THEN [s \in Sessions |-> IF s = "a" THEN 3 ELSE 0]
            ELSE [s \in Sessions |-> 0]
  /\ pc = [s \in Sessions |-> "idle"]
  /\ seen = [s \in Sessions |-> 0]
  /\ offer = [s \in Sessions |-> 0]
  /\ answer = [s \in Sessions |-> 0]
  /\ fresh \in {f \in [Sessions -> {1, 2}] : f["a"] # f["b"]}

\* The token a book keeps when it is offered one.
Keep(kept, offered) == IF ~NewestWins /\ kept # 0 /\ kept < offered THEN kept ELSE offered

Min2(x, y) == IF x < y THEN x ELSE y

\* What a link offers: the token the pair has, the smaller of two, else a new one.
Offer(s) ==
  IF NoProbe THEN fresh[s]
  ELSE IF book[s] # 0 /\ seen[s] # 0 THEN Min2(book[s], seen[s])
  ELSE IF book[s] # 0 THEN book[s]
  ELSE IF seen[s] # 0 THEN seen[s]
  ELSE fresh[s]

\* The probe reads the target's book and writes nothing.
Probe(s) ==
  /\ pc[s] = "idle"
  /\ seen' = [seen EXCEPT ![s] = book[Other(s)]]
  /\ pc' = [pc EXCEPT ![s] = "probed"]
  /\ UNCHANGED <<book, offer, answer, fresh>>

\* A pair whose two books already agree is told so, and nothing is written.
Already(s) ==
  /\ pc[s] = "probed"
  /\ ~NoProbe
  /\ book[s] # 0 /\ book[s] = seen[s]
  /\ pc' = [pc EXCEPT ![s] = "done"]
  /\ UNCHANGED <<book, seen, offer, answer, fresh>>

\* The link reads its own book and chooses the token to offer. Another link can write that book before the offer lands.
Choose(s) ==
  /\ pc[s] = "probed"
  /\ ~(~NoProbe /\ book[s] # 0 /\ book[s] = seen[s])
  /\ offer' = [offer EXCEPT ![s] = Offer(s)]
  /\ pc' = [pc EXCEPT ![s] = "chosen"]
  /\ UNCHANGED <<book, seen, answer, fresh>>

\* The target's machine writes its book with the token offered, and answers the one it kept.
Ask(s) ==
  /\ pc[s] = "chosen"
  /\ LET kept == Keep(book[Other(s)], offer[s]) IN
       /\ book' = [book EXCEPT ![Other(s)] = kept]
       /\ answer' = [answer EXCEPT ![s] = kept]
  /\ pc' = [pc EXCEPT ![s] = "asked"]
  /\ UNCHANGED <<seen, offer, fresh>>

\* The caller writes its own book last, from the answer.
Own(s) ==
  /\ pc[s] = "asked"
  /\ book' = [book EXCEPT ![s] = Keep(book[s], answer[s])]
  /\ pc' = [pc EXCEPT ![s] = "done"]
  /\ UNCHANGED <<seen, offer, answer, fresh>>

Next == \E s \in Sessions : Probe(s) \/ Already(s) \/ Choose(s) \/ Ask(s) \/ Own(s)

Spec == Init /\ [][Next]_vars

Done == \A s \in Sessions : pc[s] = "done"

\* Once both links end, both books keep one token, so a message either way passes the target's check.
Agree == Done => book["a"] = book["b"]

\* A pair that already had a token keeps it: no link mints a second.
KeepsToken == Start = "linked" => \A s \in Sessions : book[s] = 3

\* A pair whose target book was lost gets the caller's token back, so the caller's book stays right.
Heals == (Start = "lost" /\ Done) => (book["a"] = 3 /\ book["b"] = 3)

====
