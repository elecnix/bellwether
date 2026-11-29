---- MODULE Observer ----
\* An observer's connection to the daemon (issue #332). Written with the change
\* that adds `observe`, the observer credential file, and the topology stream.
\*
\* An observer watches the fleet and must never act on it. The code checks the
\* connection's role before it dispatches any request (`Gate`), so no request
\* that acts reaches a tool, a relay, a report or a resume from an observing
\* connection. Each push re-reads the observer's record, so removing it ends
\* the stream before the next change reaches it (`Recheck`). And an attach
\* settles the change still pending before it reads its snapshot, so no change
\* arrives twice (`FlushFirst`).
\*
\* Three defects the model states, each shown by a configuration that turns
\* one condition off:
\*   - a dispatch that reads the role after it acted (`Gate = FALSE`),
\*   - a push that trusts the record it read at attach (`Recheck = FALSE`),
\*   - a snapshot taken ahead of a pending read (`FlushFirst = FALSE`).
EXTENDS Naturals, FiniteSets

CONSTANTS Gate,        \* the daemon checks a connection's role before dispatching a request
          Recheck,     \* each push reads the observer's record again
          FlushFirst,  \* an attach settles the pending change before its snapshot
          MaxChange,   \* the changes the configuration allows
          MaxGen,      \* the observer records a configuration can make
          Conn,        \* the connections in play
          Names        \* the observer names in play

VARIABLES
  records,     \* [Names -> generation]: 0 when no record stands; a new record takes a new token, so an old connection no longer verifies
  role,        \* [Conn -> {"none", "observer"}]: who observes, and who is another kind of client
  observedName, \* [Conn -> Names]: the name a connection observed under
  generation,  \* [Conn -> generation]: the record generation a connection presented, which is what its token hashes to
  changes,     \* the topology changes so far, as change ids
  top,         \* the newest change id
  pending,     \* TRUE while no read has seen the newest change
  base,        \* the change count the last read saw
  snap,        \* [Conn -> the changes its snapshot held]
  seen,        \* [Conn -> the changes pushed to it]
  acts,        \* the connections that dispatched a request that acts
  stoppedAt    \* [Conn -> the change count when the name it observed left the records]

vars == <<records, role, observedName, generation, changes, top, pending, base, snap, seen, acts, stoppedAt>>

Init ==
  /\ records = [n \in Names |-> 0]
  /\ role = [c \in Conn |-> "none"]
  /\ observedName = [c \in Conn |-> "n1"]
  /\ generation = [c \in Conn |-> 0]
  /\ changes = {}
  /\ top = 0
  /\ pending = FALSE
  /\ base = 0
  /\ snap = [c \in Conn |-> {}]
  /\ seen = [c \in Conn |-> {}]
  /\ acts = {}
  /\ stoppedAt = [c \in Conn |-> MaxChange + 1]

\* An observer credential is made. It takes a generation of its own, because
\* its token is new and nothing a connection presented before opens it.
Add(n) ==
  /\ n \in Names
  /\ records[n] < MaxGen
  /\ records' = [records EXCEPT ![n] = @ + 1]
  /\ UNCHANGED <<role, observedName, generation, changes, top, pending, base, snap, seen, acts, stoppedAt>>

\* The credential is removed. The generation moves, so a connection that
\* presented the old one no longer verifies. It keeps the change count at the
\* removal, so the model can say whether it heard anything after.
Remove(n) ==
  /\ n \in Names
  /\ records[n] > 0
  /\ records[n] < MaxGen
  /\ records' = [records EXCEPT ![n] = @ + 1]
  /\ stoppedAt' = [c \in Conn |-> IF role[c] = "observer" /\ observedName[c] = n /\ stoppedAt[c] = MaxChange + 1 THEN top ELSE stoppedAt[c]]
  /\ UNCHANGED <<role, observedName, generation, changes, top, pending, base, snap, seen, acts>>

\* Something in the fleet changes: a child is spawned, freed or moved, a link
\* drops, a session connects. The daemon schedules one read of it.
Change ==
  /\ pending = FALSE
  /\ top < MaxChange
  /\ changes' = changes \cup {top + 1}
  /\ top' = top + 1
  /\ pending' = TRUE
  /\ UNCHANGED <<records, role, observedName, generation, base, snap, seen, acts, stoppedAt>>

\* The scheduled read sends each observer what changed since the last read. It
\* reads the record again unless `Recheck` is off, and a connection whose name
\* is gone hears nothing.
Flush ==
  /\ pending = TRUE
  /\ base' = top
  /\ pending' = FALSE
  /\ seen' = [c \in Conn |->
        IF role[c] = "observer" /\ (Recheck => records[observedName[c]] = generation[c])
        THEN seen[c] \cup (changes \ (0 .. base))
        ELSE seen[c]]
  /\ UNCHANGED <<records, role, observedName, generation, changes, top, snap, acts, stoppedAt>>

\* A connection's first request is `observe` under a name. It becomes an
\* observer when the record holds that name, and its snapshot is the topology
\* as it stands. With `FlushFirst`, a pending change settles first: the
\* snapshot carries it, and the next read starts from it, so it never arrives
\* a second time as a push.
Attach(n) ==
  /\ n \in Names
  /\ \E c \in Conn :
       /\ role[c] = "none"
       /\ c \notin acts   \* observing is the first request on its connection
       /\ role' = [d \in Conn |-> IF d = c THEN (IF records[n] > 0 THEN "observer" ELSE "none") ELSE role[d]]
       /\ observedName' = [d \in Conn |-> IF d = c THEN n ELSE observedName[d]]
       /\ generation' = [d \in Conn |-> IF d = c THEN records[n] ELSE generation[d]]
       /\ snap' = [d \in Conn |-> IF d = c THEN changes ELSE snap[d]]
       /\ IF FlushFirst
          THEN base' = top /\ pending' = FALSE
          ELSE base' = base /\ pending' = pending
  /\ UNCHANGED <<records, changes, top, seen, acts, stoppedAt>>

\* A request that acts arrives on a connection. With `Gate`, an observer's
\* request is refused before anything dispatches. Without it, the request runs
\* and the model records the connection among those that acted.
Act(c) ==
  /\ c \in Conn
  /\ IF role[c] = "observer" /\ Gate
     THEN UNCHANGED <<acts, role>>
     ELSE acts' = acts \cup {c} /\ UNCHANGED role
  /\ UNCHANGED <<records, observedName, generation, changes, top, pending, base, snap, seen, stoppedAt>>

Next == (\E n \in Names : Add(n)) \/ (\E n \in Names : Remove(n)) \/ (\E n \in Names : Attach(n)) \/ Change \/ Flush \/ (\E c \in Conn : Act(c))

Spec == Init /\ [][Next]_vars

\* No request that acts ever dispatches on a connection that observes.
NoActingObserver == acts \cap {c \in Conn : role[c] = "observer"} = {}

\* A change reaches an observer once: in its snapshot, or as a push, never both.
SeenOnce == \A c \in Conn : seen[c] \cap snap[c] = {}

\* Every change made while an observer's record stands reaches it.
SeenAll == pending = FALSE => \A c \in Conn : (role[c] = "observer" /\ records[observedName[c]] = generation[c]) => changes \subseteq (snap[c] \cup seen[c])

\* Removing the record ends the stream: nothing that happened after the
\* removal reaches the connection.
RevokeEndsStream == \A c \in Conn : seen[c] \cap ((stoppedAt[c] + 1) .. MaxChange) = {}

TypeOK ==
  /\ records \in [Names -> (0 .. MaxGen)]
  /\ role \in [Conn -> {"none", "observer"}]
  /\ observedName \in [Conn -> Names]
  /\ generation \in [Conn -> (0 .. MaxGen)]
  /\ changes \subseteq (1 .. MaxChange)
  /\ top \in (0 .. MaxChange)
  /\ base \in (0 .. MaxChange)
  /\ snap \in [Conn -> SUBSET (1 .. MaxChange)]
  /\ seen \in [Conn -> SUBSET (1 .. MaxChange)]
  /\ acts \subseteq Conn
  /\ stoppedAt \in [Conn -> (1 .. MaxChange + 1)]

====
