---- MODULE RelayRecord ----
\* One relay record on a child's machine, for a child whose parent runs on
\* another machine (issue #486). The child sent its final report and exited, so
\* the report waits in the relay outbox while the parent's daemon starts
\* `bellwether relay-cleanup` over SSH. The parent's daemon may then resume the
\* child, which runs `bellwether relay-register` for the same child id. Meanwhile
\* the acknowledgement of the report reaches this machine's daemon, which takes
\* the report out of the outbox and settles the record: it removes a retired
\* record with nothing left to collect, and otherwise clears `unforwarded`.
\*
\* The daemon runs one thing at a time, so no step of its own lands between the
\* read and the write of another. A verb that runs as a process of its own does
\* not share that thread: its read, its count and its write can each fall
\* between two steps of the daemon's.
\*
\* OutsideWriter: the code before #486. The verbs write the record from their
\* own processes: cleanup counts the waiting reports, reads the record, then
\* writes what it read with `retiredAt`; register replaces the record whole.
\* Without it, each verb is one request the daemon runs in one step, and
\* register keeps what the daemon holds, counting `unforwarded` again.
EXTENDS Naturals

CONSTANTS OutsideWriter

VARIABLES
  forward,            \* the child's last report waits in the relay outbox
  exists, unf, retired, \* the record on disk: whether it exists, its count, its retiredAt
  running,            \* the parent resumed the child, which runs here again
  cpc, cn, cUnf, cExists, \* the cleanup's phase, its count and the record it read
  rpc,                \* whether the resume's register ran
  apc, sExists, sRetired \* the daemon's settle of the acknowledgement: its phase and what it read

vars == <<forward, exists, unf, retired, running, cpc, cn, cUnf, cExists, rpc, apc, sExists, sRetired>>

Init ==
  /\ forward = TRUE
  /\ exists = TRUE /\ unf = 1 /\ retired = FALSE
  /\ running = FALSE
  /\ cpc = "none" /\ cn = 0 /\ cUnf = 0 /\ cExists = FALSE
  /\ rpc = "none"
  /\ apc = "none" /\ sExists = FALSE /\ sRetired = FALSE

\* The daemon is between two of its own steps: nothing else of the daemon's runs.
DaemonFree == apc # "read"

\* The acknowledgement arrives. The daemon removes the report from the outbox,
\* then reads the record to settle it.
AckRead ==
  /\ forward /\ apc = "none"
  /\ (OutsideWriter \/ DaemonFree)
  /\ forward' = FALSE
  /\ apc' = "read" /\ sExists' = exists /\ sRetired' = retired
  /\ UNCHANGED <<exists, unf, retired, running, cpc, cn, cUnf, cExists, rpc>>

\* settleRecord: a retired record with nothing pending goes; otherwise the
\* daemon clears the count on the record as it stands.
AckWrite ==
  /\ apc = "read"
  /\ apc' = "done"
  /\ IF sExists /\ sRetired
       THEN /\ exists' = FALSE /\ unf' = 0 /\ retired' = FALSE
       ELSE /\ unf' = IF exists THEN 0 ELSE unf
            /\ UNCHANGED <<exists, retired>>
  /\ UNCHANGED <<forward, running, cpc, cn, cUnf, cExists, rpc, sExists, sRetired>>

\* relay-cleanup from its own process: count, read, write.
CleanupCount ==
  /\ OutsideWriter /\ cpc = "none"
  /\ cpc' = "counted" /\ cn' = IF forward THEN 1 ELSE 0
  /\ UNCHANGED <<forward, exists, unf, retired, running, cUnf, cExists, rpc, apc, sExists, sRetired>>

CleanupRead ==
  /\ cpc = "counted"
  /\ cpc' = "read" /\ cExists' = exists /\ cUnf' = unf
  /\ UNCHANGED <<forward, exists, unf, retired, running, cn, rpc, apc, sExists, sRetired>>

CleanupWrite ==
  /\ cpc = "read"
  /\ cpc' = "done"
  /\ IF cn = 0
       THEN /\ exists' = FALSE /\ unf' = 0 /\ retired' = FALSE
       ELSE IF cExists
         THEN /\ exists' = TRUE /\ unf' = cUnf /\ retired' = TRUE
         ELSE UNCHANGED <<exists, unf, retired>>
  /\ UNCHANGED <<forward, running, cn, cUnf, cExists, rpc, apc, sExists, sRetired>>

\* relay-cleanup through the daemon: one step.
CleanupInDaemon ==
  /\ ~OutsideWriter /\ cpc = "none" /\ DaemonFree
  /\ cpc' = "done"
  /\ IF forward
       THEN /\ retired' = exists /\ UNCHANGED <<exists, unf>>
       ELSE /\ exists' = FALSE /\ unf' = 0 /\ retired' = FALSE
  /\ UNCHANGED <<forward, running, cn, cUnf, cExists, rpc, apc, sExists, sRetired>>

\* The resume that follows the cleanup runs relay-register for the same child.
Register ==
  /\ cpc = "done" /\ rpc = "none"
  /\ (OutsideWriter \/ DaemonFree)
  /\ rpc' = "done" /\ running' = TRUE
  /\ exists' = TRUE /\ retired' = FALSE
  /\ unf' = IF OutsideWriter THEN 0 ELSE IF forward THEN 1 ELSE 0
  /\ UNCHANGED <<forward, cpc, cn, cUnf, cExists, apc, sExists, sRetired>>

Next == AckRead \/ AckWrite \/ CleanupCount \/ CleanupRead \/ CleanupWrite \/ CleanupInDaemon \/ Register

Spec == Init /\ [][Next]_vars

\* No record claims a report waits once the report has arrived. It is read
\* between the daemon's steps: inside its settle, the report has left the
\* outbox and the count has not been cleared yet, and no other step of the
\* daemon's runs there.
NoPhantomWait == (DaemonFree /\ exists /\ unf > 0) => forward

\* A child that runs again has a record, and the record does not read retired.
RunningRecorded == running => (exists /\ ~retired)

TypeOK ==
  /\ forward \in BOOLEAN /\ exists \in BOOLEAN /\ unf \in 0..1 /\ retired \in BOOLEAN
  /\ running \in BOOLEAN /\ cpc \in {"none", "counted", "read", "done"} /\ cn \in 0..1
  /\ cUnf \in 0..1 /\ cExists \in BOOLEAN /\ rpc \in {"none", "done"}
  /\ apc \in {"none", "read", "done"} /\ sExists \in BOOLEAN /\ sRetired \in BOOLEAN
====
