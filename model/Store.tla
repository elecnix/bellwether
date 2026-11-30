---- MODULE Store ----
\* How a machine's Bellwether home is written, and how an upgrade or a rollback
\* meets what another release left (docs/storage.md). Written before the store
\* it proposes, because the layout of the home is a mutation and the windows it
\* opens are the ones a person cannot see.
\*
\* Today every piece of state is a JSON file replaced whole: a parent record and
\* its children in one file, the outbox in another, an exited child's archive
\* beside it. A rename makes one file whole or not at all, and nothing makes two
\* files agree. One status change on a record that held 358 children rewrote
\* 1.4 MB (issue #448), and a crash between a parent record and its archive
\* entry leaves the child in one place and not the other.
\*
\* The store this spec states is one SQLite database under the home, a child to
\* a row, and a transaction around each change, so several rows move together
\* or not at all. Three conditions carry it, and a configuration turns each off
\* alone:
\*   SoleWriter     a daemon that finds another one alive on the home waits
\*   RowsAtomic     one transaction carries every row of one change
\*   ExportOnDrain  a clean stop writes the JSON layout a release that predates
\*                  the store reads, so installing that release afterwards
\*                  starts on what the home holds now
EXTENDS Naturals, FiniteSets

CONSTANTS SoleWriter, RowsAtomic, ExportOnDrain,
          Rows,       \* the rows a store holds, such as a parent record and its archive index
          MaxVersion

VARIABLES format,     \* "json" for a release that predates the store, "sqlite" once the store is made
          daemons,    \* how many daemons hold this home now
          durable,    \* the store's version, whatever the format
          row,        \* [Rows -> version of that row's copy in the store]
          torn,       \* a change whose rows a crash left disagreeing, which only a file store can leave
          snapshot,   \* [Rows -> version of the row in the JSON layout a rollback starts on]
          snapVersion,\* the version the snapshot as a whole shows
          lastDrain,  \* the store's version when its daemon last stopped cleanly
          downgraded  \* a person has gone back to the release that predates the store

vars == <<format, daemons, durable, row, torn, snapshot, snapVersion, lastDrain, downgraded>>

Init ==
  /\ format = "json"
  /\ daemons = 0
  /\ durable = 0
  /\ row = [r \in Rows |-> 0]
  /\ torn = FALSE
  /\ snapshot = [r \in Rows |-> 0]
  /\ snapVersion = 0
  /\ lastDrain = 0
  /\ downgraded = FALSE

\* A daemon from the release that made the store finds the home and no daemon
\* in it, which the lock file and the daemon.starting marker keep. It starts a
\* store on its first change, at `Upgrade`.
NewStart ==
  /\ daemons = 0
  /\ daemons' = 1
  /\ UNCHANGED <<format, durable, row, torn, snapshot, snapVersion, lastDrain, downgraded>>

\* A daemon from the release before the store. With SoleWriter it waits until
\* no other daemon holds the home; without it, it opens the home beside one,
\* which is what the lock file and the daemon.starting marker keep from
\* happening.
OldStart ==
  /\ (SoleWriter => daemons = 0)
  /\ daemons' = daemons + 1
  /\ UNCHANGED <<format, durable, row, torn, snapshot, snapVersion, lastDrain, downgraded>>

\* The new daemon makes the store out of what the JSON layout holds, in one
\* transaction. An older release has no reader for a SQLite file, so a daemon
\* of an older release that finds one does not open the home: it says which
\* release can. That refusal is why this step has no condition to turn off.
Upgrade ==
  /\ daemons > 0
  /\ format = "json"
  /\ format' = "sqlite"
  /\ durable' = durable + 1
  /\ UNCHANGED <<daemons, row, torn, snapshot, snapVersion, lastDrain, downgraded>>

\* One change, one row, committed. It takes a version of its own, which is how
\* the store orders two changes that arrived together. A change waits for the
\* store: the JSON home a release before the store wrote is copied at `Upgrade`.
Write ==
  /\ format = "sqlite"
  /\ daemons > 0
  /\ durable < MaxVersion
  /\ \E r \in Rows : row' = [row EXCEPT ![r] = durable + 1]
  /\ durable' = durable + 1
  /\ UNCHANGED <<format, daemons, torn, snapshot, snapVersion, lastDrain, downgraded>>

\* Two rows move together, as a spawn writes a parent record and its child's
\* entry, or a prune writes an archive entry and its index.
Multi ==
  /\ format = "sqlite"
  /\ daemons > 0
  /\ durable < MaxVersion
  /\ \E r1, r2 \in Rows :
       /\ r1 # r2
       /\ row' = [row EXCEPT ![r1] = durable + 1, ![r2] = durable + 1]
  /\ durable' = durable + 1
  /\ UNCHANGED <<format, daemons, torn, snapshot, snapVersion, lastDrain, downgraded>>

\* The same change on a home written one file after another, with a crash in
\* the middle: one row shows the change and the other does not.
MultiCrash ==
  /\ ~RowsAtomic
  /\ format = "sqlite"
  /\ daemons > 0
  /\ durable < MaxVersion
  /\ \E r1, r2 \in Rows :
       /\ r1 # r2
       /\ row' = [row EXCEPT ![r1] = durable + 1]
       /\ torn' = TRUE
  /\ durable' = durable + 1
  /\ UNCHANGED <<format, daemons, snapshot, snapVersion, lastDrain, downgraded>>

\* A daemon stops without draining: the lock file names a pid no longer alive,
\* and the next daemon takes it. With RowsAtomic the home shows every committed
\* change, or none of a change.
Crash ==
  /\ daemons > 0
  /\ daemons' = daemons - 1
  /\ UNCHANGED <<format, durable, row, torn, snapshot, snapVersion, lastDrain, downgraded>>

\* A clean stop. With ExportOnDrain it writes the JSON layout, and that layout
\* shows what the store holds now. Without it the JSON on disk stays as the
\* upgrade copied it, and installing the older release afterwards starts on a
\* home that has forgotten every change since.
Drain ==
  /\ daemons > 0
  /\ daemons' = daemons - 1
  /\ lastDrain' = durable
  /\ IF ExportOnDrain
     THEN snapshot' = row /\ snapVersion' = durable
     ELSE UNCHANGED <<snapshot, snapVersion>>
  /\ UNCHANGED <<format, durable, row, torn, downgraded>>

\* A person goes back to the older release, which installs its own code and
\* runs `bellwether drain` from the newer one. What the older daemon reads is
\* the JSON layout, which is the snapshot.
Downgrade ==
  /\ ~downgraded
  /\ daemons = 0
  /\ downgraded' = TRUE
  /\ UNCHANGED <<format, daemons, durable, row, torn, snapshot, snapVersion, lastDrain>>

Next == NewStart \/ OldStart \/ Upgrade \/ Write \/ Multi \/ MultiCrash \/ Crash \/ Drain \/ Downgrade

Spec == Init /\ [][Next]_vars

\* One home, one daemon writing it.
OneWriter == daemons <= 1

\* The rows of one change agree: a crash leaves them all moved or none moved.
PairAtomic == ~torn

\* A rollback starts on what the home held when its daemon last stopped cleanly.
RollbackCurrent == downgraded => snapVersion = lastDrain

TypeOK ==
  /\ format \in {"json", "sqlite"}
  /\ daemons \in (0 .. 2)
  /\ durable \in (0 .. MaxVersion)
  /\ row \in [Rows -> (0 .. MaxVersion)]
  /\ torn \in BOOLEAN
  /\ snapshot \in [Rows -> (0 .. MaxVersion)]
  /\ snapVersion \in (0 .. MaxVersion)
  /\ lastDrain \in (0 .. MaxVersion)
  /\ downgraded \in BOOLEAN

====
