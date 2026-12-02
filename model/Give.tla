---- MODULE Give ----
\* Giving a child to another session in one call (issue #600). A hand-over used
\* to take two calls, a freeing and then an adoption, and the child spent the
\* gap between them with no parent: its reports failed, and an adoption that
\* raced the freeing could leave it in no registry at all.
\*
\* One give writes two registries, under the child's lock. The recipient's
\* registry takes the record first and the giver's drops it second, so a daemon
\* that stops between the two leaves the child in both places and never in
\* neither, and a report that arrives there is taken either way. The giver
\* keeps the child id in a `given` entry, so a report that still names the giver
\* follows it to the recipient. For a child on another machine, a third step
\* renames the parent on the relay record that routes its reports; when that
\* machine's answer is lost, the giver keeps a copy that says where the child
\* went, so a report reaches the recipient whichever parent that machine names.
\*
\* The questions are which order of the writes can drop the child out of every
\* registry, and which can leave a report with nowhere to go.
EXTENDS Naturals, FiniteSets

\* SourceFirst: the giver's registry drops the child before the recipient's
\* takes it. MovesFar: the relay record on the child's machine is renamed.
\* KeepsGiven: the giver keeps the child id under `given`. Unlocked: a give
\* runs without the child's lock, so a freeing can land between its writes.
\* KeepsCopy: the giver keeps its own copy of the record after giving it away.
\* ReleaseEarly: the give lets go of the lock before its local writes finish.
CONSTANTS SourceFirst, MovesFar, KeepsGiven, Unlocked, KeepsCopy, ReleaseEarly

\* regs: the registries that hold the child now. given: the giver's entry that
\* names the recipient. far: the parent the child's machine routes reports to.
\* doubt: that machine never answered, so the giver keeps a copy. freed: the
\* child is nobody's. report: a report this child wrote has not been routed yet.
\* lock: the child's lock is held.
VARIABLES regs, given, far, doubt, freed, report, lock

vars == <<regs, given, far, doubt, freed, report, lock>>

Parents == {"p", "r"}

Init ==
  /\ regs = {"p"}
  /\ given = FALSE
  /\ far = "p"
  /\ doubt = FALSE
  /\ freed = FALSE
  /\ report = TRUE
  /\ lock = FALSE

\* A give takes the child's lock. Without Unlocked, every write below needs it.
Lock ==
  /\ ~lock
  /\ ~freed
  /\ lock' = TRUE
  /\ UNCHANGED <<regs, given, far, doubt, freed, report>>

Held == lock \/ Unlocked

\* The recipient's registry takes the record first.
TakeRecipient ==
  /\ Held
  /\ ~freed
  /\ "p" \in regs
  /\ ~SourceFirst
  /\ regs' = regs \cup {"r"}
  /\ UNCHANGED <<given, far, doubt, freed, report, lock>>

\* Only then does the giver's registry drop it, and the giver keeps the id it
\* gave away, so a report that still names the giver follows the child.
GiveAway ==
  /\ Held
  /\ ~freed
  /\ "p" \in regs
  /\ (SourceFirst \/ "r" \in regs)
  /\ regs' = IF KeepsCopy THEN regs ELSE regs \ {"p"}
  /\ given' = KeepsGiven
  /\ UNCHANGED <<far, doubt, freed, report, lock>>

\* The child's machine renames the parent on the relay record that routes its reports.
\* It runs after the local writes, so the recipient holds the child before that
\* machine sends it a report (the order src/core/give.ts takes).
MoveFar ==
  /\ Held
  /\ ~freed
  /\ MovesFar
  /\ "r" \in regs
  /\ "p" \notin regs
  /\ far' = "r"
  /\ UNCHANGED <<regs, given, doubt, freed, report, lock>>

\* That machine's answer never comes back. The giver keeps a copy that says
\* where the child went, so a report it still receives follows the child.
LoseAnswer ==
  /\ Held
  /\ ~freed
  /\ MovesFar
  /\ doubt' = TRUE
  /\ regs' = regs \cup {"p"}
  /\ UNCHANGED <<given, far, freed, report, lock>>

\* The give ends once its local writes are done: the source dropped the child,
\* so a registry that holds it is the one that answers from now on.
Release ==
  /\ lock
  /\ (ReleaseEarly \/ "p" \notin regs)
  /\ lock' = FALSE
  /\ UNCHANGED <<regs, given, far, doubt, freed, report>>

\* A freeing, which changes no pane and writes no registry but the giver's.
Free ==
  /\ Held
  /\ ~freed
  /\ regs' = {}
  /\ given' = FALSE
  /\ freed' = TRUE
  /\ report' = FALSE
  /\ UNCHANGED <<far, doubt, lock>>

\* Whoever holds the child routes the report it wrote, directly or through the
\* giver's entry. A report nobody can route waits, which the invariant catches.
Deliver ==
  /\ report
  /\ (far \in regs \/ (far = "p" /\ given))
  /\ report' = FALSE
  /\ UNCHANGED <<regs, given, far, doubt, freed, lock>>

Next == Lock \/ TakeRecipient \/ GiveAway \/ MoveFar \/ LoseAnswer \/ Release \/ Free \/ Deliver

Spec == Init /\ [][Next]_vars

\* A child is in a registry or freed, never dropped between two writes.
Somewhere == regs = {} => freed

\* A report this child wrote can reach a parent at every moment: the registry
\* its machine names holds it, or, when the machine still names the giver, the
\* giver's entry takes it there.
ReportsLand == report => (far \in regs \/ (far = "p" /\ given))

\* Once the give has ended, one registry holds the child, not two. A give whose
\* answer was lost leaves the giver's copy until a second give settles it, so
\* that state is the doubt's, not the give's.
SettlesToOne == (lock = FALSE) => (freed \/ doubt \/ Cardinality(regs) = 1)

\* A freed child is in no registry and has no entry pointing at one.
FreedHoldsNothing == freed => (regs = {} /\ given = FALSE)

====
