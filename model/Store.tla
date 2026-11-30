---- MODULE Store ----
\* How a machine's Bellwether home is stored, through the interface the daemon
\* talks to, and how a backend is chosen and switched (docs/storage.md).
\*
\* The daemon keeps state and each backend keeps the same state, so the daemon
\* talks to one declared interface and nothing else. Two backends answer it: the
\* JSON files this fleet runs now, and one SQLite database per home. A home
\* records its choice in store.json, and a daemon that meets a backend it does
\* not know refuses to serve it. A switch copies the records into the target,
\* verifies the copy, and only then writes the selection.
\*
\* Four conditions carry the design, and a configuration turns each off alone:
\*   SoleWriter     one daemon serves a home at a time
\*   RowsAtomic     one call that changes several rows changes them together
\*   SwitchCopies   a switch happens only after the target holds the records
\*   RefuseUnknown  a daemon refuses a backend or interface version it lacks
EXTENDS Naturals, FiniteSets

CONSTANTS SoleWriter, RowsAtomic, SwitchCopies, RefuseUnknown,
          MaxVersion

VARIABLES selected,   \* the backend store.json names: "files", "sqlite", or an unknown choice
          serving,    \* the backend the daemon serves now: "none" between daemons, or the unknown choice
          daemons,    \* how many daemons hold this home now
          durable,    \* the version of the last committed call
          committed,  \* the versions committed so far
          seenFiles,  \* the versions present in the file backend
          seenSql,    \* the versions present in the SQLite backend
          torn        \* a call whose rows a crash left disagreeing, which only a non-atomic backend can leave

vars == <<selected, serving, daemons, durable, committed, seenFiles, seenSql, torn>>

Init ==
  /\ selected = "files"
  /\ serving = "none"
  /\ daemons = 0
  /\ durable = 0
  /\ committed = {}
  /\ seenFiles = {}
  /\ seenSql = {}
  /\ torn = FALSE

\* A daemon starts and reads the selection. A known backend is served. An
\* unknown one is refused, and the daemon writes nothing: with RefuseUnknown
\* the daemon does not start at all. With SoleWriter it waits for another
\* daemon to leave, which is what the lock file and the daemon.starting marker
\* keep.
Start ==
  /\ (SoleWriter => daemons = 0)
  /\ daemons' = daemons + 1
  /\ serving' = (IF selected \in {"files", "sqlite"} THEN selected ELSE "none")
  /\ UNCHANGED <<selected, durable, committed, seenFiles, seenSql, torn>>

\* The same start on a daemon that does not refuse the unknown choice: it
\* serves a backend no release has, and any call it takes writes nowhere.
StartUnknown ==
  /\ ~RefuseUnknown
  /\ selected = "unknown"
  /\ (SoleWriter => daemons = 0)
  /\ daemons' = daemons + 1
  /\ serving' = "unknown"
  /\ UNCHANGED <<selected, durable, committed, seenFiles, seenSql, torn>>

\* One committed call, to the backend being served.
Write ==
  /\ daemons > 0
  /\ serving \in {"files", "sqlite"}
  /\ durable < MaxVersion
  /\ durable' = durable + 1
  /\ committed' = committed \cup {durable + 1}
  /\ IF serving = "files"
     THEN seenFiles' = seenFiles \cup {durable + 1} /\ UNCHANGED seenSql
     ELSE seenSql' = seenSql \cup {durable + 1} /\ UNCHANGED seenFiles
  /\ UNCHANGED <<selected, serving, daemons, torn>>

\* A call on a daemon that serves the unknown choice: it commits and lands in
\* no backend.
WriteUnknown ==
  /\ daemons > 0
  /\ serving = "unknown"
  /\ durable < MaxVersion
  /\ durable' = durable + 1
  /\ committed' = committed \cup {durable + 1}
  /\ UNCHANGED <<selected, serving, seenFiles, seenSql, torn>>

\* One call that changes several rows, committed together.
Multi ==
  /\ daemons > 0
  /\ serving \in {"files", "sqlite"}
  /\ durable < MaxVersion
  /\ durable' = durable + 1
  /\ committed' = committed \cup {durable + 1}
  /\ IF serving = "files"
     THEN seenFiles' = seenFiles \cup {durable + 1} /\ UNCHANGED seenSql
     ELSE seenSql' = seenSql \cup {durable + 1} /\ UNCHANGED seenFiles
  /\ UNCHANGED <<selected, serving, daemons, torn>>

\* The same call with a crash between its rows, which a backend without one
\* transaction can leave.
MultiCrash ==
  /\ ~RowsAtomic
  /\ daemons > 0
  /\ serving \in {"files", "sqlite"}
  /\ durable < MaxVersion
  /\ torn' = TRUE
  /\ durable' = durable
  /\ UNCHANGED <<selected, serving, daemons, committed, seenFiles, seenSql>>

\* The daemon stops, and the home waits for the next one.
Stop ==
  /\ daemons > 0
  /\ daemons' = daemons - 1
  /\ serving' = "none"
  /\ UNCHANGED <<selected, durable, committed, seenFiles, seenSql, torn>>

\* With no daemon running, the migration copies the selected backend's records
\* into the other one, in one transaction there, and leaves the source as it
\* was.
Copy ==
  /\ daemons = 0
  /\ selected = "files"
  /\ seenSql' = seenFiles
  /\ UNCHANGED <<selected, serving, daemons, durable, committed, seenFiles, torn>>

CopyToFiles ==
  /\ daemons = 0
  /\ selected = "sqlite"
  /\ seenFiles' = seenSql
  /\ UNCHANGED <<selected, serving, daemons, durable, committed, seenSql, torn>>

\* A newer release writes a selection this one lacks, or an older one meets a
\* store.json from a release ahead of it.
SelectUnknown ==
  /\ daemons = 0
  /\ selected' = "unknown"
  /\ UNCHANGED <<serving, daemons, durable, committed, seenFiles, seenSql, torn>>

\* The operator writes the selection for the other backend. With SwitchCopies
\* the target already holds the records; without it the selection can name a
\* backend that has never seen them.
SwitchToSqlite ==
  /\ daemons = 0
  /\ selected = "files"
  /\ (SwitchCopies => seenSql = seenFiles)
  /\ selected' = "sqlite"
  /\ UNCHANGED <<serving, daemons, durable, committed, seenFiles, seenSql, torn>>

SwitchToFiles ==
  /\ daemons = 0
  /\ selected = "sqlite"
  /\ (SwitchCopies => seenFiles = seenSql)
  /\ selected' = "files"
  /\ UNCHANGED <<serving, daemons, durable, committed, seenFiles, seenSql, torn>>

Next == Start \/ StartUnknown \/ SelectUnknown \/ Write \/ WriteUnknown \/ Multi
        \/ MultiCrash \/ Stop \/ Copy \/ CopyToFiles \/ SwitchToSqlite \/ SwitchToFiles

Spec == Init /\ [][Next]_vars

\* One home, one daemon serving it.
OneWriter == daemons <= 1

\* A call that changes several rows leaves them all changed or none.
PairAtomic == ~torn

\* The backend being served contains every committed call.
NoLostCommit == serving \in {"files", "sqlite"} =>
                  committed \subseteq (IF serving = "files" THEN seenFiles ELSE seenSql)

\* A daemon serves only a backend it knows.
SelectionKnown == serving # "unknown"

TypeOK ==
  /\ selected \in {"files", "sqlite", "unknown"}
  /\ serving \in {"none", "files", "sqlite", "unknown"}
  /\ daemons \in (0 .. 2)
  /\ durable \in (0 .. MaxVersion)
  /\ committed \subseteq (0 .. MaxVersion)
  /\ seenFiles \subseteq (0 .. MaxVersion)
  /\ seenSql \subseteq (0 .. MaxVersion)
  /\ torn \in BOOLEAN

====
