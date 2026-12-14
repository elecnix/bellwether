---------------------------- MODULE HerdrLink ----------------------------
(***************************************************************************)
(* Where one holder's children live on one machine (issue #504). herdr     *)
(* pane ids repeat across sessions, so everything Bellwether keys by host  *)
(* stays right only while the holder's live children there name one herdr *)
(* session. The default a new spawn takes with no live child there moves   *)
(* on its own: a hello from a pane in another session on this machine, or *)
(* a person's `bellwether machine herdr` on a far one. A spawn takes the   *)
(* session of the live children, and the default only when none is live.  *)
(*                                                                         *)
(* SpawnReadsDefault is a spawn that takes the default while a child lives *)
(* elsewhere: the hello's socket, or the far file read again.              *)
(***************************************************************************)
EXTENDS FiniteSets, Naturals

CONSTANTS Sessions, Children, SpawnReadsDefault

None == "none"

VARIABLES default, live

vars == <<default, live>>

TypeOK ==
    /\ default \in Sessions
    /\ live \in [Children -> Sessions \cup {None}]

Init ==
    /\ default \in Sessions
    /\ live = [c \in Children |-> None]

Held == {live[c] : c \in Children} \ {None}

(* herdr-link.ts: the live children's session, else the default. *)
Choice ==
    IF SpawnReadsDefault \/ Held = {} THEN default ELSE CHOOSE s \in Held : TRUE

(* A hello from another pane, or the one command on a far machine. *)
Move(s) ==
    /\ default' = s
    /\ UNCHANGED live

Spawn(c) ==
    /\ live[c] = None
    /\ live' = [live EXCEPT ![c] = Choice]
    /\ UNCHANGED default

Exit(c) ==
    /\ live[c] # None
    /\ live' = [live EXCEPT ![c] = None]
    /\ UNCHANGED default

Next ==
    \/ \E s \in Sessions : Move(s)
    \/ \E c \in Children : Spawn(c) \/ Exit(c)

Spec == Init /\ [][Next]_vars

(* A holder's live children on one machine name one herdr session. *)
OneSession == Cardinality(Held) <= 1
=============================================================================
