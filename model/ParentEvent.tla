---- MODULE ParentEvent ----
\* One child event on its way to a parent's session (issue #77). The daemon's
\* outbox holds the entry unread, and it hands the adapter every entry the
\* outbox still calls unread. The two directions of the socket are apart, so a
\* publish the daemon wrote before it read a receipt reaches the adapter after
\* it settled that entry. The adapter keeps its own view of what the parent has
\* not seen, and the channel resends whatever that view holds once the parent's
\* pane reads idle. A crossing publish puts the settled entry back in that
\* view, so the resend pushes it again, and one receipt's text enters the
\* parent's conversation twice.
\*
\* The fix is the adapter's settled set. Once the adapter settled a receipt,
\* no publish and no hello replay brings that entry back into its view.
\* SettleIgnored is the adapter before the fix.
\*
\* QueuedCopySurvivesRestart stands for the window Watch.tla calls
\* RestartWhileQueued: a copy the harness still queues when the adapter process
\* ends, and the hello replay that pushes it again because no delivery line
\* reached the transcript yet. The transcript check at a hello settles a
\* delivery and not a queued copy, so this spec shows that window in a
\* configuration of its own rather than mixing it into the fix's verdict.
EXTENDS Naturals, Sequences

CONSTANTS SettleIgnored,             \* the adapter has no settled set, as before issue #77
          QueuedCopySurvivesRestart, \* a copy the ended adapter queued stays in the harness
          ReplayAllowed              \* a new adapter process says hello, and its replay offers the entry

VARIABLES
  outbox,      \* the daemon's outbox says the entry is unread
  view,        \* the adapter holds the entry in its unread view
  pushed,      \* this adapter process pushed the entry, which is its `sent` set
  resent,      \* this adapter process already resent it once at idle
  queued,      \* copies in the harness's queue, not yet in the parent's conversation
  entered,     \* times the entry entered the parent's conversation
  settled,     \* the adapter settled this receipt
  idle,        \* the parent's own pane reads idle, which is when the adapter resends
  toAdapter,   \* publish frames the daemon wrote, oldest first
  toDaemon     \* receipt frames the adapter wrote, oldest first

vars == <<outbox, view, pushed, resent, queued, entered, settled, idle, toAdapter, toDaemon>>

Init ==
  /\ outbox = TRUE /\ view = FALSE /\ pushed = FALSE /\ resent = FALSE
  /\ queued = 0 /\ entered = 0 /\ settled = FALSE /\ idle = FALSE
  /\ toAdapter = <<>> /\ toDaemon = <<>>

\* The child reports: the watcher offers the entry, and the daemon publishes
\* every entry its outbox still calls unread. This line is written before or
\* after the daemon reads the receipt, and reaches the adapter either way.
Publish ==
  /\ outbox
  /\ Len(toAdapter) < 2
  /\ toAdapter' = Append(toAdapter, "publish")
  /\ UNCHANGED <<outbox, view, pushed, resent, queued, entered, settled, idle, toDaemon>>

\* The adapter reads a publish. An entry whose receipt it settled stays out,
\* which is the fix, and an entry it already pushed stays out too, as `sent`
\* decides. Otherwise it queues one copy and pushes it.
ReadPublish ==
  /\ Len(toAdapter) > 0
  /\ toAdapter' = Tail(toAdapter)
  \* The client's view takes the entry back, and `sent` keeps the channel from
  \* pushing it again there; the resend is what repeats it.
  /\ IF (SettleIgnored \/ ~settled)
     THEN view' = TRUE
     ELSE view' = view
  /\ IF (SettleIgnored \/ ~settled) /\ ~pushed /\ queued < 2
     THEN pushed' = TRUE /\ queued' = queued + 1
     ELSE pushed' = pushed /\ queued' = queued
  /\ UNCHANGED <<outbox, resent, entered, settled, idle, toDaemon>>

\* The adapter finished pushing the entry, so its view holds nothing.
Enter ==
  /\ view
  /\ view' = FALSE
  /\ UNCHANGED <<outbox, pushed, resent, queued, entered, settled, idle, toAdapter, toDaemon>>

\* The model takes one queued copy into the conversation. The channel's scan
\* sees the delivery line, settles the receipt, sends it to the daemon, and
\* drops the entry from the adapter's view.
Take ==
  /\ queued > 0
  /\ queued' = queued - 1
  /\ entered' = entered + 1
  /\ settled' = TRUE
  /\ view' = FALSE
  /\ toDaemon' = IF settled \/ Len(toDaemon) > 0 THEN toDaemon ELSE Append(toDaemon, "receipt")
  /\ UNCHANGED <<outbox, pushed, resent, idle, toAdapter>>

\* The daemon reads the receipt, which settles the outbox entry.
ReadReceipt ==
  /\ Len(toDaemon) > 0
  /\ toDaemon' = Tail(toDaemon)
  /\ outbox' = FALSE
  /\ UNCHANGED <<view, pushed, resent, queued, entered, settled, idle, toAdapter>>

\* The parent's turn ends and its pane reads idle. The turn is the one the
\* event started, so the entry reached the conversation first.
Idle ==
  /\ ~idle /\ entered > 0
  /\ idle' = TRUE
  /\ UNCHANGED <<outbox, view, pushed, resent, queued, entered, settled, toAdapter, toDaemon>>

\* A push that never reached the model leaves its receipt unread, and the
\* channel sends it once more when the parent is idle. What this resends is
\* the adapter's own unread view, and a crossing publish is what puts an entry
\* the parent already read back in it.
Resend ==
  /\ idle /\ view /\ ~resent /\ queued < 2
  /\ view' = FALSE /\ resent' = TRUE /\ queued' = queued + 1
  /\ UNCHANGED <<outbox, pushed, entered, settled, idle, toAdapter, toDaemon>>

\* The adapter's process ends and a new one says hello, which replays what the
\* daemon still calls unread. A settled receipt stays out, and the replay's
\* copy is the only one when the harness dropped the ended process's queue.
Replay ==
  /\ ReplayAllowed
  /\ outbox
  /\ (SettleIgnored \/ ~settled)
  /\ queued < 2
  /\ (IF QueuedCopySurvivesRestart THEN queued' = queued + 1 ELSE queued' = 1)
  /\ pushed' = TRUE
  /\ view' = FALSE /\ resent' = FALSE
  /\ UNCHANGED <<outbox, entered, settled, idle, toAdapter, toDaemon>>

Next == Publish \/ ReadPublish \/ Enter \/ Take \/ ReadReceipt \/ Idle \/ Resend \/ Replay

Spec == Init /\ [][Next]_vars

\* One receipt's text enters the parent's conversation at most once.
EventEnteredOnce == entered <= 1

TypeOK ==
  /\ outbox \in BOOLEAN /\ view \in BOOLEAN /\ settled \in BOOLEAN /\ idle \in BOOLEAN
  /\ pushed \in BOOLEAN /\ resent \in BOOLEAN
  /\ queued \in 0..2 /\ entered \in 0..2
====
