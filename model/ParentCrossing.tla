---- MODULE ParentCrossing ----
\* A parent session crossing to another machine: the destination takes the
\* parent's list, the old machine turns each child into a relay record and
\* releases its record, and the destination dials every child machine.
\*
\* Written before any code, from the decision on issue #235 and the design in
\* docs/parent-teleport.md, with the shape issue #383 gives the build. The
\* operator chose the destination daemon, and a destination that cannot contact
\* a child machine refuses the whole move by name: no partial move and no
\* forwarding through the old machine.
\*
\* One parent, one child on the parent's machine ("local") and one on another
\* machine ("far"), and two machines that can serve the parent. The parent's
\* own session is not modelled: what crosses is the record the daemon holds, and
\* the session it serves follows the record.
\*
\* Four ways to get the order wrong are constants, so a configuration turns each
\* on alone:
\*   PartialMove   the move goes on when the destination cannot contact a child
\*                 machine, so that child's reports are never collected
\*   ReleaseFirst  the old machine marks its record released before it writes
\*                 the children's relay records
\*   ReleaseOnAsk  the old machine releases when it is asked, before the
\*                 destination has a verified copy
\*   TakeFirst     the destination writes its live record before the old machine
\*                 releases, so two machines serve the tree at once
EXTENDS Naturals, FiniteSets

CONSTANTS DstReach,       \* the child machines the destination can contact
          SrcReach,       \* the child machines the old machine contacts today
          PartialMove,
          ReleaseFirst,
          ReleaseOnAsk,
          TakeFirst

M == {"src", "dst"}                 \* the parent's machine, before and after
Children == {"local", "far"}        \* a child on src, and one on far
Machines == M \union {"far"}        \* every machine that runs a child

\* The machine each child runs on. A crossing rewrites where the parent's
\* record says a child stands; it never moves a child.
homeOf(c) == IF c = "local" THEN "src" ELSE "far"

\* The child machines a machine serving the tree can dial. The old machine
\* dials its children from the start; the destination dials whatever it can
\* reach, which is what its reach check tests.
reachOf(m) == IF m = "src" THEN SrcReach ELSE DstReach

VARIABLES
  pRec,     \* pRec[m]: m's copy of the parent record: "none", "current" (the
            \* copy that serves), "released" (a copy whose tree moved away) or
            \* "taken" (the destination's copy, with the crossing's mark)
  reg,      \* reg[m][c]: m's registry lists child c, so m serves c as a child
            \* of this parent
  relay,    \* relay[m][c]: m holds a relay record for c, which carries the
            \* child's reports to a parent that runs elsewhere
  list,     \* the children the destination's copy of the list names
  told,     \* told[m]: the machine that runs a child knows which machine now
            \* serves the parent
  stage,    \* the crossing's stage, on the destination's record: "none",
            \* "asked" (it holds the request), "copied" (a verified copy) or
            \* "taken" (it serves the tree, and tells the child machines)
  refused,  \* the reach check named a machine, so the move did not happen
  daemon    \* daemon[m]: "up" or "down"

vars == <<pRec, reg, relay, list, told, stage, refused, daemon>>

Rec == <<pRec, reg, relay, list, told, stage, refused>>

\* A machine serves the parent when its copy is the one in force. The source's
\* copy is in force until it is released, and the destination's from the moment
\* it takes the tree, mark and all.
serves(m) == IF m = "src" THEN pRec["src"] = "current"
             ELSE pRec["dst"] \in {"taken", "current"}

\* The machine that serves the tree, or "none" while nothing does: between the
\* source's release and the destination's take, nobody does.
owner == IF serves("dst") THEN "dst" ELSE IF serves("src") THEN "src" ELSE "none"

Up(m) == daemon[m] = "up"

Init == /\ pRec = [m \in M |-> IF m = "src" THEN "current" ELSE "none"]
        /\ reg = [m \in M |-> [c \in Children |-> m = "src"]]
        /\ relay = [m \in Machines |->
                      [c \in Children |-> (m = "far" /\ c = "far")]]
        /\ list = {}
        /\ told = [m \in Machines |-> TRUE]
        /\ stage = "none" /\ refused = FALSE
        /\ daemon = [m \in M |-> "up"]

\* ---------------- the reach check ----------------
\* The source checks that the destination can contact every machine that runs
\* a child, before anything is copied. A machine it cannot contact ends the
\* move before the copy, and the refusal gives that machine's name to the
\* caller. The old machine forwards nothing.
CanReach == \A c \in Children : homeOf(c) = "dst" \/ homeOf(c) \in DstReach

Refuse == /\ Up("src") /\ stage = "none" /\ pRec["src"] = "current" /\ ~refused
          /\ ~PartialMove /\ ~CanReach
          /\ refused' = TRUE
          /\ UNCHANGED <<pRec, reg, relay, list, told, stage, daemon>>

\* ---------------- the destination takes the list ----------------
\* The destination asks the old machine, and records that it asked. The source
\* changes nothing at this step.
CStart == /\ Up("src") /\ stage = "none" /\ pRec["src"] = "current"
          /\ (PartialMove \/ CanReach)
          /\ stage' = "asked"
          /\ UNCHANGED <<pRec, reg, relay, list, told, refused, daemon>>

\* The destination writes the list it was sent and verifies it. From here the
\* destination can take the tree without the old machine, and the old machine
\* may release. A child spawned during the crossing is not in the list, which
\* is out of scope.
CCopy == /\ Up("dst") /\ stage = "asked"
         /\ stage' = "copied" /\ list' = {c \in Children : reg["src"][c]}
         /\ UNCHANGED <<pRec, reg, relay, told, refused, daemon>>

\* ---------------- the old machine hands the children over ----------------
\* The old machine writes a relay record for each child its registry listed and
\* whose home is its own machine, so that child's reports wait there for the
\* destination to collect. A child on another machine already has its relay
\* record there. One child per step, because a daemon can stop between two.
HRelay(c) == /\ Up("src") /\ stage \in {"asked", "copied"} /\ c \in list
             /\ homeOf(c) = "src" /\ reg["src"][c] /\ ~relay["src"][c]
             /\ relay' = [relay EXCEPT !["src"][c] = TRUE]
             /\ UNCHANGED <<pRec, reg, list, told, stage, refused, daemon>>

\* Then it marks its record released, and its children leave the registry: the
\* relay records carry them from now on. With ReleaseFirst the mark can come
\* before those records, and a stop in between leaves a child nothing carries.
HRelease == /\ Up("src") /\ pRec["src"] = "current"
            /\ (stage = "copied" \/ (ReleaseOnAsk /\ stage = "asked"))
            /\ (ReleaseFirst \/ \A c \in list : homeOf(c) # "src" \/ relay["src"][c])
            /\ pRec' = [pRec EXCEPT !["src"] = "released"]
            /\ reg' = [reg EXCEPT !["src"] = [c \in Children |-> FALSE]]
            /\ UNCHANGED <<relay, list, told, stage, refused, daemon>>

\* ---------------- the destination takes the tree ----------------
\* Its copy becomes the live record, marked "taken": the mark says the crossing
\* has not finished, and it carries the stage the next daemon reads. Its registry
\* lists the children the copied list names. The child machines know nothing
\* about the move yet, which is the window the mark exists for.
DTake == /\ Up("dst") /\ pRec["dst"] = "none" /\ stage = "copied"
          /\ (pRec["src"] = "released" \/ TakeFirst)
          /\ pRec' = [pRec EXCEPT !["dst"] = "taken"]
          /\ reg' = [reg EXCEPT !["dst"] = [c \in Children |-> c \in list]]
          /\ told' = [m \in Machines |-> FALSE]
          /\ stage' = "taken"
          /\ UNCHANGED <<relay, list, refused, daemon>>

\* It dials every machine that runs a child and tells it where the tree is
\* served now. A machine it cannot contact is never told, and the commit that
\* clears the mark waits for all of them.
DTell(m) == /\ Up("dst") /\ stage = "taken" /\ m \in DstReach /\ m # "dst"
             /\ ~told[m]
             /\ told' = [told EXCEPT ![m] = TRUE]
             /\ UNCHANGED <<pRec, reg, relay, list, stage, refused, daemon>>

\* With every machine told, the mark goes and the destination's copy is the one
\* in force.
DCommit == /\ Up("dst") /\ stage = "taken" /\ \A m \in Machines \ {"dst"} : told[m]
           /\ pRec' = [pRec EXCEPT !["dst"] = "current"]
           /\ stage' = "none"
           /\ UNCHANGED <<reg, relay, list, told, refused, daemon>>

\* ---------------- a stop, and the next daemon ----------------
\* A daemon that stops leaves its records and the mark as they are on disk.
Stop(m) == /\ daemon[m] = "up" /\ daemon' = [daemon EXCEPT ![m] = "down"]
           /\ UNCHANGED Rec

Start(m) == /\ daemon[m] = "down" /\ daemon' = [daemon EXCEPT ![m] = "up"]
            /\ UNCHANGED Rec

\* A crossing whose source still serves the parent is undone: the destination
\* drops the mark and the copy on its disk, and the old owner stands as before.
Abandon == /\ Up("dst") /\ stage \in {"asked", "copied"}
           /\ pRec["src"] = "current" /\ pRec["dst"] = "none"
           /\ stage' = "none" /\ list' = {}
           /\ UNCHANGED <<pRec, reg, relay, told, refused, daemon>>

Next == \/ Refuse \/ CStart \/ CCopy \/ HRelease \/ DTake \/ DCommit \/ Abandon
        \/ \E c \in Children : HRelay(c)
        \/ \E m \in Machines : DTell(m)
        \/ \E m \in M : Stop(m) \/ Start(m)

Spec == Init /\ [][Next]_vars

\* ---- Invariants ----
\* Every child has a machine that serves it and a machine that can carry its
\* reports. A child is served by the machine it runs on, or by one that can
\* collect from its own machine through a relay record, once that machine knows
\* where the tree is served. While a crossing is in flight, its mark stands for
\* that: the destination holds a verified list and can contact every child
\* machine, so the step that takes the tree will serve them all.
NoChildOrphaned ==
  \A c \in Children :
    LET home == homeOf(c) IN
      \/ /\ owner # "none" /\ home = owner /\ reg[owner][c]
      \/ /\ owner # "none" /\ home # owner
         /\ relay[home][c] /\ told[home] /\ home \in reachOf(owner)
      \/ /\ stage \in {"copied", "taken"} /\ relay[home][c] /\ home \in DstReach

\* One machine serves the tree, and one machine's registry lists a child. A
\* second copy that serves, or a second listing, would let two machines watch the
\* same child and answer for it.
NoTwoOwners ==
  /\ ~(serves("src") /\ serves("dst"))
  /\ \A c \in Children : ~(reg["src"][c] /\ reg["dst"][c])

\* A destination that never has a verified copy changes nothing on the old
\* machine: its record still serves the tree and its registry still lists its
\* children, so a person can resume the parent where it was. Relay records the
\* crossing wrote before that point are harmless: the registry carries the child
\* for as long as the old machine serves the parent.
ParentUnmoved ==
  pRec["dst"] = "none" /\ stage \notin {"copied", "taken"} =>
    /\ pRec["src"] = "current"
    /\ reg["src"]["local"]

====
