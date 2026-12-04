---- MODULE Disposition ----
\* What a retirement does with the children its session holds. A session that
\* spawned children is their parent in its own registry, and retiring it used
\* to leave those child records pointing at a session that was gone: a child
\* kept running and reporting to nobody. The retirement now names one of two
\* dispositions before it is accepted: the children are freed, or they move to
\* the retiring session's own parent, the grandparent.
\*
\* Two writes make an adoption: the child record goes into the grandparent's
\* registry first, and only then drops from the retiring session's. A daemon
\* that stops between the two leaves the child in both places, which the
\* retiring session's own watcher clears when it goes, and never in neither.
\*
\* The questions are which sequence can retire a session while a child still
\* points at it, and which can lose the child between the two registries.
EXTENDS Naturals

\* NoDisposition: the code before this change, which retires a session with
\* children and leaves their records behind. DropsSource: an adoption that
\* drops the child from the registry it leaves before writing the one it
\* joins, so a crash between the two writes loses it. FarNeedsHolder: the code
\* before this change, which asks the child's machine to record the freeing,
\* and gives up when that machine answers that it holds no running child.
CONSTANTS NoDisposition, DropsSource, FarNeedsHolder

\* record: the child is in the retiring session's registry. adopted: it is in
\* the grandparent's registry. freed: it left both and is a peer.
\* retired: the retiring session has retired.
VARIABLES record, adopted, freed, retired, exited, farHeld, stalled

vars == <<record, adopted, freed, retired, exited, farHeld, stalled>>

Init ==
  /\ record = TRUE /\ adopted = FALSE /\ freed = FALSE /\ retired = FALSE
  /\ exited = FALSE /\ farHeld = FALSE /\ stalled = FALSE

\* The session retires only once nothing points at it: every child it held is
\* freed or in the grandparent's registry. NoDisposition is the code that
\* retires with the child record still there.
Retire ==
  /\ ~retired
  /\ (NoDisposition \/ ~record)
  /\ retired' = TRUE
  /\ UNCHANGED <<record, adopted, freed, exited, farHeld, stalled>>

\* A freeing drops the child from the retiring session's registry and gives it
\* an address of its own, so it reports to nobody.
Free ==
  /\ record /\ ~retired /\ ~exited
  /\ record' = FALSE /\ freed' = TRUE
  /\ UNCHANGED <<adopted, retired, exited, farHeld, stalled>>

\* An adoption writes the child into the grandparent's registry first.
AdoptTarget ==
  /\ record /\ ~retired
  /\ adopted' = TRUE
  /\ UNCHANGED <<record, freed, retired, exited, farHeld, stalled>>

\* Only then does it drop the child from the registry it leaves. A daemon that
\* stops between the two leaves it in both, which is the state the retiring
\* session's watcher clears when its session goes.
AdoptSource ==
  /\ record /\ adopted /\ ~retired
  /\ record' = FALSE
  /\ UNCHANGED <<adopted, freed, retired, exited, farHeld, stalled>>

\* The wrong order: a hand-over drops the child from the registry it leaves
\* before writing the one it joins, and a daemon that stops there loses it.
AdoptLost ==
  /\ DropsSource
  /\ record /\ ~adopted /\ ~retired
  /\ record' = FALSE
  /\ UNCHANGED <<adopted, freed, retired, exited, farHeld, stalled>>

\* The child runs on another machine, and exits there. That machine drops its
\* relay record at the exit.
Exit == ~exited /\ exited' = TRUE /\ farHeld' = FALSE
        /\ UNCHANGED <<record, adopted, freed, retired, stalled>>

\* Before the exit, the child's machine holds a running record of it.
FarHolds == ~exited /\ ~farHeld /\ farHeld' = TRUE
            /\ UNCHANGED <<record, adopted, freed, retired, exited, stalled>>

\* A child that exited is freed here, where its record is, though its machine
\* holds no running record to write the freeing to.
FreeFar == record /\ exited /\ ~retired
           /\ record' = FALSE /\ freed' = TRUE
           /\ UNCHANGED <<adopted, retired, exited, farHeld, stalled>>

\* The code before this change: the freeing stops on the machine's answer, and
\* nothing changes. A parent whose children have all gone can never retire.
FreeFarRefused == FarNeedsHolder /\ record /\ exited /\ ~retired
                  /\ stalled' = TRUE
                  /\ UNCHANGED <<record, adopted, freed, retired, exited, farHeld>>

Next == Retire \/ Free \/ AdoptTarget \/ AdoptSource \/ AdoptLost \/ Exit \/ FarHolds \/ FreeFar \/ FreeFarRefused

Spec == Init /\ [][Next]_vars

\* A retired session's registry holds none of the children it held: each was
\* freed or handed to the grandparent before the retirement was accepted.
RetiredHoldsNothing == retired => ~record

\* A child that started in the retiring session's registry is always in a
\* registry or freed, never dropped between the two writes of a hand-over.
Somewhere == record \/ adopted \/ freed

\* A freed child is in no registry, and stays a peer with its own address.
FreedHoldsNothing == freed => ~record

\* A freeing of a child that exited never stops on the answer of a machine that
\* holds no record of it.
NoStall == ~stalled

====
