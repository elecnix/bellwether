---- MODULE Plugin ----
\* The plugin bus: supervised and attached plugins, the three capabilities
\* (events, tools, messages), and the failures around them. Written for
\* docs/design/watch-plugins.md before the code.
\*
\* Each design condition is a CONSTANT a configuration sets to FALSE to model a
\* rejected alternative or a defect. The invariant that condition protects then
\* has a reachable breaking trace, which the verdict table lists:
\*   AtomicCommit     the event and its cursor are one store call   NoLoss
\*   Dedupe           the inbox drops an id it already holds        OnceRead
\*   NamespacedTools  a tool name is <plugin>__<tool>               ToolNameUnique
\*   CheckVisibility  a call and a message are checked              VisibilityHonored,
\*                                                                  MessageAddressed
\*   TokenCheck       an attached connection presents a grant token AuthSound
\*   OnlyWhileConnected  a disconnected plugin emits nothing        NoEventsAfterDisconnect
\*   RefuseOnDeath    a call in flight when its plugin dies is refused  NoSilentCallLoss
\*   RateLimit        the message cap is enforced                   MessageRateBounded
\*   MessageDedupe    a resent message is dropped                   MessageOnceDelivered
\*   SingleRunner     the daemon starts a watch only when none runs OneRunner
\*   ToolListPush     a list change reaches connected sessions      NoGhostTool
\*   StopOnHandover   a drain stops supervised plugins              OneRunner
\*   HealthOnDeath    a crash raises a health event                 NeverSilent
\*   ResumeDedupe     one request key resumes one session           OneResumePerRequest
\*   LiveCheck        a resume never starts a second live copy      OneLiveCopy
\*   AnswerRefusal    a refused request is always answered          RefusedRequestAnswered
\*   RecoverWorktree  a fetchable SHA comes back from its branch or PR ref
\*                                                                  RecoverableResumes
EXTENDS Naturals, FiniteSets

CONSTANTS Sessions, Supervised, Attached, Plugins, Collide,
          MaxEvent, MaxInbox, MaxIds, MaxCalls, MaxRate, MaxMsg,
          AtomicCommit, Dedupe, NamespacedTools, CheckVisibility, TokenCheck,
          OnlyWhileConnected, RefuseOnDeath, RateLimit, MessageDedupe, SplitCursor,
          SingleRunner, ToolListPush, StopOnHandover, HealthOnDeath, UniqueAnswer,
          Targets, MaxKeys, ResumeCap, Resumers, ResumeDedupe, LiveCheck, AnswerRefusal,
          WorktreeMissing, Fetchable, RecoverWorktree, ParentGone, KeepStored

ASSUME Supervised \subseteq Plugins /\ Attached \subseteq Plugins
       /\ Supervised \cap Attached = {}
       /\ Plugins # {} /\ Sessions # {}
       /\ Fetchable \subseteq WorktreeMissing

VARIABLES
  registered, removed, granted, authed, connected, running, owner, vis, visList, health, done,
  cursor, pos, emitted, stored, inflight, inbox, superseded, reads, paused,
  calls, answers, nextCall, msgs, sentIn, epoch, requests, live, dropped,
  exposed, listed,
  up, place, daemon

reg  == <<registered, removed, granted, authed, connected, running, owner, vis, visList, health, done>>
life == <<cursor, pos, emitted, stored, inflight, inbox, superseded, reads, paused>>
evs  == <<calls, answers, nextCall>>
msgv == <<msgs, sentIn, epoch>>
resv == <<requests, live, dropped>>
toolv == <<exposed, listed>>
sess == <<up, place>>
vars == <<reg, life, evs, msgv, resv, toolv, sess, daemon>>

Ids == UNION {{[p |-> p, n |-> n] : n \in 1..MaxIds} : p \in Plugins}
Machines == {"m1", "m2"}

NameOf(p) == IF NamespacedTools THEN [plugin |-> p, tool |-> p] ELSE (IF Collide THEN "t" ELSE p)
Registered == {p \in Plugins : registered[p]}
PlaceOf(p) == IF p \in Attached THEN "m1" ELSE place[owner[p]]
Visible(p, s) ==
  CASE vis[p] = "owner"    -> s = owner[p]
    [] vis[p] = "machine"  -> place[s] = PlaceOf(p)
    [] vis[p] = "sessions" -> s \in visList[p]
Live(p) == p \in Attached /\ connected[p] /\ (authed[p] \/ ~TokenCheck)
Alive(p) == (p \in Supervised /\ running[p] > 0 /\ daemon # "down") \/ Live(p)
CanEmit(p) == Alive(p) \/ (p \in Attached /\ ~OnlyWhileConnected /\ registered[p])

StoredOf(p) == {ev \in stored : ev.watch = p}
\* Retirement removed the target's worktree. A fetchable head SHA comes back from
\* the branch, or from the pull request's ref when the branch is gone.
Recoverable(t) == t \notin WorktreeMissing \/ (RecoverWorktree /\ t \in Fetchable)
StoredMax(p) == LET c == {ev.cursor : ev \in StoredOf(p)}
                IN IF c = {} THEN 0 ELSE CHOOSE n \in c : \A m \in c : m <= n
ReadAll == {id \in Ids : \E s \in Sessions : reads[s][id] > 0}

AddReg(regs, p) == [q \in Plugins |-> regs[q] \/ q = p]
RemoveReg(regs, p) == [q \in Plugins |-> regs[q] /\ q # p]
\* A tool list computed from given registration, ownership and placement, so
\* an act that changes one of them refreshes lists in the same step.
VisibleWith(q, s, owners, viss, places) ==
  CASE viss[q] = "owner"    -> s = owners[q]
    [] viss[q] = "machine"  -> places[s] = (IF q \in Attached THEN "m1" ELSE places[owners[q]])
    [] viss[q] = "sessions" -> s \in visList[q]
ListFor(regs, owners, viss, places, s) ==
  {NameOf(q) : q \in {q \in Plugins : regs[q] /\ VisibleWith(q, s, owners, viss, places)}}
CurrentList(s) == ListFor(registered, owner, vis, place, s)
RefreshList(s, l) == IF ToolListPush THEN CurrentList(s) ELSE l

Init ==
  /\ registered = [p \in Plugins |-> FALSE]
  /\ removed    = [p \in Plugins |-> FALSE]
  /\ granted    = [p \in Plugins |-> FALSE]
  /\ authed     = [p \in Plugins |-> FALSE]
  /\ connected  = [p \in Plugins |-> FALSE]
  /\ running    = [p \in Plugins |-> 0]
  /\ owner      = [p \in Plugins |-> (CHOOSE s \in Sessions : TRUE)]
  /\ vis        = [p \in Plugins |-> "owner"]
  /\ visList    = [p \in Plugins |-> {}]
  /\ health     = [p \in Plugins |-> "none"]
  /\ done       = [p \in Plugins |-> FALSE]
  /\ cursor     = [p \in Plugins |-> 0]
  /\ pos        = [p \in Plugins |-> 0]
  /\ emitted    = [p \in Plugins |-> 0]
  /\ stored     = {}
  /\ inflight   = [p \in Plugins |-> {}]
  /\ inbox      = [s \in Sessions |-> {}]
  /\ superseded = {}
  /\ reads      = [s \in Sessions |-> [id \in Ids |-> 0]]
  /\ paused     = [p \in Plugins |-> FALSE]
  /\ calls      = {}
  /\ answers    = [i \in 1..MaxCalls |-> 0]
  /\ nextCall   = 1
  /\ requests   = {}
  /\ live       = [t \in Targets |-> 0]
  /\ dropped    = {}
  /\ msgs       = {}
  /\ sentIn     = [p \in Plugins |-> 0]
  /\ epoch      = [p \in Plugins |-> 0]
  /\ exposed    = {}
  /\ listed     = [s \in Sessions |-> {}]
  /\ up         = [s \in Sessions |-> TRUE]
  /\ place      = [s \in Sessions |-> "m1"]
  /\ daemon     = "up"

\* ---- registration -------------------------------------------------------

RegisterSupervised(p, s) ==
  /\ p \in Supervised /\ ~registered[p] /\ ~removed[p]
  /\ s \in Sessions
  /\ registered' = [registered EXCEPT ![p] = TRUE]
  /\ owner' = [owner EXCEPT ![p] = s]
  /\ vis' = [vis EXCEPT ![p] = "owner"]
  /\ health' = [health EXCEPT ![p] = "pending"]
  /\ exposed' = exposed \cup {[name |-> NameOf(p), p |-> p]}
  /\ listed' = [t \in Sessions |-> IF ToolListPush
       THEN ListFor(AddReg(registered, p), [q \in Plugins |-> IF q = p THEN s ELSE owner[q]],
                    [q \in Plugins |-> IF q = p THEN "owner" ELSE vis[q]], place, t)
       ELSE listed[t]]
  /\ UNCHANGED <<resv, removed, granted, authed, connected, running, visList, done, life, evs, msgv, sess, daemon>>

GrantAttached(p) ==
  /\ p \in Attached /\ ~granted[p] /\ ~registered[p] /\ ~removed[p]
  /\ granted' = [granted EXCEPT ![p] = TRUE]
  /\ registered' = [registered EXCEPT ![p] = TRUE]
  /\ vis' = [vis EXCEPT ![p] = "machine"]
  /\ exposed' = exposed \cup {[name |-> NameOf(p), p |-> p]}
  /\ listed' = [t \in Sessions |-> IF ToolListPush
       THEN ListFor(AddReg(registered, p), owner,
                    [q \in Plugins |-> IF q = p THEN "machine" ELSE vis[q]], place, t)
       ELSE listed[t]]
  /\ UNCHANGED <<resv, removed, authed, connected, running, owner, visList, health, done, life, evs, msgv, sess, daemon>>

Attach(p) ==
  /\ p \in Attached /\ granted[p] /\ ~connected[p] /\ ~removed[p]
  /\ connected' = [connected EXCEPT ![p] = TRUE]
  /\ authed' = [authed EXCEPT ![p] = TRUE]
  /\ UNCHANGED <<resv, registered, removed, granted, running, owner, vis, visList, health, done, life, evs, msgv, toolv, sess, daemon>>

\* A wrong token on a daemon that does not check it: the connection is live
\* without authentication, which is what AuthSound refuses.
AttachBad(p) ==
  /\ p \in Attached /\ granted[p] /\ ~connected[p] /\ ~removed[p] /\ ~TokenCheck
  /\ connected' = [connected EXCEPT ![p] = TRUE]
  /\ authed' = [authed EXCEPT ![p] = FALSE]
  /\ UNCHANGED <<resv, registered, removed, granted, running, owner, vis, visList, health, done, life, evs, msgv, toolv, sess, daemon>>

\* A disconnect, and a death, lose the plugin with calls in flight. The design
\* refuses those calls with a reason.
LosePlugin(p, conn, auth) ==
  /\ connected' = [connected EXCEPT ![p] = conn]
  /\ authed' = [authed EXCEPT ![p] = auth]
  /\ running' = [running EXCEPT ![p] = IF p \in Supervised THEN @ - 1 ELSE @]
  /\ health' = [health EXCEPT ![p] = IF p \in Supervised /\ HealthOnDeath THEN "pending" ELSE @]
  /\ calls' = IF RefuseOnDeath
              THEN {[c EXCEPT !.state = "refused"] : c \in {d \in calls : d.p = p /\ d.state = "pending"}}
                   \cup {c \in calls : c.p # p \/ c.state # "pending"}
              ELSE calls
  /\ UNCHANGED <<resv, nextCall, registered, removed, granted, owner, vis, visList, done, life, answers, msgv, toolv, sess, daemon>>

Disconnect(p) ==
  /\ p \in Attached /\ connected[p]
  /\ LosePlugin(p, FALSE, FALSE)

Revoke(p) ==
  /\ p \in Attached /\ granted[p]
  /\ granted' = [granted EXCEPT ![p] = FALSE]
  /\ registered' = [registered EXCEPT ![p] = FALSE]
  /\ exposed' = {e \in exposed : e.p # p}
  /\ listed' = [t \in Sessions |-> IF ToolListPush THEN ListFor(RemoveReg(registered, p), owner, vis, place, t) ELSE listed[t]]
  /\ connected' = [connected EXCEPT ![p] = FALSE]
  /\ authed' = [authed EXCEPT ![p] = FALSE]
  /\ calls' = IF RefuseOnDeath
              THEN {[c EXCEPT !.state = "refused"] : c \in {d \in calls : d.p = p /\ d.state = "pending"}}
                   \cup {c \in calls : c.p # p \/ c.state # "pending"}
              ELSE calls
  /\ UNCHANGED <<resv, nextCall, removed, running, owner, vis, visList, health, done, life, answers, msgv, toolv, sess, daemon>>

\* ---- supervised life ----------------------------------------------------

Start(p) ==
  /\ p \in Supervised /\ registered[p] /\ daemon = "up" /\ ~removed[p] /\ ~done[p]
  /\ running[p] < (IF SingleRunner THEN 1 ELSE 2)
  /\ running' = [running EXCEPT ![p] = @ + 1]
  /\ UNCHANGED <<resv, registered, removed, granted, authed, connected, owner, vis, visList, health, done, life, evs, msgv, toolv, sess, daemon>>

Crash(p) ==
  /\ p \in Supervised /\ running[p] > 0 /\ ~done[p]
  /\ LosePlugin(p, connected[p], authed[p])

Restart(p) ==
  /\ p \in Supervised /\ registered[p] /\ running[p] = 0 /\ health[p] = "pending" /\ ~removed[p]
  /\ running' = [running EXCEPT ![p] = 1]
  /\ health' = [health EXCEPT ![p] = "none"]
  /\ UNCHANGED <<resv, registered, removed, granted, authed, connected, owner, vis, visList, done, life, evs, msgv, toolv, sess, daemon>>

Done(p) ==
  /\ p \in Supervised /\ registered[p] /\ ~done[p]
  /\ done' = [done EXCEPT ![p] = TRUE]
  /\ health' = [health EXCEPT ![p] = "none"]
  /\ running' = [running EXCEPT ![p] = 0]
  /\ calls' = {[c EXCEPT !.state = "refused"] : c \in {d \in calls : d.p = p /\ d.state = "pending"}}
              \cup {c \in calls : c.p # p \/ c.state # "pending"}
  /\ UNCHANGED <<resv, nextCall, registered, removed, granted, authed, connected, owner, vis, visList, life, answers, msgv, toolv, sess, daemon>>

RemoveWatch(p) ==
  /\ p \in Supervised /\ registered[p]
  /\ removed' = [removed EXCEPT ![p] = TRUE]
  /\ registered' = [registered EXCEPT ![p] = FALSE]
  /\ exposed' = {e \in exposed : e.p # p}
  /\ listed' = [t \in Sessions |-> IF ToolListPush THEN ListFor(RemoveReg(registered, p), owner, vis, place, t) ELSE listed[t]]
  /\ running' = [running EXCEPT ![p] = 0]
  /\ calls' = {[c EXCEPT !.state = "refused"] : c \in {d \in calls : d.p = p /\ d.state = "pending"}}
              \cup {c \in calls : c.p # p /\ c.state # "pending"}
  /\ UNCHANGED <<resv, granted, authed, connected, owner, vis, visList, health, done, life, answers, nextCall, msgv, sess, daemon>>

CollectOrphan(p) ==
  /\ p \in Supervised /\ running[p] = 1 /\ SingleRunner /\ daemon = "up"
  /\ running' = [running EXCEPT ![p] = 0]
  /\ health' = [health EXCEPT ![p] = IF HealthOnDeath THEN "pending" ELSE @]
  /\ calls' = IF RefuseOnDeath
              THEN {[c EXCEPT !.state = "refused"] : c \in {d \in calls : d.p = p /\ d.state = "pending"}}
                   \cup {c \in calls : c.p # p \/ c.state # "pending"}
              ELSE calls
  /\ UNCHANGED <<resv, registered, removed, granted, authed, connected, owner, vis, visList, done, life, answers, nextCall, msgv, toolv, sess, daemon>>

StartOverOrphan(p) ==
  /\ p \in Supervised /\ running[p] = 1 /\ ~StopOnHandover /\ daemon = "up"
  /\ running' = [running EXCEPT ![p] = @ + 1]
  /\ UNCHANGED <<resv, registered, removed, granted, authed, connected, owner, vis, visList, health, done, life, evs, msgv, toolv, sess, daemon>>

\* ---- events -------------------------------------------------------------

\* A stored event leaves an inbox only by its read or by coalescing. A daemon
\* that drops one silently is the defect this guards against.
DropUnread ==
  /\ ~KeepStored
  /\ \E s \in Sessions :
     /\ \E ev \in inbox[s] :
       /\ inbox' = [inbox EXCEPT ![s] = @ \ {ev}]
  /\ UNCHANGED <<reg, cursor, pos, emitted, stored, inflight, superseded, reads, paused, evs, msgv, resv, toolv, sess, daemon>>

Coalesce(ib, ev) == ib \ {o \in ib : o.watch = ev.watch /\ o.key = ev.key /\ o.id # ev.id}
SupersededBy(ib, ev) == {o.id : o \in {q \in ib : q.watch = ev.watch /\ q.key = ev.key /\ q.id # ev.id}}

NewEvent(p) == [watch |-> p, id |-> [p |-> p, n |-> emitted[p] + 1],
                cursor |-> emitted[p] + 1, key |-> "ci", live |-> Alive(p)]

AtomicEmit(p) ==
  /\ AtomicCommit /\ CanEmit(p) /\ ~paused[p] /\ emitted[p] < MaxEvent /\ ~removed[p]
  /\ LET ev == NewEvent(p)
     IN /\ pos' = [pos EXCEPT ![p] = @ + 1]
        /\ cursor' = [cursor EXCEPT ![p] = @ + 1]
        /\ emitted' = [emitted EXCEPT ![p] = @ + 1]
        /\ stored' = stored \cup {ev}
        /\ inbox' = [inbox EXCEPT ![owner[p]] = Coalesce(@ \cup {ev}, ev)]
        /\ superseded' = superseded \cup SupersededBy(inbox[owner[p]], ev)
  /\ UNCHANGED <<resv, reg, inflight, reads, paused, evs, msgv, toolv, sess, daemon>>

EmitAdvance(p) ==
  /\ ~AtomicCommit /\ CanEmit(p) /\ ~paused[p] /\ emitted[p] < MaxEvent /\ ~removed[p]
  /\ LET ev == NewEvent(p)
     IN /\ pos' = [pos EXCEPT ![p] = @ + 1]
        /\ emitted' = [emitted EXCEPT ![p] = @ + 1]
        /\ inflight' = [inflight EXCEPT ![p] = @ \cup {ev}]
        /\ cursor' = [cursor EXCEPT ![p] = @ + (IF SplitCursor THEN 1 ELSE 0)]
  /\ UNCHANGED <<resv, registered, removed, granted, authed, connected, running, owner, vis, visList, health, done, stored, inbox, superseded, reads, paused, evs, msgv, toolv, sess, daemon>>

StoreInFlight(p) ==
  /\ ~AtomicCommit /\ \E ev \in inflight[p] :
       /\ cursor' = [cursor EXCEPT ![p] = ev.cursor]
       /\ stored' = stored \cup {ev}
       /\ inbox' = [inbox EXCEPT ![owner[p]] = Coalesce(@ \cup {ev}, ev)]
       /\ superseded' = superseded \cup SupersededBy(inbox[owner[p]], ev)
       /\ inflight' = [inflight EXCEPT ![p] = @ \ {ev}]
  /\ UNCHANGED <<resv, registered, removed, granted, authed, connected, running, owner, vis, visList, health, done, pos, emitted, reads, paused, evs, msgv, toolv, sess, daemon>>

CrashInFlight(p) ==
  /\ ~AtomicCommit /\ inflight[p] # {}
  /\ inflight' = [inflight EXCEPT ![p] = {}]
  /\ UNCHANGED <<resv, registered, removed, granted, authed, connected, running, owner, vis, visList, health, done, cursor, pos, emitted, stored, inbox, superseded, reads, paused, evs, msgv, toolv, sess, daemon>>

Redeliver(p) ==
  /\ Alive(p) /\ StoredOf(p) # {}
  /\ \E ev \in StoredOf(p) :
       IF Dedupe
       THEN /\ inbox' = inbox
            /\ superseded' = superseded
       ELSE /\ inbox' = [inbox EXCEPT ![owner[p]] = @ \cup {ev}]
            /\ superseded' = superseded
  /\ UNCHANGED <<resv, registered, removed, granted, authed, connected, running, owner, vis, visList, health, done, cursor, pos, emitted, inflight, stored, reads, paused, evs, msgv, toolv, sess, daemon>>

Pause(p) ==
  /\ p \in Plugins /\ Alive(p) /\ ~paused[p]
  /\ Cardinality(inbox[owner[p]]) >= MaxInbox
  /\ paused' = [paused EXCEPT ![p] = TRUE]
  /\ UNCHANGED <<resv, registered, removed, granted, authed, connected, running, owner, vis, visList, health, done, cursor, pos, emitted, stored, inflight, inbox, superseded, reads, evs, msgv, toolv, sess, daemon>>

Resume(p) ==
  /\ p \in Plugins /\ paused[p]
  /\ Cardinality(inbox[owner[p]]) < MaxInbox
  /\ paused' = [paused EXCEPT ![p] = FALSE]
  /\ UNCHANGED <<resv, registered, removed, granted, authed, connected, running, owner, vis, visList, health, done, cursor, pos, emitted, stored, inflight, inbox, superseded, reads, evs, msgv, toolv, sess, daemon>>

ReadEvent(s) ==
  /\ up[s]
  /\ \E ev \in inbox[s] :
       /\ inbox' = [inbox EXCEPT ![s] = @ \ {ev}]
       /\ reads' = [reads EXCEPT ![s][ev.id] = @ + 1]
  /\ UNCHANGED <<resv, reg, cursor, pos, emitted, stored, inflight, superseded, paused, evs, msgv, toolv, sess, daemon>>

\* ---- sessions and machines ---------------------------------------------

SessionDown(s) ==
  /\ up[s]
  /\ up' = [up EXCEPT ![s] = FALSE]
  /\ UNCHANGED <<resv, reg, life, evs, msgv, toolv, place, daemon>>

SessionUp(s) ==
  /\ ~up[s]
  /\ up' = [up EXCEPT ![s] = TRUE]
  /\ UNCHANGED <<resv, reg, life, evs, msgv, toolv, place, daemon>>

Teleport(s) ==
  /\ place[s] = "m1"
  /\ place' = [place EXCEPT ![s] = "m2"]
  /\ listed' = [t \in Sessions |-> IF ToolListPush THEN ListFor(registered, owner, vis, place', t) ELSE listed[t]]
  /\ UNCHANGED <<resv, reg, life, evs, msgv, exposed, up, daemon>>

TeleportBack(s) ==
  /\ place[s] = "m2"
  /\ place' = [place EXCEPT ![s] = "m1"]
  /\ listed' = [t \in Sessions |-> IF ToolListPush THEN ListFor(registered, owner, vis, place', t) ELSE listed[t]]
  /\ UNCHANGED <<resv, reg, life, evs, msgv, exposed, up, daemon>>

Hello(s) ==
  /\ listed' = [listed EXCEPT ![s] = CurrentList(s)]
  /\ UNCHANGED <<resv, reg, life, evs, msgv, exposed, sess, daemon>>

\* ---- tools --------------------------------------------------------------

CallTool(s, name) ==
  /\ name \in listed[s]
  /\ LET ps == {p \in Registered : NameOf(p) = name /\ [name |-> NameOf(p), p |-> p] \in exposed
                        /\ (CheckVisibility => Visible(p, s)) /\ Alive(p)}
     IN IF ps = {}
        THEN UNCHANGED <<reg, life, evs, msgv, resv, toolv, sess, daemon>>
        ELSE /\ nextCall <= MaxCalls
             /\ \E p \in ps :
                /\ calls' = calls \cup {[id |-> nextCall, s |-> s, p |-> p, tool |-> name, state |-> "pending", vis |-> Visible(p, s)]}
                /\ nextCall' = nextCall + 1
                /\ UNCHANGED <<resv, reg, life, answers, msgv, toolv, sess, daemon>>

AnswerCall(p) ==
  /\ \E c \in calls : c.p = p /\ c.state = "pending" /\ Alive(p)
       /\ calls' = calls \ {c} \cup {[c EXCEPT !.state = "answered"]}
       /\ answers' = [answers EXCEPT ![c.id] = @ + 1]
  /\ UNCHANGED <<resv, reg, life, nextCall, msgv, toolv, sess, daemon>>

\* A daemon that answers an already answered call a second time.
AnswerAgain(p) ==
  /\ ~UniqueAnswer
  /\ \E c \in calls : c.p = p /\ c.state = "answered"
       /\ answers' = [answers EXCEPT ![c.id] = @ + 1]
  /\ UNCHANGED <<resv, reg, life, calls, nextCall, msgv, toolv, sess, daemon>>

\* ---- messages -----------------------------------------------------------

SendMsg(p, s, m) ==
  /\ p \in Registered /\ s \in Sessions
  /\ CheckVisibility => Visible(p, s)
  /\ RateLimit => sentIn[p] < MaxRate
  /\ m \in 1..MaxMsg /\ ~\E x \in msgs : x.id = m
  /\ msgs' = msgs \cup {[id |-> m, p |-> p, to |-> s, state |-> IF up[s] THEN "delivered" ELSE "pending", at |-> epoch[p], vis |-> Visible(p, s), copy |-> 0]}
  /\ sentIn' = [sentIn EXCEPT ![p] = @ + 1]
  /\ UNCHANGED <<resv, reg, life, evs, epoch, toolv, sess, daemon>>

SendOver(p, s, m) ==
  /\ p \in Registered /\ s \in Sessions
  /\ sentIn[p] >= MaxRate
  /\ m \in 1..MaxMsg /\ ~\E x \in msgs : x.id = m
  /\ msgs' = msgs \cup {[id |-> m, p |-> p, to |-> s, state |-> "refusedRate", at |-> epoch[p], copy |-> 0]}
  /\ UNCHANGED <<resv, reg, life, evs, sentIn, epoch, toolv, sess, daemon>>

SendNoTarget(p, m) ==
  /\ p \in Registered
  /\ m \in 1..MaxMsg /\ ~\E x \in msgs : x.id = m
  /\ msgs' = msgs \cup {[id |-> m, p |-> p, to |-> (CHOOSE s \in Sessions : TRUE), state |-> "refusedAddr", at |-> epoch[p], copy |-> 0]}
  /\ UNCHANGED <<resv, reg, life, evs, sentIn, epoch, toolv, sess, daemon>>

ResendMsg(p) ==
  /\ p \in Registered
  /\ \E x \in msgs : x.p = p /\ x.state \in {"delivered", "read"}
       /\ IF MessageDedupe
          THEN UNCHANGED msgs
          ELSE msgs' = msgs \cup {[x EXCEPT !.copy = @ + 1]}
  /\ UNCHANGED <<resv, reg, life, evs, sentIn, epoch, toolv, sess, daemon>>

DeliverPending(s) ==
  /\ up[s]
  /\ \E x \in msgs : x.to = s /\ x.state = "pending"
       /\ msgs' = msgs \ {x} \cup {[x EXCEPT !.state = "delivered"]}
  /\ UNCHANGED <<resv, reg, life, evs, sentIn, epoch, toolv, sess, daemon>>

ReadMsg(s) ==
  /\ \E x \in msgs : x.to = s /\ x.state = "delivered"
       /\ msgs' = msgs \ {x} \cup {[x EXCEPT !.state = "read"]}
  /\ UNCHANGED <<resv, reg, life, evs, sentIn, epoch, toolv, sess, daemon>>

ResetWindow(p) ==
  /\ sentIn[p] > 0
  /\ sentIn' = [sentIn EXCEPT ![p] = 0]
  /\ epoch' = [epoch EXCEPT ![p] = @ + 1]
  /\ UNCHANGED <<resv, reg, life, evs, msgs, toolv, sess, daemon>>

\* ---- the daemon ---------------------------------------------------------

Drain ==
  /\ daemon = "up"
  /\ daemon' = "draining"
  /\ running' = IF StopOnHandover THEN [p \in Plugins |-> 0] ELSE running
  /\ health' = IF StopOnHandover /\ HealthOnDeath THEN [p \in Plugins |-> IF p \in Supervised THEN "pending" ELSE health[p]] ELSE health
  /\ connected' = IF StopOnHandover THEN [p \in Plugins |-> FALSE] ELSE connected
  /\ authed' = IF StopOnHandover THEN [p \in Plugins |-> FALSE] ELSE authed
  /\ calls' = IF StopOnHandover /\ RefuseOnDeath
              THEN {[c EXCEPT !.state = "refused"] : c \in {d \in calls : d.state = "pending"}}
                   \cup {c \in calls : c.state # "pending"}
              ELSE calls
  /\ UNCHANGED <<resv, registered, removed, granted, owner, vis, visList, done, life, answers, nextCall, msgv, toolv, sess>>

StartAgain ==
  /\ daemon = "draining"
  /\ daemon' = "up"
  /\ UNCHANGED <<resv, reg, life, evs, msgv, toolv, sess>>

DaemonCrash ==
  /\ daemon = "up"
  /\ daemon' = "down"
  /\ connected' = [p \in Plugins |-> FALSE]
  /\ authed' = [p \in Plugins |-> FALSE]
  /\ calls' = {[c EXCEPT !.state = "refused"] : c \in {d \in calls : d.state = "pending"}}
              \cup {c \in calls : c.state # "pending"}
  /\ UNCHANGED <<resv, registered, removed, granted, running, owner, vis, visList, health, done, life, answers, nextCall, msgv, toolv, sess>>

DaemonStart ==
  /\ daemon = "down"
  /\ daemon' = "up"
  /\ UNCHANGED <<resv, reg, life, evs, msgv, toolv, sess>>


\* ---- resume on request ---------------------------------------------------

RequestResume(p, k) ==
  /\ p \in Resumers /\ registered[p]
  /\ k \in 1..MaxKeys
  /\ ResumeDedupe => ~\E r \in requests : r.key = k
  /\ \E t \in Targets :
       /\ requests' = requests \cup {[key |-> k, p |-> p, target |-> t, state |-> "requested",
                                     answered |-> FALSE, reason |-> "none", worktree |-> "kept"]}
  /\ UNCHANGED <<reg, life, evs, msgv, toolv, sess, daemon, live, dropped>>

RunResume ==
  /\ \E r \in {q \in requests : q.state = "requested"} :
       /\ Recoverable(r.target) /\ ~ParentGone
       /\ LiveCheck => live[r.target] = 0
       /\ Cardinality({q \in requests : q.state = "resumed"}) < ResumeCap
       /\ requests' = requests \ {r} \cup
            {[r EXCEPT !.state = "resumed",
                      !.worktree = IF r.target \in WorktreeMissing THEN "recreated" ELSE "kept"]}
       /\ live' = [live EXCEPT ![r.target] = @ + 1]
  /\ UNCHANGED <<reg, life, evs, msgv, toolv, sess, daemon, dropped>>

RefuseResume ==
  /\ \E r \in {q \in requests : q.state = "requested"} :
       /\ ~Recoverable(r.target) \/ ParentGone \/ (LiveCheck /\ live[r.target] > 0)
          \/ Cardinality({q \in requests : q.state = "resumed"}) >= ResumeCap
       /\ requests' = requests \ {r} \cup
            {[r EXCEPT !.state = "refused",
                      !.reason = IF ~Recoverable(r.target) THEN "worktree unrecoverable"
                                 ELSE IF ParentGone THEN "no parent record"
                                 ELSE IF LiveCheck /\ live[r.target] > 0 THEN "already live"
                                 ELSE "machine busy"]}
  /\ UNCHANGED <<reg, life, evs, msgv, toolv, sess, daemon, live, dropped>>

\* A dropped refusal is the defect: the plugin asks and hears nothing.
DropRefusal ==
  /\ ~AnswerRefusal
  /\ \E r \in {q \in requests : q.state = "refused" /\ ~q.answered} :
       /\ requests' = requests \ {r}
       /\ dropped' = dropped \cup {r.key}
  /\ UNCHANGED <<reg, life, evs, msgv, toolv, sess, daemon, live>>

TellRequest ==
  /\ \E r \in {q \in requests : q.state \in {"resumed", "refused"} /\ ~q.answered} :
       /\ requests' = requests \ {r} \cup {[r EXCEPT !.answered = TRUE]}
  /\ UNCHANGED <<reg, life, evs, msgv, toolv, sess, daemon, live, dropped>>

\* A second answer to one card, when the daemon keeps no key.
RepeatRequest(p, k) ==
  /\ ~ResumeDedupe
  /\ p \in Resumers /\ registered[p] /\ k \in 1..MaxKeys
  /\ \E r \in requests : r.key = k
  /\ requests' = requests \cup {[key |-> k, p |-> p, target |-> (CHOOSE t \in Targets : TRUE),
                                 state |-> "requested", answered |-> FALSE, reason |-> "none",
                                 worktree |-> "kept"]}
  /\ UNCHANGED <<reg, life, evs, msgv, toolv, sess, daemon, live, dropped>>

EndResume(t) ==
  /\ live[t] > 0
  /\ live' = [live EXCEPT ![t] = @ - 1]
  /\ UNCHANGED <<reg, life, evs, msgv, toolv, sess, daemon, requests, dropped>>

Next ==
  \/ \E p \in Supervised, s \in Sessions : RegisterSupervised(p, s)
  \/ \E p \in Attached : GrantAttached(p) \/ Attach(p) \/ AttachBad(p) \/ Disconnect(p) \/ Revoke(p)
  \/ \E p \in Supervised : Start(p) \/ Crash(p) \/ Restart(p) \/ Done(p) \/ RemoveWatch(p) \/ CollectOrphan(p) \/ StartOverOrphan(p)
  \/ \E p \in Plugins : AtomicEmit(p) \/ EmitAdvance(p) \/ StoreInFlight(p) \/ CrashInFlight(p) \/ Redeliver(p) \/ Pause(p) \/ Resume(p) \/ ResetWindow(p)
  \/ DropUnread
  \/ \E s \in Sessions : ReadEvent(s) \/ SessionDown(s) \/ SessionUp(s) \/ Teleport(s) \/ TeleportBack(s) \/ Hello(s) \/ ReadMsg(s) \/ DeliverPending(s)
  \/ \E s \in Sessions, n \in {NameOf(p) : p \in Plugins} : CallTool(s, n)
  \/ \E p \in Plugins : AnswerCall(p) \/ AnswerAgain(p)
  \/ \E p \in Plugins, s \in Sessions, m \in 1..MaxMsg : SendMsg(p, s, m) \/ SendOver(p, s, m)
  \/ \E p \in Plugins, m \in 1..MaxMsg : SendNoTarget(p, m) \/ ResendMsg(p)
  \/ \E p \in Plugins, k \in 1..MaxKeys : RequestResume(p, k) \/ RepeatRequest(p, k)
  \/ RunResume \/ RefuseResume \/ DropRefusal \/ TellRequest
  \/ \E t \in Targets : EndResume(t)
  \/ Drain \/ StartAgain \/ DaemonCrash \/ DaemonStart

Spec == Init /\ [][Next]_vars
FairSpec == Spec
  /\ \A s \in Sessions : WF_vars(ReadEvent(s)) /\ WF_vars(ReadMsg(s)) /\ WF_vars(DeliverPending(s))
  /\ \A p \in Supervised : WF_vars(Restart(p))
    /\ \A p \in Plugins : WF_vars(AnswerCall(p))
  /\ WF_vars(RunResume) /\ WF_vars(RefuseResume) /\ WF_vars(TellRequest)

\* ---- safety -------------------------------------------------------------

NoLoss == \A p \in Plugins : pos[p] <= StoredMax(p) + Cardinality(inflight[p])
CursorBehind == \A p \in Plugins : cursor[p] <= StoredMax(p)
OnceRead == \A s \in Sessions, id \in Ids : reads[s][id] <= 1
NoReadLost == \A ev \in stored : ev.id \in superseded \/ ev.id \in ReadAll \/ \E s \in Sessions : ev \in inbox[s]
OneRunner == \A p \in Supervised : running[p] <= 1
NeverSilent == \A p \in Supervised :
  registered[p] => running[p] > 0 \/ health[p] = "pending" \/ done[p] \/ removed[p] \/ daemon = "down"
NoGhostTool == \A s \in Sessions : \A n \in listed[s] : \E p \in Registered : NameOf(p) = n /\ Visible(p, s)
VisibilityHonored == \A c \in calls : c.state \in {"pending", "answered"} => c.vis
AuthSound == \A p \in Attached :
  (connected[p] /\ ~authed[p]) =>
    (/\ ~\E ev \in stored : ev.watch = p
     /\ \A c \in calls : c.p = p => c.state # "answered")
NoEventsAfterDisconnect == \A ev \in stored : ev.watch \in Supervised \/ ev.live
ToolNameUnique == \A e1, e2 \in exposed : e1.name = e2.name => e1.p = e2.p
NoSilentCallLoss == \A c \in calls : c.state = "pending" => Alive(c.p)
CallAtMostOnce == \A id \in {c.id : c \in calls} : answers[id] <= 1
MessageAddressed == \A x \in msgs :
  x.state \in {"refusedAddr", "refusedRate"} \/ x.vis
MessageRateBounded == \A p \in Plugins :
  \A e \in 0..epoch[p] :
    Cardinality({x \in msgs : x.p = p /\ x.at = e /\ x.state \in {"delivered", "read", "pending"}}) <= MaxRate
MessageOnceDelivered == \A m \in 1..MaxMsg :
  Cardinality({x \in msgs : x.id = m /\ x.state \in {"delivered", "read"}}) <= 1

OneResumePerRequest == \A k \in 1..MaxKeys :
  Cardinality({r \in requests : r.key = k /\ r.state = "resumed"}) <= 1
OneLiveCopy == \A t \in Targets : live[t] <= 1
RefusedRequestAnswered == dropped = {}
RecoverableResumes == \A r \in requests :
  r.reason = "worktree unrecoverable" => r.target \notin Fetchable

\* ---- liveness -----------------------------------------------------------

InInbox(s, p, n) == \E ev \in inbox[s] : ev.id = [p |-> p, n |-> n]
IsRead(s, p, n) == reads[s][[p |-> p, n |-> n]] > 0
IsSuperseded(p, n) == [p |-> p, n |-> n] \in superseded
EventsSettle == \A s \in Sessions, p \in Plugins, n \in 1..MaxIds :
  (InInbox(s, p, n) /\ up[s]) ~> (IsSuperseded(p, n) \/ IsRead(s, p, n) \/ ~up[s])
Pending(id) == \E c \in calls : c.id = id /\ c.state = "pending"
CallsSettle == \A id \in 1..MaxCalls :
  Pending(id) ~> ~Pending(id)
WatchesRecover == \A p \in Supervised :
  (registered[p] /\ running[p] = 0 /\ health[p] = "pending") ~> (running[p] > 0 \/ done[p] \/ removed[p])
ResumesSettle == \A k \in 1..MaxKeys :
  (\E r \in requests : r.key = k /\ r.state = "requested")
  ~> (\E r \in requests : r.key = k /\ r.state \in {"resumed", "refused"})
     \/ ~(\E r \in requests : r.key = k /\ r.state = "requested")
MessagesSettle == \A m \in 1..MaxMsg :
  (\E x \in msgs : x.id = m /\ x.state \in {"delivered", "pending"})
  ~> (\E x \in msgs : x.id = m /\ x.state \in {"read", "refusedAddr", "refusedRate"})
     \/ (\E x \in msgs : x.id = m /\ ~up[x.to])
====
