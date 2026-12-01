---- MODULE Watch ----
\* One watch of a watch/1 plugin (docs/design/watch-plugins.md, issue #536): the plugin
\* process the supervisor starts, the events it emits in cursor order, the daemon's one
\* store call that writes an event to the owner's inbox and commits the cursor with it,
\* the ack, the plugin's in-flight window, the adapter's push, the model's read and the
\* read receipt, the replay at a hello and its transcript check, a daemon that crashes
\* and leaves its plugin running for a while, a hand-over that stops the plugin and
\* commits what arrives during the stop, a plugin that crashes or stalls, the health
\* events, a source that ends, and the removal. Written with the plugin core.
\*
\* Five constants each turn one wrong order on, so each invariant has a calibration
\* that breaks it. The design is every constant at its first value below.
EXTENDS Naturals, FiniteSets

CONSTANTS N,                   \* how many items the source holds
          W,                   \* the in-flight window: events emitted and not yet acked
          K,                   \* the crashes after which the watch reads failing
          AckBeforeCommit,     \* the daemon acks an event before its store call. FALSE is the design.
          CursorFromEmit,      \* the cursor moves when the plugin emits, not with the event. FALSE is the design.
          TranscriptCheck,     \* a replay looks for the event in the transcript first. TRUE is the design.
          OrphanCheck,         \* a starting daemon ends a leftover plugin by pid file and start time. TRUE is the design.
          HealthEvents,        \* entering failing, stalled or done raises a health event. TRUE is the design.
          RestartWhileQueued   \* an adapter process can end while the harness still holds a copy it pushed

Items == 1..N
Stopped == {"backoff", "failing", "stalled"}

VARIABLES
  daemon,     \* "up", "draining" (a hand-over stopped it taking work) or "down"
  current,    \* the plugin process the running daemon supervises is alive
  orphans,    \* plugin processes a crashed daemon left behind, which have not seen their EOF yet
  state,      \* the watch record: "running", "backoff", "failing", "stalled", "done" or "removed"
  crashes,    \* the supervisor's crash count, kept in memory
  pos,        \* the last item the current plugin process emitted
  lo,         \* the last item the daemon read from the pipe: the frames in flight are lo+1..pos
  cursor,     \* the committed cursor, on disk
  acked,      \* the last item the plugin heard an ack for
  inbox,      \* per item, on disk: "none", "unread", "delivered" (an adapter queued it) or "read"
  queued,     \* per item, copies the harness holds and the model has not read yet
  seen,       \* per item, how many times the model read it
  adapter,    \* the owner's adapter: "up" or "down"
  health,     \* the newest health event: "none", "unread" or "read"
  told        \* the watch state the newest health event names

vars == <<daemon, current, orphans, state, crashes, pos, lo, cursor, acked, inbox, queued, seen, adapter, health, told>>

Init == /\ daemon = "up" /\ current = TRUE /\ orphans = 0 /\ state = "running" /\ crashes = 0
        /\ pos = 0 /\ lo = 0 /\ cursor = 0 /\ acked = 0
        /\ inbox = [i \in Items |-> "none"] /\ queued = [i \in Items |-> 0] /\ seen = [i \in Items |-> 0]
        /\ adapter = "down" /\ health = "none" /\ told = "none"

Max(a, b) == IF a > b THEN a ELSE b
\* Where a restart resumes. A watch/1 plugin keeps no cursor, so it is the committed one,
\* and an ack never runs ahead of it. A plugin that took an ack for an event the daemon
\* had not written would resume past it, which is the `lines` gap the design names.
Resume == Max(cursor, acked)
Alive == daemon \in {"up", "draining"}
Live == state /= "removed"
\* What a dropped adapter connection does to the inbox: an entry it queued but never
\* reported read waits for the next hello's replay.
Requeue == [i \in Items |-> IF inbox[i] = "delivered" THEN "unread" ELSE inbox[i]]
\* The health event the supervisor raises on entering a state: one coalesced entry, which
\* replaces an unread one.
Raise(s) == IF HealthEvents THEN health' = "unread" /\ told' = s ELSE UNCHANGED <<health, told>>

\* ---------------- the plugin and the store ----------------
\* The plugin emits the next item, while the window has room.
Emit == /\ daemon = "up" /\ current /\ state = "running" /\ Live
        /\ pos < N /\ pos - acked < W
        /\ pos' = pos + 1
        /\ cursor' = IF CursorFromEmit THEN pos + 1 ELSE cursor
        /\ UNCHANGED <<daemon, current, orphans, state, crashes, lo, acked, inbox, queued, seen, adapter, health, told>>
\* appendWatchEvent: the event and its cursor in one store call. An id the inbox already
\* has is dropped, and the cursor moves all the same.
Commit == /\ Alive /\ lo < pos /\ Live
          /\ lo' = lo + 1
          /\ inbox' = [inbox EXCEPT ![lo + 1] = IF @ = "none" THEN "unread" ELSE @]
          /\ cursor' = Max(cursor, lo + 1)
          /\ UNCHANGED <<daemon, current, orphans, state, crashes, pos, acked, queued, seen, adapter, health, told>>
\* The ack goes once the store call returned.
Ack == /\ Alive /\ current /\ acked < cursor /\ cursor <= pos
       /\ acked' = cursor
       /\ UNCHANGED <<daemon, current, orphans, state, crashes, pos, lo, cursor, inbox, queued, seen, adapter, health, told>>
\* The wrong order: the ack for an emitted event goes before its store call.
EarlyAck == /\ AckBeforeCommit /\ Alive /\ current /\ acked < pos
            /\ acked' = pos
            /\ UNCHANGED <<daemon, current, orphans, state, crashes, pos, lo, cursor, inbox, queued, seen, adapter, health, told>>
\* The source ends: the plugin sends done once everything it emitted is committed.
Done == /\ daemon = "up" /\ current /\ state = "running" /\ cursor = N /\ lo = pos
        /\ current' = FALSE /\ state' = "done" /\ Raise("done")
        /\ UNCHANGED <<daemon, orphans, crashes, pos, lo, cursor, acked, inbox, queued, seen, adapter>>

\* ---------------- the supervisor ----------------
\* A plugin that exits without done. The frames still in its pipe go with it, and the next
\* process sends them again from the cursor. The K-th crash reads failing.
Crash == /\ Alive /\ current /\ state = "running"
         /\ current' = FALSE /\ lo' = cursor /\ pos' = cursor
         /\ crashes' = IF crashes < K THEN crashes + 1 ELSE K
         /\ IF crashes + 1 >= K
            THEN state' = "failing" /\ Raise("failing")
            ELSE state' = "backoff" /\ UNCHANGED <<health, told>>
         /\ UNCHANGED <<daemon, orphans, cursor, acked, inbox, queued, seen, adapter>>
\* Three heartbeats of silence: the supervisor ends the process and counts a stall.
Stall == /\ daemon = "up" /\ current /\ state = "running"
         /\ current' = FALSE /\ lo' = cursor /\ pos' = cursor
         /\ state' = "stalled" /\ Raise("stalled")
         /\ UNCHANGED <<daemon, orphans, crashes, cursor, acked, inbox, queued, seen, adapter>>
\* The backoff ends, or the five-minute retry of a failing watch comes: a new process starts
\* from the committed cursor. A start out of failing or stalled says the watch runs again.
\* Without the orphan check a leftover process may still run beside it.
Start == /\ daemon = "up" /\ ~current /\ state \in Stopped
         /\ OrphanCheck => orphans = 0
         /\ current' = TRUE /\ pos' = Resume /\ lo' = Resume /\ acked' = Resume
         /\ state' = "running"
         /\ IF state \in {"failing", "stalled"} THEN Raise("running") ELSE UNCHANGED <<health, told>>
         /\ UNCHANGED <<daemon, orphans, crashes, cursor, inbox, queued, seen, adapter>>
\* watch_remove, a retirement or a person: the plugin stops and the watch is gone.
Remove == /\ daemon = "up" /\ Live
          /\ state' = "removed" /\ current' = FALSE /\ health' = "none" /\ told' = "none"
          /\ UNCHANGED <<daemon, orphans, crashes, pos, lo, cursor, acked, inbox, queued, seen, adapter>>

\* ---------------- the daemon ----------------
\* The daemon dies. Its memory goes, and its plugin lingers until it reads its EOF.
DaemonCrash == /\ Alive /\ orphans < 2
               /\ RestartWhileQueued \/ \A i \in Items : queued[i] = 0
               /\ daemon' = "down" /\ current' = FALSE
               /\ orphans' = IF current THEN orphans + 1 ELSE orphans
               /\ crashes' = 0 /\ adapter' = "down" /\ inbox' = Requeue
               /\ UNCHANGED <<state, pos, lo, cursor, acked, queued, seen, health, told>>
\* A leftover plugin sees its standard input close and exits.
OrphanExits == /\ orphans > 0 /\ orphans' = orphans - 1
               /\ UNCHANGED <<daemon, current, state, crashes, pos, lo, cursor, acked, inbox, queued, seen, adapter, health, told>>
\* A daemon takes the lock. It ends each leftover plugin whose pid, start time and command
\* match its pid file, then arms every watch on the machine from the record.
DaemonStart == /\ daemon = "down"
               /\ daemon' = "up"
               /\ orphans' = IF OrphanCheck THEN 0 ELSE orphans
               /\ state' = IF state = "running" THEN "backoff" ELSE state
               /\ UNCHANGED <<current, crashes, pos, lo, cursor, acked, inbox, queued, seen, adapter, health, told>>
\* A newer daemon hands over: the old one stops taking work and sends stop.
Drain == /\ daemon = "up" /\ daemon' = "draining"
         /\ UNCHANGED <<current, orphans, state, crashes, pos, lo, cursor, acked, inbox, queued, seen, adapter, health, told>>
\* The plugin finishes the frame in flight and exits, or the five seconds run out and the
\* daemon ends it. A frame the daemon never read is sent again from the cursor.
PluginStops == /\ daemon = "draining" /\ current
               /\ current' = FALSE /\ lo' = cursor /\ pos' = cursor
               /\ UNCHANGED <<daemon, orphans, state, crashes, cursor, acked, inbox, queued, seen, adapter, health, told>>
\* Once its plugins are gone, the old daemon exits and lets go of the lock.
DaemonExit == /\ daemon = "draining" /\ ~current
              /\ RestartWhileQueued \/ \A i \in Items : queued[i] = 0
              /\ daemon' = "down" /\ adapter' = "down" /\ inbox' = Requeue /\ crashes' = 0
              /\ UNCHANGED <<current, orphans, state, pos, lo, cursor, acked, queued, seen, health, told>>

\* ---------------- the owner's adapter and its model ----------------
AdapterHello == /\ daemon = "up" /\ adapter = "down" /\ adapter' = "up"
                /\ UNCHANGED <<daemon, current, orphans, state, crashes, pos, lo, cursor, acked, inbox, queued, seen, health, told>>
\* The adapter process ends. The harness keeps what it queued; the daemon learns nothing more.
AdapterDrop == /\ adapter = "up"
               /\ RestartWhileQueued \/ \A i \in Items : queued[i] = 0
               /\ adapter' = "down" /\ inbox' = Requeue
               /\ UNCHANGED <<daemon, current, orphans, state, crashes, pos, lo, cursor, acked, queued, seen, health, told>>
\* A push of an unread event, the first one or a replay at a hello. The adapter first looks
\* for the event id in the transcript, and an event the model already has is marked read.
Push(i) == /\ daemon = "up" /\ adapter = "up" /\ Live /\ inbox[i] = "unread" /\ queued[i] < 2
           /\ IF TranscriptCheck /\ seen[i] > 0
              THEN inbox' = [inbox EXCEPT ![i] = "read"] /\ UNCHANGED queued
              ELSE inbox' = [inbox EXCEPT ![i] = "delivered"] /\ queued' = [queued EXCEPT ![i] = @ + 1]
           /\ UNCHANGED <<daemon, current, orphans, state, crashes, pos, lo, cursor, acked, seen, adapter, health, told>>
\* The harness hands a queued copy to the model, whatever the daemon is doing.
ModelReads(i) == /\ queued[i] > 0 /\ seen[i] < 2
                 /\ queued' = [queued EXCEPT ![i] = @ - 1] /\ seen' = [seen EXCEPT ![i] = @ + 1]
                 /\ UNCHANGED <<daemon, current, orphans, state, crashes, pos, lo, cursor, acked, inbox, adapter, health, told>>
\* The transcript shows the read, and the adapter sends watch-ack read.
Receipt(i) == /\ daemon = "up" /\ adapter = "up" /\ inbox[i] = "delivered" /\ seen[i] > 0
              /\ inbox' = [inbox EXCEPT ![i] = "read"]
              /\ UNCHANGED <<daemon, current, orphans, state, crashes, pos, lo, cursor, acked, queued, seen, adapter, health, told>>
\* The owner reads the newest health event.
ReadHealth == /\ daemon = "up" /\ adapter = "up" /\ health = "unread" /\ health' = "read"
              /\ UNCHANGED <<daemon, current, orphans, state, crashes, pos, lo, cursor, acked, inbox, queued, seen, adapter, told>>

Next == Emit \/ Commit \/ Ack \/ EarlyAck \/ Done \/ Crash \/ Stall \/ Start \/ Remove
        \/ DaemonCrash \/ OrphanExits \/ DaemonStart \/ Drain \/ PluginStops \/ DaemonExit
        \/ AdapterHello \/ AdapterDrop \/ ReadHealth
        \/ \E i \in Items : Push(i) \/ ModelReads(i) \/ Receipt(i)
Spec == Init /\ [][Next]_vars

\* ---- Invariants ----
\* An item a restart would not send again is on disk: in the inbox, unread or read.
NoLoss == Live => \A i \in Items : i <= Resume => inbox[i] /= "none"
\* The model reads each event at most once.
OnceRead == \A i \in Items : seen[i] <= 1
\* The committed cursor never runs ahead of the events on disk.
CursorBehind == Live => \A i \in Items : i <= cursor => inbox[i] /= "none"
\* At most one process runs a watch, across a crash and a hand-over.
OneRunner == Live => (IF current THEN 1 ELSE 0) + orphans <= 1
\* While a daemon runs it, a watch nobody removed runs, waits out a backoff the supervisor
\* is taking, or its owner has a health event that names the state it is in.
NeverSilent == (daemon = "up" /\ Live) => (state \in {"running", "backoff"} \/ (health /= "none" /\ told = state))
====
