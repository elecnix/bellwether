---- MODULE ChannelConfig ----
\* The machine's channel list moving from the 0.1.25 text file to the JSON
\* config (issue #572), and the two writers it has: the daemon's migration and
\* `bellwether channels add`. Both read a copy of the config, then write it
\* whole, so two writers that read the same copy and both write lose one of
\* the two changes. The lock and the temporary-file rename are what rule that
\* out, and the migration deletes the text file only once the config reads
\* back with its lines.
\*
\* The questions are which sequence loses an entry, which doubles one, and
\* which deletes the file a 0.1.25 daemon still reads at every launch. Each is
\* a bug one flag below turns on:
\*
\*   Unlocked        a writer that does not take the lock
\*   NoDedupe        a migration that adds a line the config already holds
\*   DeleteEarly     a migration that deletes the text file before it writes
\*   CommandDeletes  `channels add` that deletes the text file without first
\*                   handing over a 0.1.25 daemon
EXTENDS Naturals, FiniteSets

CONSTANTS Entries,   \* every entry an actor can write, such as "server:example-inbox"
          Start,     \* the lines the 0.1.25 text file holds at the upgrade
          Written,   \* every entry any actor can have written, for NoLoss
          Unlocked, NoDedupe, DeleteEarly, CommandDeletes

Actors == {"daemon", "command"}
Nobody == "nobody"

VARIABLES
  legacy,     \* the lines the 0.1.25 text file holds now
  config,     \* Entries -> how many times the config lists the entry, 0, 1 or 2
  oldDaemon,  \* a 0.1.25 daemon runs here, which reads the text file at every launch
  deleted,    \* the lines a deletion took out of the text file
  holder,     \* Actors \cup {Nobody}: who holds the write lock
  view,       \* Actors -> the copy each actor read, config as it was then
  phase       \* Actors -> "idle" (holding nothing), "read" (holding a copy), "done"

vars == <<legacy, config, oldDaemon, deleted, holder, view, phase>>

Zero == [e \in Entries |-> 0]

Init ==
  /\ legacy = Start
  /\ config = Zero
  /\ oldDaemon = TRUE
  /\ deleted = {}
  /\ holder = Nobody
  /\ view = [a \in Actors |-> Zero]
  /\ phase = [a \in Actors |-> "idle"]

\* The 0.1.26 client hands the daemon over. Only then may anything delete the
\* text file, because a 0.1.25 daemon reads it at every launch.
HandOver ==
  /\ oldDaemon
  /\ oldDaemon' = FALSE
  /\ UNCHANGED <<legacy, config, deleted, holder, view, phase>>

\* A 0.1.25 command appends a line to the text file, which is what makes the
\* migration's first read see a file the config has not taken yet.
OldCommand(e) ==
  /\ oldDaemon
  /\ holder = Nobody
  /\ legacy' = legacy \cup {e}
  /\ UNCHANGED <<config, oldDaemon, deleted, holder, view, phase>>

\* A reader takes a copy of the config. The code takes the lock first, and a
\* lock whose holder is gone is taken over.
Take(a) ==
  /\ phase[a] = "idle"
  /\ (Unlocked \/ holder = Nobody)
  /\ holder' = a
  /\ view' = [view EXCEPT ![a] = config]
  /\ phase' = [phase EXCEPT ![a] = "read"]
  /\ UNCHANGED <<legacy, config, oldDaemon, deleted>>

\* The daemon's migration writes its copy plus the text file's lines. With
\* NoDedupe it adds a line the copy already holds, which the next pass adds
\* again.
Merge(v) ==
  [e \in Entries |->
    IF NoDedupe
      THEN v[e] + (IF e \in legacy THEN 1 ELSE 0)
      ELSE (IF e \in legacy \/ v[e] > 0 THEN 1 ELSE 0)]

DaemonWrite ==
  /\ phase["daemon"] = "read"
  /\ config' = Merge(view["daemon"])
  /\ phase' = [phase EXCEPT !["daemon"] = "done"]
  /\ UNCHANGED <<legacy, oldDaemon, deleted, holder, view>>

\* The daemon deletes the text file once the config holds every line of it,
\* reads the config back first, and unlocks after. DeleteEarly is the code
\* that deletes from what it meant to write instead of what it read back.
DaemonDelete ==
  /\ phase["daemon"] = "done"
  /\ oldDaemon = FALSE
  /\ (DeleteEarly \/ \A e \in Entries : (e \in legacy => config[e] > 0))
  /\ legacy' = {}
  /\ deleted' = deleted \cup legacy
  /\ holder' = Nobody
  /\ phase' = [phase EXCEPT !["daemon"] = "idle"]
  /\ UNCHANGED <<config, oldDaemon, view>>

\* `bellwether channels add HARNESS ENTRY` writes one entry from its copy.
CommandWrite(e) ==
  /\ phase["command"] = "read"
  /\ config' = [f \in Entries |->
    IF NoDedupe
      THEN view["command"][f] + (IF f = e THEN 1 ELSE 0)
      ELSE (IF f = e \/ view["command"][f] > 0 THEN 1 ELSE 0)]
  /\ phase' = [phase EXCEPT !["command"] = "done"]
  /\ UNCHANGED <<legacy, oldDaemon, deleted, holder, view>>

\* The command before its write: the code hands a 0.1.25 daemon over first,
\* and only then deletes the file. CommandDeletes is the command that deletes
\* while that daemon still reads the file.
CommandCleanup ==
  /\ phase["command"] = "read"
  /\ (CommandDeletes \/ oldDaemon = FALSE)
  /\ (DeleteEarly \/ \A e \in Entries : e \in legacy => view["command"][e] > 0)
  /\ legacy' = {}
  /\ deleted' = deleted \cup legacy
  /\ holder' = Nobody
  /\ phase' = [phase EXCEPT !["command"] = "idle"]
  /\ UNCHANGED <<config, oldDaemon, view>>

CommandRelease ==
  /\ phase["command"] = "done"
  /\ holder' = Nobody
  /\ phase' = [phase EXCEPT !["command"] = "idle"]
  /\ UNCHANGED <<legacy, config, oldDaemon, deleted, view>>

\* A daemon or a command that stops between its read and its write leaves the
\* lock behind and its copy unwritten. The next reader takes the stale lock.
Crash(a) ==
  /\ phase[a] \in {"read", "done"}
  /\ holder' = Nobody
  /\ phase' = [phase EXCEPT ![a] = "idle"]
  /\ UNCHANGED <<legacy, config, oldDaemon, deleted, view>>

Next ==
  \/ HandOver
  \/ \E e \in Entries : OldCommand(e) \/ CommandWrite(e)
  \/ \E a \in Actors : Take(a) \/ Crash(a)
  \/ DaemonWrite \/ DaemonDelete \/ CommandCleanup \/ CommandRelease

Spec == Init /\ [][Next]_vars

\* No entry any actor wrote is in neither file.
NoLoss == \A e \in Written : e \in legacy \/ config[e] > 0

\* The config lists an entry once, whichever writer filed it and however many
\* times the migration runs.
OnceEach == \A e \in Entries : config[e] <= 1

\* A 0.1.25 daemon still reads the text file at every launch, so the file stays
\* while it runs.
LegacyKeptWhileOld == oldDaemon = FALSE \/ legacy /= {}

\* A line leaves the text file only after the config holds it.
DeletedOnlyWhenHeld == \A e \in deleted : e \in legacy \/ config[e] > 0
====
