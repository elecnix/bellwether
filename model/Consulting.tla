---- MODULE Consulting ----
\* The marker a consultation leaves on its knowledge entry (issue #501). A
\* consultation resumes a retired session as a child of the session that asked,
\* and its turns are answers about the work rather than the work. While the
\* entry carries `consulting`, no turn moves `knownAsOf`, because a reader buys
\* the work an agent did rather than the answers it gives about it.
\*
\* One agent's turns all end on one event, the end of a turn, so the marker is
\* the only thing that tells the two kinds apart. It goes on before the harness
\* starts, because the first turn can end before anything else could write it,
\* and it goes when the child exits or stops. A daemon that stops between those
\* two leaves a marker nothing will clear, so a daemon pass clears each marker
\* whose child no record holds.
\*
\* The questions are which sequence can move `knownAsOf` with a consultation's
\* answer, and which can leave a marker behind a child that has gone.
EXTENDS Naturals, FiniteSets

\* ExitLeavesMarker: the exit path forgets to clear the marker. ConsultTurnMoves:
\* a turn moves `knownAsOf` whether the marker stands. DaemonKeepsStale: a daemon
\* that starts leaves a marker whose child is gone.
CONSTANTS ExitLeavesMarker, ConsultTurnMoves, DaemonKeepsStale

\* marker: whether the entry carries `consulting`. child: whether the
\* consultation's child runs. moved: what moved `knownAsOf` last. crashed: a
\* daemon stopped after the consultation began. started: a daemon has started
\* since that stop.
VARIABLES marker, child, moved, crashed, started

vars == <<marker, child, moved, crashed, started>>

Init ==
  /\ marker = FALSE
  /\ child = FALSE
  /\ moved = "none"
  /\ crashed = FALSE
  /\ started = FALSE

\* A consultation starts: the marker goes on before the harness runs.
Begin ==
  /\ ~marker
  /\ ~child
  /\ ~crashed
  /\ marker' = TRUE
  /\ child' = TRUE
  /\ started' = FALSE
  /\ UNCHANGED <<moved, crashed>>

\* The consultation's turn ends. Nothing may write `knownAsOf` here, because the
\* answer is not the work.
ConsultTurn ==
  /\ marker
  /\ (ConsultTurnMoves => moved' = "consult")
  /\ (~ConsultTurnMoves => UNCHANGED moved)
  /\ UNCHANGED <<marker, child, crashed, started>>

\* The child exits or is stopped: the consultation is over and its marker goes.
Exit ==
  /\ child
  /\ child' = FALSE
  /\ (ExitLeavesMarker => UNCHANGED marker)
  /\ (~ExitLeavesMarker => marker' = FALSE)
  /\ UNCHANGED <<moved, crashed, started>>

\* The daemon stops, taking the child with it on some machines.
Crash ==
  /\ ~crashed
  /\ crashed' = TRUE
  /\ started' = FALSE
  /\ child' \in {child, FALSE}
  /\ UNCHANGED <<marker, moved>>

\* A daemon starts. The first pass clears each marker whose child no record
\* holds, and keeps one whose child still runs.
DaemonStart ==
  /\ crashed
  /\ crashed' = FALSE
  /\ started' = TRUE
  /\ (DaemonKeepsStale => UNCHANGED marker)
  /\ (~DaemonKeepsStale => marker' = IF child THEN marker ELSE FALSE)
  /\ UNCHANGED <<child, moved>>

\* Work ends a turn with no consultation running, and `knownAsOf` moves to it.
WorkTurn ==
  /\ ~marker
  /\ moved' = "work"
  /\ UNCHANGED <<marker, child, crashed, started>>

Next == Begin \/ ConsultTurn \/ Exit \/ Crash \/ DaemonStart \/ WorkTurn

Spec == Init /\ [][Next]_vars

\* `knownAsOf` records the end of a working turn, and no consultation's answer
\* ever moves it.
KnownAsOfIsWork == moved # "consult"

\* A consultation's child that exits leaves no marker behind.
NoMarkerAfterExit == (~crashed /\ ~child) => ~marker

\* A daemon that starts clears a marker whose child the crash took with it.
DaemonClearsStale == (started /\ ~child) => ~marker

\* A marker never stands over a child that has gone, once no daemon crash is in
\* flight.
MarkerNeedsChild == ~crashed => (marker => child)

====
