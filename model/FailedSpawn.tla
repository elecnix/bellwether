------------------------------ MODULE FailedSpawn ------------------------------
\* A start of a root session as somebody's child, through agent_spawn with
\* resume, that fails and leaves its pane open (issue #1024). The child record
\* goes with the failure, so the session's own record has to name the pane, or
\* the next start finds nothing to look at. ResumeCut.tla has the starts that
\* write that record themselves.
\*
\* Constants, and what each one off shows:
\*   NamesPane     the failure writes the open pane onto the session's record   OneCopy
\*   ChecksRecord  it writes only on a record nothing changed since the look   KeepsHello
\*   NamesEarly    the child record names the session before the harness
\*                 starts, so another start finds it from then on             OneCopy
EXTENDS Integers, FiniteSets

CONSTANTS NamesPane, ChecksRecord, NamesEarly, MaxPane

VARIABLES pane, opened,
  record,  \* The pane the session's own record names, 0 for none.
  seen,    \* What the record named when the start looked at it.
  spawn,   \* none, sent, left once the undo left the pane open, held by a child that runs, or over.
  mine,    \* The pane that start opened.
  said     \* The pane of the last session that said hello by itself, 0 for none.

vars == <<pane, opened, record, seen, spawn, mine, said>>

Panes == 1..MaxPane

Init ==
  /\ pane = [p \in Panes |-> "unopened"]
  /\ opened = 0
  /\ record = 0
  /\ seen = 0
  /\ spawn = "none"
  /\ mine = 0
  /\ said = 0

Shown == \E p \in Panes : pane[p] = "session"
\* A harness that was told to start counts as a copy before herdr names its session.
Copies == Cardinality({p \in Panes : pane[p] \in {"starting", "session"}})
Unnamed == record # 0 /\ pane[record] = "starting"
\* While the child record stands, a start of the session refuses by it.
HeldByChild == spawn = "held" \/ (NamesEarly /\ spawn \in {"sent", "left"})

Spawn ==
  /\ spawn = "none" /\ ~Shown /\ ~Unnamed /\ opened < MaxPane
  /\ opened' = opened + 1
  /\ pane' = [pane EXCEPT ![opened + 1] = "starting"]
  /\ mine' = opened + 1
  /\ seen' = record
  /\ spawn' = "sent"
  /\ UNCHANGED <<record, said>>

Succeed ==
  /\ spawn = "sent" /\ pane[mine] = "session"
  /\ spawn' = "held"
  /\ UNCHANGED <<pane, opened, record, seen, mine, said>>

\* The harness stopped on a question. The undo closes the pane, or can't.
FailAsking ==
  /\ spawn = "sent" /\ pane[mine] = "starting"
  /\ \/ pane' = [pane EXCEPT ![mine] = "gone"] /\ spawn' = "over"
     \/ pane' = pane /\ spawn' = "left"
  /\ UNCHANGED <<opened, record, seen, mine, said>>

\* The child record goes, and the session's record takes the pane.
Write ==
  /\ spawn = "left"
  /\ spawn' = "over"
  /\ record' = IF NamesPane /\ (~ChecksRecord \/ record = seen) THEN mine ELSE record
  /\ UNCHANGED <<pane, opened, seen, mine, said>>

\* Somebody answers the question in the pane, and the session runs there.
Answered ==
  /\ \E p \in Panes : pane[p] = "starting" /\ pane' = [pane EXCEPT ![p] = "session"]
  /\ UNCHANGED <<opened, record, seen, spawn, mine, said>>

\* A person who sees no copy opens the session in a pane of their own, and its hello writes the record.
ByHand ==
  /\ Copies = 0 /\ opened < MaxPane
  /\ opened' = opened + 1
  /\ pane' = [pane EXCEPT ![opened + 1] = "session"]
  /\ record' = opened + 1
  /\ said' = opened + 1
  /\ UNCHANGED <<seen, spawn, mine>>

\* A later start of the root session, by any way, with every look it takes.
Resume ==
  /\ ~Shown /\ ~HeldByChild /\ ~Unnamed /\ opened < MaxPane
  /\ opened' = opened + 1
  /\ pane' = [pane EXCEPT ![opened + 1] = "starting"]
  /\ record' = opened + 1
  /\ UNCHANGED <<seen, spawn, mine, said>>

ClosePane ==
  /\ \E p \in Panes : pane[p] \in {"starting", "session"} /\ pane' = [pane EXCEPT ![p] = "gone"]
  /\ UNCHANGED <<opened, record, seen, spawn, mine, said>>

Next == Spawn \/ Succeed \/ FailAsking \/ Write \/ Answered \/ ByHand \/ Resume \/ ClosePane

Spec == Init /\ [][Next]_vars

\* A session never runs twice.
OneCopy == Copies <= 1
\* A session that came back by itself keeps the pane its hello wrote, while it runs there.
KeepsHello == said # 0 /\ pane[said] = "session" => record = said
=============================================================================
