---- MODULE PaneFollow ----
\* A parent session's own pane, followed by the session id herdr reports (issue #479).
\* Written with the change that reconciles a parent record against herdr, as the
\* watcher already does for a parent's children.
\*
\* A record used to keep the pane its hello named, which is the pane herdr put in the
\* adapter's environment when the harness started. herdr can move a session to another
\* pane, and the record then named a pane that holds nothing, so a reader looked in the
\* wrong place and the session's children drew with no parent above them.
\*
\* The question is which sequences of steps leave the record naming a pane the session
\* has left, or reading a session as running when herdr lists no pane for it and no
\* connection is open. The daemon follows a session when a pass runs: at its start,
\* after a hello, on the last connection closing, on an observer connecting, and on a
\* herdr event about an agent or a closed pane that belongs to no child. A hello that
\* still carries the old pane keeps what herdr reported, because the adapter reads its
\* pane from the environment herdr set at its start.
EXTENDS Naturals

\* HelloGuard: the code with helloKeepsFollowed left out, so a hello writes its
\* environment pane back over the record. RecordsEnd: the code with the paneEnd it
\* writes when herdr lists no pane for an unconnected session left out. MoveReports:
\* herdr reports a move as pane.closed and pane.agent_detected, so a pass follows it.
\* PassFails: the herdr a pass asks does not answer, so the record keeps what it had.
CONSTANTS HelloGuard, RecordsEnd, MoveReports, PassFails

Panetypes == {"P1", "P2"}
Panes == Panetypes \union {"none"}

\* herdr: the pane herdr reports for the session now. env: the pane the adapter reads
\* from its environment, which herdr set when the harness started. rec: the pane on the
\* record. followed: the record followed its session away from env, and its paneFollowed
\* mark names env and rec. ended: the record says the pane closed, with no connection
\* open. conn: a connection is open for the session. pending: a pass is owed. inflight:
\* a pass has read herdr and not yet written. seen: what that read answered.
VARIABLES herdr, env, rec, followed, ended, conn, pending, inflight, seen

vars == <<herdr, env, rec, followed, ended, conn, pending, inflight, seen>>

Init ==
  /\ herdr = "P1" /\ env = "P1" /\ rec = "P1"
  /\ followed = FALSE /\ ended = FALSE /\ conn = TRUE
  /\ pending = FALSE /\ inflight = FALSE /\ seen = "none"

\* herdr moves the session to another pane. With MoveReports it says so, and the event
\* asks for a pass.
Move ==
  /\ herdr \in Panetypes
  /\ herdr' \in Panetypes \ {herdr}
  /\ pending' = (pending \/ MoveReports)
  /\ UNCHANGED <<env, rec, followed, ended, conn, inflight, seen>>

\* The harness ends and herdr lists no pane for the session.
Leave ==
  /\ herdr \in Panetypes
  /\ herdr' = "none"
  /\ pending' = (pending \/ MoveReports)
  /\ UNCHANGED <<env, rec, followed, ended, conn, inflight, seen>>

\* The adapter says hello, which opens its connection. Its pane comes from the
\* environment herdr set at the harness's start, so a moved session still names the old
\* pane. The guard keeps what herdr reported; without it the hello writes env back. Any
\* hello clears the ended mark and asks for a pass.
Hello ==
  /\ ~inflight
  /\ (IF HelloGuard /\ followed THEN rec' = rec ELSE rec' = env)
  /\ followed' = followed
  /\ ended' = FALSE
  /\ conn' = TRUE
  /\ pending' = TRUE
  /\ UNCHANGED <<herdr, env, inflight, seen>>

\* The last connection closes, which asks for a pass: no watcher is left for the
\* session's children, and none for its own pane either.
Disconnect ==
  /\ conn
  /\ conn' = FALSE
  /\ pending' = TRUE
  /\ UNCHANGED <<herdr, env, rec, followed, ended, inflight, seen>>

\* An observer connects, which asks for a pass before it reads the fleet.
Observe ==
  /\ pending' = TRUE
  /\ UNCHANGED <<herdr, env, rec, followed, ended, conn, inflight, seen>>

\* A pass reads herdr. The write comes after the await.
PassRead ==
  /\ pending /\ ~inflight
  /\ inflight' = TRUE
  /\ pending' = FALSE
  /\ seen' = herdr
  /\ UNCHANGED <<herdr, env, rec, followed, ended, conn>>

\* herdr does not answer, so the record keeps what it had.
PassFail ==
  PassFails /\ inflight
  /\ inflight' = FALSE
  /\ UNCHANGED <<herdr, env, rec, followed, ended, conn, pending, seen>>

\* The pass writes what it read. A pane herdr listed is followed, and a session herdr
\* lists in no pane, with no connection open, is recorded as ended.
PassWrite ==
  /\ inflight
  /\ IF seen /= "none"
       THEN rec' = seen /\ followed' = (seen /= env) /\ ended' = FALSE
       ELSE IF ~conn /\ rec /= "none" /\ RecordsEnd
              THEN ended' = TRUE /\ rec' = rec /\ followed' = followed
              ELSE UNCHANGED <<rec, followed, ended>>
  /\ inflight' = FALSE
  /\ UNCHANGED <<herdr, env, conn, pending, seen>>

Next == Move \/ Leave \/ Hello \/ Disconnect \/ Observe \/ PassRead \/ PassFail \/ PassWrite

Spec == Init /\ [][Next]_vars

\* Settled means no pass is owed and none is in flight. Once settled, a session herdr
\* reports in a pane has that pane on its record. This breaks when herdr moves a session
\* without reporting it, and when a pass asks a herdr that does not answer.
SettledNamesHerdr == (~pending /\ ~inflight /\ herdr /= "none") => rec = herdr

\* Once a pass followed the session away from the pane its environment names, a hello
\* that still names that pane does not write it back.
HelloDoesNotUndo == followed => rec /= env

\* A session herdr lists in no pane, with no connection open, is settled as ended.
EndedSettled == (~pending /\ ~inflight /\ herdr = "none" /\ ~conn) => ended

\* A connection open for a session means the session runs, so its record does not say
\* the pane closed.
ConnectedNeverEnded == conn => ~ended
====
