---- MODULE Retention ----
\* Where an exited child waits, and how it leaves the parent record (issue #447). Written
\* with the change that adds the child rule to the prune and the archive beside the record.
\*
\* A parent record held every child it ever spawned, and one record on a real fleet reached
\* 1.4 MB with 356 exited children in it (issue #448). The rule now moves an exited child
\* into the parent's archive once a grace has passed and nothing waits on it: no retirement,
\* no restart or teleport in flight, no crossing, no pane its session left for a resume, and
\* no report stranded on a far machine not drained since the exit. A resume by name finds
\* the child in the archive and puts its record back under the same id.
\*
\* The question is which sequences of steps can leave a child in neither place, leave one a
\* resume read from the record overtaken by the archive, or archive a child an act still
\* waits on. Two guards are each other's counterpart: the prune reads the child lock before
\* it archives, and the resume takes the lock before it reads. With either one alone the
\* other step can cross it.
EXTENDS Naturals

\* NoLock: the code with the prune's childLockHeld check left out.
\* NoRestartCheck: the code with the prune's "waits on it" check left out.
CONSTANTS NoLock, NoRestartCheck

\* hostT: the child runs on another machine. exited: the child has exited.
\* drained: its far machine has been drained since the exit. waits: a retirement, a
\* restart, a teleport or a crossing on it has not settled. grace: its hour since the exit
\* has passed. lockHeld: a call holds the child lock. record: the child is in the parent
\* record. archive: its whole record is in the parent's archive. starting: a resume has
\* begun on the child and has not finished. copy: which place the resume read the child from.
VARIABLES hostT, exited, drained, waits, grace, lockHeld, record, archive, starting, copy

vars == <<hostT, exited, drained, waits, grace, lockHeld, record, archive, starting, copy>>

Init ==
  /\ hostT \in BOOLEAN
  /\ exited = FALSE /\ drained = FALSE /\ waits = FALSE /\ grace = FALSE
  /\ lockHeld = FALSE /\ record = TRUE /\ archive = FALSE /\ starting = FALSE
  /\ copy = "none"

\* The child exits; an hour on, its grace passes. A far machine's drain follows.
Exit == ~exited /\ exited' = TRUE
        /\ UNCHANGED <<hostT, drained, waits, grace, lockHeld, record, archive, starting, copy>>

GracePasses == exited /\ ~grace /\ grace' = TRUE
        /\ UNCHANGED <<hostT, exited, drained, waits, lockHeld, record, archive, starting, copy>>

Drain == hostT /\ ~drained /\ drained' = TRUE
        /\ UNCHANGED <<hostT, exited, waits, grace, lockHeld, record, archive, starting, copy>>

\* Nothing here waits on the child, and the prune archives it. The lock is read unless
\* NoLock; what waits on the child is read unless NoRestartCheck.
Settled == exited /\ grace
           /\ (hostT => drained)
           /\ (NoRestartCheck \/ ~waits)
           /\ (NoLock \/ ~lockHeld)

\* The prune moves the child's whole record out of the record and into the archive.
Archive == Settled /\ record
           /\ record' = FALSE /\ archive' = TRUE
           /\ UNCHANGED <<hostT, exited, drained, waits, grace, lockHeld, starting, copy>>

\* A resume by name takes the child lock and reads the child where it finds it: from the
\* record, or, when the prune archived it, from the archive entry.
ResumeStart == ~starting
               /\ starting' = TRUE /\ lockHeld' = TRUE
               /\ copy' = (IF record THEN "record" ELSE "archive")
               /\ UNCHANGED <<hostT, exited, drained, waits, grace, record, archive>>

\* The resume writes the copy it holds back into the record. It does not read the record
\* again first, so under NoLock the prune may have archived the child since the copy was
\* read, and the child then sits in both places.
ResumeRestore == starting /\ copy = "record" /\ ~record
                 /\ record' = TRUE
                 /\ UNCHANGED <<hostT, exited, drained, waits, grace, lockHeld, archive, starting, copy>>

\* A resume that read the archive entry writes the copy into the record first, and only
\* then lets the entry go, so a crash between the two writes leaves the child in both
\* places, where every reader prefers the record, and never in neither.
ResumeRestoreFromArchive == starting /\ copy = "archive" /\ ~record
              /\ record' = TRUE
              /\ UNCHANGED <<hostT, exited, drained, waits, grace, lockHeld, archive, starting, copy>>
ResumeTake == starting /\ copy = "archive" /\ record /\ archive
              /\ archive' = FALSE
              /\ UNCHANGED <<hostT, exited, drained, waits, grace, lockHeld, record, starting, copy>>

\* The resume is done with the child and lets the lock go. A resume that read the archive
\* entry lets the entry go before it finishes; the code does both in the one call.
ResumeDone == starting /\ record /\ (copy = "record" \/ ~archive)
              /\ starting' = FALSE /\ lockHeld' = FALSE /\ copy' = "none"
              /\ UNCHANGED <<hostT, exited, drained, waits, grace, record, archive>>

\* An act on the child that keeps it, such as a retirement a parent asks for. It starts
\* on a child the record alone holds, before the prune reads it, and then the prune
\* leaves the child where it is. A wait that arrives after the archive took the child
\* restores it first, which is the resume path above and not this one.
WaitsOn == record /\ ~archive /\ waits' = TRUE
           /\ UNCHANGED <<hostT, exited, drained, grace, lockHeld, record, archive, starting, copy>>

Next == Exit \/ GracePasses \/ Drain \/ Archive \/ ResumeStart \/ ResumeRestore
        \/ ResumeRestoreFromArchive \/ ResumeTake \/ ResumeDone \/ WaitsOn

Spec == Init /\ [][Next]_vars

\* A child that started in the record waits in the record or in the archive, never in
\* neither: the prune moves it, and a resume that reads the archive entry writes the
\* record before it lets the entry go.
SomeHome == record \/ archive

\* The lock a resume takes keeps the prune off the child: a resume that read the record
\* is never overtaken by the archive. The reverse case, a resume that read the archive
\* entry, writes the record first and then drops the entry, so the child sits in both
\* places for that one step; every reader prefers the record and the entry expires.
HeldNotArchived == (starting /\ copy = "record") => ~archive

\* The prune archives only a child nothing waits on.
ArchivedIsSettled == archive => ~waits
====
