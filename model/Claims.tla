---- MODULE Claims ----
\* Bellwether pane claims, adoption, the watcher and resume. Written at origin/main
\* 2645cf4, and brought up to the fixes of issue #211 for items 6, 7 and 8 (#222,
\* #230, #236, #237). Each step that changed names the pull request. Free is #397.
\* Invariants 1, 2, 6 (first half) and 8 of the fleet brief. The three id
\* invariants read one hold by adoption since #286.
\* One machine (the "pane machine") holds the panes. LocalParents run on it and
\* share its registry. Each FarParent runs on a machine of its own, so its
\* registry is visible only to itself; its claim on a pane lives in the pane
\* machine's relay records.
EXTENDS Naturals, FiniteSets

CONSTANTS FarParents, LocalParents, Panes, Sessions, MaxIds, NoSession,
  HandResumes,  \* TRUE: a person may start a session by hand while a resume of it is pending
  CleanupFails, \* TRUE: relay-cleanup at a far child's exit may fail, so its relay record outlives it
  AnswersLost,  \* TRUE: a relay-adopt answer may time out after the far daemon saved the claim
  Frees,        \* TRUE: a session may free a child it holds, or a child may free itself (free.ts)
  KeepsClaim,   \* TRUE: the freeing leaves the claim the freed session made on a pane (#397, the code before it)
  TakesDead,    \* TRUE: an adoption may take a pane from a parent session that no longer runs
  DeadGuard,    \* TRUE: such an adoption checks that the holder is dead first; FALSE is the code before it
  ReusesRecord, \* TRUE: an adoption reuses this parent's record of the session however the child came; FALSE is the code before it
  Follows,      \* TRUE: a restart may follow a child's session into the pane that runs it now (issue #643)
  FollowChecks  \* TRUE: that restart reads the pane's holder first; FALSE is the code before it

Parents == FarParents \cup LocalParents
Keys3 == Parents \X Panes \X Sessions
Keys2 == Parents \X Sessions

VARIABLES
  paneSession,   \* herdr's truth: the harness session in each pane, or NoSession
  children,      \* every parent's registry rows: [id, parent, pane, session, live, replaced, adopted, byAdoption, doubt]
  relay,         \* who holds a pane for a far parent on the pane machine: [id, parent, pane,
                 \* session, adopted]. adopted: a claim in the relay records (pane-claims.ts:58).
                 \* Otherwise a far parent's started child whose adapter is connected to the daemon
                 \* there from that pane (#244). The connection keeps no session, which NoSession
                 \* stands for, and it closes when the harness process ends.
  pending,       \* resumes that passed holdsSession but have not started: [parent, session, key]
  nextId,        \* newChildId(), outbox.ts:18, made finite
  idsByPane,     \* ghost: ids whose open hold by adoption gave this (pane, session)
  idsBySess,     \* ghost: ids whose open hold by adoption gave this session
  sessOfId,      \* ghost: the session of each id's open hold by adoption
  alive,         \* which local parent sessions still run: a connection, or their session in a pane
  takeGuard      \* ghost: per pane, whether the holder of the last takeover was alive then

vars == <<paneSession, children, relay, pending, nextId, idsByPane, idsBySess, sessOfId, alive, takeGuard>>

\* `adopted`: the parent holds the child by adoption now, so the child stands for its
\* session, since no child id rides in it (#222). heldByAdoption in acquisition.ts (#256).
\* `byAdoption`: the child first came to its parent by adoption, the record's `origin`,
\* which stays after a resume makes the parent hold it as a started child (#256).
\* `doubt`: a far adoption whose answer the relay lost (#237).
Rec(p, x, s, i) == [id |-> i, parent |-> p, pane |-> x, session |-> s, live |-> TRUE, replaced |-> FALSE, adopted |-> TRUE, byAdoption |-> TRUE, doubt |-> FALSE]

Init ==
  /\ paneSession \in {f \in [Panes -> Sessions \cup {NoSession}] :
        \A a, b \in Panes : (a /= b /\ f[a] /= NoSession) => f[a] /= f[b]}
  /\ children = {}
  /\ relay = {}
  /\ pending = {}
  /\ nextId = 1
  /\ idsByPane = [k \in Keys3 |-> {}]
  /\ idsBySess = [k \in Keys2 |-> {}]
  /\ sessOfId = [i \in 1..MaxIds |-> NoSession]
  /\ alive = [p \in Parents |-> TRUE]
  /\ takeGuard = [x \in Panes |-> FALSE]

\* The ghosts say which ids an open hold by adoption gave a session and a pane, and which
\* session each id's hold is on. They never steer the system. A start ends the hold, and the
\* next hold records its own id, so a session can carry another id after a start (#286).
HoldBegins(p, x, s, i) ==
  /\ idsByPane' = [q \in Keys3 |-> IF q = <<p, x, s>> THEN idsByPane[q] \cup {i} ELSE idsByPane[q]]
  /\ idsBySess' = [q \in Keys2 |-> IF q = <<p, s>> THEN idsBySess[q] \cup {i} ELSE idsBySess[q]]
  /\ sessOfId' = [k \in 1..MaxIds |-> IF k = i THEN s ELSE sessOfId[k]]

\* A start ends the child's hold by adoption. The child keeps its id, which now rides in its
\* harness, and the session it leaves no longer carries that id for this parent (#286).
HoldEnds(p, s, i) ==
  /\ idsByPane' = [q \in Keys3 |-> IF q[1] = p /\ q[3] = s THEN idsByPane[q] \ {i} ELSE idsByPane[q]]
  /\ idsBySess' = [q \in Keys2 |-> IF q = <<p, s>> THEN idsBySess[q] \ {i} ELSE idsBySess[q]]
  /\ sessOfId' = [k \in 1..MaxIds |-> IF k = i THEN NoSession ELSE sessOfId[k]]

\* watcherOfPane (registry.ts:179) reads only the registry of the machine it runs on.
Seen(p) == IF p \in LocalParents THEN {c \in children : c.parent \in LocalParents}
                                 ELSE {c \in children : c.parent = p}
OwnerSeen(p, x) == {c \in Seen(p) : c.live /\ c.pane = x}
LocalHolder(x) == {c \in children : c.parent \in LocalParents /\ c.live /\ c.pane = x}
Claim(x) == {r \in relay : r.pane = x}

\* claimantOf (pane-claims.ts:26) and decideClaim (pane-claims.ts:41). An adopted claim for
\* a session the pane no longer runs is stale, even to its own parent (#244). A started
\* child carries its id in its adapter, so its record is never stale by session.
Stale(r, s) == r.adopted /\ r.session /= s
Decide(p, x, s) ==
  IF LocalHolder(x) /= {} THEN
     IF \E c \in LocalHolder(x) : c.parent = p THEN "held" ELSE "refuse"
  ELSE IF Claim(x) = {} THEN "take"
  ELSE IF \A r \in Claim(x) : Stale(r, s) THEN "take"
  ELSE IF \E r \in Claim(x) : ~Stale(r, s) /\ r.parent = p THEN "held"
  ELSE "refuse"

\* resumableAdoption: same parent and session, not replaced, exited or recorded live in
\* another pane, which herdr has just contradicted (#230). The pane need not match. How the
\* child came and how the parent holds it now play no part. With ReusesRecord FALSE, it reads
\* the hold, as heldByAdoption did, and passes over a child Bellwether started. Taking the
\* session up by adoption makes the parent hold the child by adoption (backInPane, takenUp).
Earlier(p, x, s) == {c \in children : c.parent = p /\ (ReusesRecord \/ c.adopted) /\ ~c.replaced /\ c.session = s /\ (~c.live \/ c.pane /= x)}

\* adoptPane on the pane machine. No await between the guards and the write, so this is
\* one step. A stale far claim it takes over goes (#222).
LocalAdopt(p, x) ==
  LET s == paneSession[x]
      e == CHOOSE c \in Earlier(p, x, s) : TRUE
  IN
  /\ p \in LocalParents
  /\ s /= NoSession
  /\ OwnerSeen(p, x) = {}
  /\ Decide(p, x, s) /= "refuse"
  /\ IF Earlier(p, x, s) /= {}
     THEN /\ children' = (children \ {e}) \cup {[e EXCEPT !.live = TRUE, !.pane = x, !.adopted = TRUE, !.byAdoption = TRUE]}
          /\ nextId' = nextId
          /\ HoldBegins(p, x, s, e.id)
     ELSE /\ nextId <= MaxIds
          /\ children' = children \cup {Rec(p, x, s, nextId)}
          /\ nextId' = nextId + 1
          /\ HoldBegins(p, x, s, nextId)
  /\ relay' = IF Decide(p, x, s) = "take" THEN relay \ Claim(x) ELSE relay
  /\ UNCHANGED <<paneSession, pending, alive, takeGuard>>

\* adoptPane for a pane on another machine, adopt.ts:131-194, with claimPane on the
\* far daemon (pane-claims.ts:58). replyLost: the relay-adopt answer times out after
\* the far daemon saved the claim (relay-links.ts:245-258), so the near registry
\* gets no row.
FarAdopt(p, x, replyLost) ==
  LET s == paneSession[x]
      dec == Decide(p, x, s)
      e == CHOOSE c \in Earlier(p, x, s) : TRUE
      proposed == IF Earlier(p, x, s) /= {} THEN e.id ELSE nextId
      answer == IF dec = "held" THEN (CHOOSE r \in Claim(x) : ~Stale(r, s) /\ r.parent = p).id ELSE proposed
  IN
  /\ p \in FarParents
  /\ s /= NoSession
  /\ OwnerSeen(p, x) = {}
  /\ dec /= "refuse"
  /\ proposed <= MaxIds
  \* saveRelayRecord keys a claim by child id, so the id's claim on another pane goes too.
  /\ relay' = IF dec = "take" THEN {r \in relay \ Claim(x) : r.id /= proposed} \cup {[id |-> proposed, parent |-> p, pane |-> x, session |-> s, adopted |-> TRUE]}
                              ELSE relay
  /\ nextId' = IF Earlier(p, x, s) = {} THEN nextId + 1 ELSE nextId
  \* A lost answer keeps the id it proposed, and the record holds the doubt (#237).
  /\ LET got == IF replyLost THEN proposed ELSE answer IN
     /\ children' =
          IF Earlier(p, x, s) /= {} /\ e.id = got
          THEN (children \ {e}) \cup {[e EXCEPT !.live = TRUE, !.pane = x, !.adopted = TRUE, !.byAdoption = TRUE, !.doubt = replyLost]}
          ELSE (IF Earlier(p, x, s) /= {}
                THEN (children \ {e}) \cup {[e EXCEPT !.replaced = TRUE]}
                ELSE children)
               \cup {[Rec(p, x, s, got) EXCEPT !.doubt = replyLost]}
     /\ HoldBegins(p, x, s, got)
  /\ UNCHANGED <<paneSession, pending, alive, takeGuard>>

\* The session of a local parent ends without retiring, and its record keeps its
\* children. Its pane closes, or herdr stops listing it, and no connection is open
\* for it: nothing will ever answer for the children it holds again (issue #650).
ParentEnds(p) ==
  /\ p \in LocalParents
  /\ alive[p]
  /\ alive' = [alive EXCEPT ![p] = FALSE]
  /\ UNCHANGED <<paneSession, children, relay, pending, nextId, idsByPane, idsBySess, sessOfId, takeGuard>>

\* The same session says hello again, as a resume of it does.
ParentReturns(p) ==
  /\ p \in LocalParents
  /\ ~alive[p]
  /\ alive' = [alive EXCEPT ![p] = TRUE]
  /\ UNCHANGED <<paneSession, children, relay, pending, nextId, idsByPane, idsBySess, sessOfId, takeGuard>>

\* adoptPane on a pane whose recorded holder is a local parent that no longer runs
\* (dead-holder.ts, adopt.ts). The child moves to the adopting parent under its own
\* id, as a retiring parent's children move (adoptHeld), so the session's adapter,
\* which already names that id, keeps reporting. The step is one write: the code
\* checks again, with no await before the write, that no connection is open for the
\* holder, so a session that says hello meanwhile keeps its child. `takeGuard`
\* records whether the holder was alive when it was taken, for TakeoverFromDead.
TakeOver(p, x) ==
  LET s == paneSession[x]
      dead == {c \in children : c.parent \in LocalParents /\ c.parent /= p /\ c.live /\ c.pane = x /\ c.session = s /\ (~alive[c.parent] \/ ~DeadGuard)}
      e == CHOOSE c \in dead : TRUE
  IN
  /\ TakesDead
  /\ p \in Parents
  /\ s /= NoSession
  /\ OwnerSeen(p, x) = {}
  /\ dead /= {}
  \* A claim another parent holds for the session the pane runs now is not the dead
  \* holder's to give, and it still refuses the adoption (claimPane's decideClaim).
  /\ \A r \in Claim(x) : Stale(r, s) \/ r.parent = p
  /\ children' = (children \ {e}) \cup {[Rec(p, x, s, e.id) EXCEPT !.doubt = (p \in FarParents /\ AnswersLost)]}
  /\ nextId' = nextId
  /\ takeGuard' = [q \in Panes |-> IF q = x THEN alive[e.parent] ELSE takeGuard[q]]
  /\ HoldBegins(p, x, s, e.id)
  /\ relay' = IF p \in FarParents
              THEN {r \in relay \ Claim(x) : r.id /= e.id} \cup {[id |-> e.id, parent |-> p, pane |-> x, session |-> s, adopted |-> TRUE]}
              ELSE relay \ Claim(x)
  /\ UNCHANGED <<paneSession, pending, alive>>

\* herdr: the harness in a pane quits, /clear or /resume starts another session in
\* it, or herdr reuses a closed pane id for a new agent.
SessionChange(x, s) ==
  /\ s /= paneSession[x]
  /\ s = NoSession \/ \A y \in Panes \ {x} : paneSession[y] /= s
  /\ HandResumes \/ s = NoSession \/ ~\E r \in pending : r.session = s
  /\ paneSession' = [paneSession EXCEPT ![x] = s]
  \* A harness that ends closes its adapter's connection (childLeft, #244). A session that
  \* changes in place, as /clear does, keeps the process and the connection.
  /\ relay' = IF s = NoSession THEN {r \in relay : r.adopted \/ r.pane /= x} ELSE relay
  /\ UNCHANGED <<children, pending, nextId, idsByPane, idsBySess, sessOfId, alive, takeGuard>>

\* reconcile: a child that carries its id in its own adapter, one Bellwether started,
\* takes the pane's new session under its old id.
WatcherLearn(c) ==
  /\ c \in children
  /\ c.live /\ ~c.adopted /\ ~c.doubt
  /\ paneSession[c.pane] \notin {NoSession, c.session}
  /\ children' = (children \ {c}) \cup {[c EXCEPT !.session = paneSession[c.pane]]}
  /\ UNCHANGED <<paneSession, relay, pending, nextId, idsByPane, idsBySess, sessOfId, alive, takeGuard>>

\* markExited runs cleanupRemote for a far child (watcher.ts:585). With CleanupFails the
\* call may fail, and CleanupRemote stands for a later success; otherwise it succeeds in
\* the exit's step.
Cleaned(c) == IF ~CleanupFails /\ c.parent \in FarParents
              THEN {r \in relay : ~(r.adopted /\ r.parent = c.parent /\ r.id = c.id)}
              ELSE relay

\* reconcile: an adopted child whose pane runs another session exits, keeping its own (#222).
WatcherLeave(c) ==
  /\ c \in children
  /\ c.live /\ c.adopted /\ ~c.doubt
  /\ paneSession[c.pane] \notin {NoSession, c.session}
  /\ children' = (children \ {c}) \cup {[c EXCEPT !.live = FALSE]}
  /\ relay' = Cleaned(c)
  /\ UNCHANGED <<paneSession, pending, nextId, idsByPane, idsBySess, sessOfId, alive, takeGuard>>

\* settleAdoption: the watcher sends the claim again for an adoption in doubt (#237).
\* A kept or newly taken claim clears the doubt; a refusal, or the pane held for this
\* parent under another id, ends the child.
Settle(c) ==
  LET dec == Decide(c.parent, c.pane, c.session)
      mine == \E r \in Claim(c.pane) : r.parent = c.parent /\ r.id = c.id
  IN
  /\ c \in children
  /\ c.live /\ c.doubt
  /\ c.parent \in FarParents
  /\ IF dec = "take" \/ (dec = "held" /\ mine)
     THEN /\ children' = (children \ {c}) \cup {[c EXCEPT !.doubt = FALSE]}
          /\ relay' = IF dec = "take" THEN {r \in relay \ Claim(c.pane) : r.id /= c.id} \cup {[id |-> c.id, parent |-> c.parent, pane |-> c.pane, session |-> c.session, adopted |-> TRUE]}
                                      ELSE relay
     ELSE /\ children' = (children \ {c}) \cup {[c EXCEPT !.doubt = FALSE, !.live = FALSE, !.replaced = (dec = "held")]}
          /\ relay' = Cleaned(c)
  /\ UNCHANGED <<paneSession, pending, nextId, idsByPane, idsBySess, sessOfId, alive, takeGuard>>

\* confirmClaims: the relay to the pane machine comes up, and the far parent sends the claim of
\* each child it holds by adoption there again (#257). A kept or retaken claim keeps the child;
\* a refusal, or the pane held for this parent under another id, ends it. Taking the step late
\* stands for an outage: while the relay is down, nothing confirms the claim.
Reconfirm(c) ==
  LET dec == Decide(c.parent, c.pane, c.session)
      mine == \E r \in Claim(c.pane) : r.parent = c.parent /\ r.id = c.id
  IN
  /\ c \in children
  /\ c.live /\ c.adopted /\ ~c.doubt
  /\ c.parent \in FarParents
  /\ IF dec = "take" \/ (dec = "held" /\ mine)
     THEN /\ children' = children
          /\ relay' = IF dec = "take" THEN {r \in relay \ Claim(c.pane) : r.id /= c.id} \cup {[id |-> c.id, parent |-> c.parent, pane |-> c.pane, session |-> c.session, adopted |-> TRUE]}
                                      ELSE relay
     ELSE /\ children' = (children \ {c}) \cup {[c EXCEPT !.live = FALSE, !.replaced = (dec = "held")]}
          /\ relay' = Cleaned(c)
  /\ UNCHANGED <<paneSession, pending, nextId, idsByPane, idsBySess, sessOfId, alive, takeGuard>>

\* freeUnderLock, free.ts (issue #262). A session frees a child it holds, or a child
\* frees itself. The freed session's own registry held the party as a child of its
\* own when it had adopted the party's pane, and the freeing drops that mirror
\* record there (#394). The claim that session left on the party's pane has no
\* parent to end it once the freeing is done, since the freed session keeps no
\* record here, so the freeing removes it too (#397). KeepsClaim restores the
\* code before #397: the mirror goes and the claim stays.
Free(c) ==
  /\ Frees
  /\ c \in children
  /\ children' = children \ {c}
  /\ relay' = IF KeepsClaim THEN relay ELSE {r \in relay : ~(r.adopted /\ r.parent = c.parent /\ r.id = c.id)}
  /\ UNCHANGED <<paneSession, pending, nextId, idsByPane, idsBySess, sessOfId, alive, takeGuard>>

\* markExited, watcher.ts. Taking the step late stands for a daemon that was down.
WatcherExit(c) ==
  /\ c \in children
  /\ c.live
  /\ paneSession[c.pane] = NoSession
  /\ children' = (children \ {c}) \cup {[c EXCEPT !.live = FALSE]}
  /\ relay' = Cleaned(c)
  /\ UNCHANGED <<paneSession, pending, nextId, idsByPane, idsBySess, sessOfId, alive, takeGuard>>

\* cleanupRemote after a far child exits, watcher.ts:585, when CleanupFails let the call
\* in the exit's step fail. Since #258 the watcher records the failure and runs the call
\* again (retryCleanup), on its tick until a deadline and on each relay connection. While
\* the relay is down the call fails again, which the model expresses by not taking this
\* step yet; nothing forces it, so a breach in that window stays reachable.
CleanupRemote(r) ==
  /\ r \in relay
  /\ r.adopted
  /\ ~\E c \in children : c.parent = r.parent /\ c.id = r.id /\ c.live
  /\ relay' = relay \ {r}
  /\ UNCHANGED <<paneSession, children, pending, nextId, idsByPane, idsBySess, sessOfId, alive, takeGuard>>

\* comeBack: the same session runs in the exited child's pane again. A far child
\* reclaims first; ClaimHeldElsewhere marks it replaced. A local child asks who holds the
\* pane, as adoptPane does, and stops waiting on a refusal (#244). The code waits only
\* after the harness ended in its pane, not after a session change (#222), so this step
\* allows more than the code does: a breach it finds may not be real, but a hold is.
ComeBack(c) ==
  LET dec == Decide(c.parent, c.pane, c.session) IN
  /\ c \in children
  /\ ~c.live /\ ~c.replaced /\ c.adopted
  /\ paneSession[c.pane] = c.session
  /\ OwnerSeen(c.parent, c.pane) = {}
  /\ IF dec /= "refuse"
     THEN /\ children' = (children \ {c}) \cup {[c EXCEPT !.live = TRUE]}
          /\ relay' = IF dec /= "take" THEN relay
                      ELSE IF c.parent \in FarParents
                      THEN {r \in relay \ Claim(c.pane) : r.id /= c.id} \cup {[id |-> c.id, parent |-> c.parent, pane |-> c.pane, session |-> c.session, adopted |-> TRUE]}
                      ELSE relay \ Claim(c.pane)
     ELSE /\ children' = (children \ {c}) \cup {[c EXCEPT !.replaced = TRUE]}
          /\ relay' = relay
  /\ UNCHANGED <<paneSession, pending, nextId, idsByPane, idsBySess, sessOfId, alive, takeGuard>>

\* spawnResume and resumeChild: check that no pane holds the session under a lock.
\* Every resume takes the session's lock, whether the parent knows the session as its
\* child or names it by id (#236).
LockKey(p, s) == <<"session", 0, s>>

ResumeCheck(p, s) ==
  /\ s \in {c.session : c \in children}
  /\ ~\E c \in children : c.parent = p /\ c.session = s /\ c.live
  /\ \A y \in Panes : paneSession[y] /= s                    \* holdsSession, resume.ts:146
  /\ ~\E r \in pending : r.key = LockKey(p, s)               \* child-lock.ts:65
  /\ pending' = pending \cup {[parent |-> p, session |-> s, key |-> LockKey(p, s)]}
  /\ UNCHANGED <<paneSession, children, relay, nextId, idsByPane, idsBySess, sessOfId, alive, takeGuard>>

\* openChildTab and startHarness, resume.ts:257-286, after the awaits. No second check.
\* For a far parent, the child's adapter connects to the pane machine's daemon from pane y,
\* and childSaidHello records it (#244). The model takes the hello in the same step: the
\* code's start waits for that session before it reports the start. relay-register writes
\* the child's relay record whole, so an adopted claim under the same id gives way to the
\* started child's record. Bellwether started the harness, so the parent holds the child
\* as one it started from here on, whatever its origin (heldByAdoption, #256).
ResumeStart(r, y) ==
  LET known == {c \in children : c.parent = r.parent /\ c.session = r.session /\ ~c.replaced}
      k == CHOOSE c \in known : TRUE
      id == IF known /= {} THEN k.id ELSE nextId
  IN
  /\ r \in pending
  /\ paneSession[y] = NoSession
  /\ ~\E c \in children : c.live /\ c.pane = y
  /\ paneSession' = [paneSession EXCEPT ![y] = r.session]
  /\ IF known /= {}
     THEN /\ children' = (children \ {k}) \cup {[k EXCEPT !.live = TRUE, !.pane = y, !.adopted = FALSE]}
          /\ nextId' = nextId
     ELSE /\ nextId <= MaxIds
          /\ children' = children \cup {[Rec(r.parent, y, r.session, nextId) EXCEPT !.adopted = FALSE, !.byAdoption = FALSE]}
          /\ nextId' = nextId + 1
  /\ HoldEnds(r.parent, r.session, id)
  /\ pending' = pending \ {r}
  /\ relay' = IF r.parent \in LocalParents
              THEN relay
              ELSE {q \in relay : q.id /= id} \cup {[id |-> id, parent |-> r.parent, pane |-> y, session |-> NoSession, adopted |-> FALSE]}
  /\ UNCHANGED <<alive, takeGuard>>

\* restartChildLocked, restart.ts: a record's pane can lag the pane that runs its session, so
\* a restart moves the record there first (#643). The harness then runs the same session in
\* that pane, so paneSession stays. With FollowChecks, the restart asks who holds the pane:
\* another parent refuses it, and so does this parent's record of another session there. This
\* parent's second record for the same session joins the restarted one (duplicates.ts).
RestartFollow(c, y) ==
  LET others == {d \in children : d /= c /\ d.parent = c.parent /\ d.live /\ d.pane = y} IN
  /\ Follows
  /\ c \in children
  /\ c.live /\ ~c.replaced /\ ~c.doubt
  /\ c.parent \in LocalParents
  /\ y /= c.pane
  /\ paneSession[y] = c.session
  /\ FollowChecks => (Decide(c.parent, y, c.session) /= "refuse" /\ \A d \in others : d.session = c.session)
  /\ children' = (children \ ({c} \cup (IF FollowChecks THEN others ELSE {}))) \cup {[c EXCEPT !.pane = y]}
  /\ IF c.adopted THEN HoldBegins(c.parent, y, c.session, c.id) ELSE UNCHANGED <<idsByPane, idsBySess, sessOfId>>
  \* A stale far claim on the pane goes, as LocalAdopt removes one.
  /\ relay' = IF FollowChecks /\ Decide(c.parent, y, c.session) = "take" THEN relay \ Claim(y) ELSE relay
  /\ UNCHANGED <<paneSession, pending, nextId, alive, takeGuard>>

Next ==
  \/ \E p \in Parents, x \in Panes : LocalAdopt(p, x)
  \/ \E p \in Parents, x \in Panes, b \in (IF AnswersLost THEN BOOLEAN ELSE {FALSE}) : FarAdopt(p, x, b)
  \/ \E x \in Panes, s \in Sessions \cup {NoSession} : SessionChange(x, s)
  \/ \E c \in children : WatcherLearn(c) \/ WatcherLeave(c) \/ WatcherExit(c) \/ ComeBack(c) \/ Settle(c) \/ Reconfirm(c) \/ Free(c)
  \/ \E c \in children, y \in Panes : RestartFollow(c, y)
  \/ \E r \in relay : CleanupRemote(r)
  \/ \E p \in Parents, x \in Panes : TakeOver(p, x)
  \/ \E p \in LocalParents : ParentEnds(p) \/ ParentReturns(p)
  \/ \E p \in Parents, s \in Sessions : ResumeCheck(p, s)
  \/ \E r \in pending, y \in Panes : ResumeStart(r, y)

Spec == Init /\ [][Next]_vars

\* State identity without the ghosts. The ghosts record the first id given and never steer
\* the system, so a configuration whose invariant reads no ghost checks the same behaviours
\* with this VIEW, in far fewer states. Since a resumed adopted child takes new sessions as a
\* started child does (#256), the settled configurations need it to finish within 10G.
NoGhosts == <<paneSession, children, relay, pending, nextId>>

\* ---- Invariants ----

LiveOn(x) == {c \in children : c.live /\ c.pane = x}

\* 1a. No pane is watched by two parents.
NoPaneTwoParents == \A x \in Panes : Cardinality({c.parent : c \in LiveOn(x)}) <= 1

\* 1a, as the code can keep it. herdr changes a pane's session in one step, and a parent
\* on another machine learns of it in a later one, so for that step its record names a
\* session the pane no longer runs. A child whose record names another session, or that
\* is in doubt, does not count: no report from the pane reaches it, and its watcher
\* ends it on its next step (WatcherLeave).
Current(x) == {c \in LiveOn(x) : c.session = paneSession[x] /\ ~c.doubt}
NoPaneTwoParentsCurrent == \A x \in Panes : Cardinality({c.parent : c \in Current(x)}) <= 1

\* 1b. In one hold by adoption, a child's id never changes while its session and pane stay the
\* same: the first id that hold gave the pair is the one it has. A start ends the hold, and the
\* next hold starts its ghost again (#286).
IdStableInPane == \A c \in children : (c.live /\ c.adopted) => c.id \in idsByPane[<<c.parent, c.pane, c.session>>]

\* 2a. A session runs in at most one pane.
SessionOnePane == \A s \in Sessions : Cardinality({x \in Panes : paneSession[x] = s}) <= 1

\* 2b. A pane has at most one live child.
PaneOneLiveChild == \A x \in Panes : Cardinality(LiveOn(x)) <= 1

\* 2b, as the code can keep it, by the reasoning of NoPaneTwoParentsCurrent.
PaneOneLiveChildCurrent == \A x \in Panes : Cardinality(Current(x)) <= 1

\* 2c. One parent holds one session in one pane under one record. Two such records are two
\* holders of the pane, which claimantOf refuses though no two parents disagree.
ParentOneRecord == \A c, d \in children :
  (c.live /\ d.live /\ c.parent = d.parent /\ c.pane = d.pane /\ c.session = d.session) => c = d

\* 6a. A far claim names the pane that holds its session. A claim is an adopted record:
\* a started child's record keeps no session (#244).
FarClaimCurrent == \A r \in relay : r.adopted => paneSession[r.pane] = r.session

\* 8a. A session answers to one parent: adoptedParentOf (adopted-session.ts:63) finds
\* exactly one candidate, so readdir order never decides.
Candidates(x) ==
  {c.parent : c \in {c \in LiveOn(x) : c.parent \in LocalParents /\ c.session = paneSession[x]}}
  \cup {r.parent : r \in {r \in Claim(x) : r.adopted /\ r.session = paneSession[x]}}
RouteUnambiguous == \A x \in Panes : Cardinality(Candidates(x)) <= 1

\* 8b. The routed far parent still watches the pane (otherwise reports go to a parent
\* whose child is gone or never recorded).
RouteToWatcher == \A x \in Panes : \A r \in Claim(x) :
  r.adopted /\ r.session = paneSession[x] => \E c \in children : c.parent = r.parent /\ c.id = r.id /\ c.live

\* 8c. In one hold by adoption, a re-adoption keeps the id the hold first gave the session. A
\* start ends the hold, so a later hold may give that session another id (#286).
IdStableBySession == \A c \in children : (c.live /\ c.adopted) => c.id \in idsBySess[<<c.parent, c.session>>]

\* 10. A takeover takes only from a parent that no longer runs: the holder's child is
\* not a live record of a session that still answers. `takeGuard` says, for each pane,
\* whether the holder was alive when the last takeover took it, so an unguarded
\* takeover (DeadGuard FALSE) breaks this even after the holder says hello again.
TakeoverFromDead == \A x \in Panes : takeGuard[x] = FALSE

\* 9. Every claim in relay names a (parent, id) pair that children lists as live: the
\* parent still holds a live child under the id the claim gave it. A claim whose
\* session has left the pane is stale, and its parent still holds the child until
\* its watcher's next step, which is FarClaimCurrent's one-step lag (#397).
ClaimHasOwner == \A r \in relay : r.adopted => \E c \in children : c.parent = r.parent /\ c.id = r.id /\ c.live

\* Extra (inv 1 in spirit): in one hold by adoption, an adopted child's id stands for one
\* session. A child Bellwether started carries its id in its own adapter, so a /clear keeps the
\* id while the child passes to another session, and the next hold starts the ghost again (#286).
OneSessionPerId == \A c \in children : (c.live /\ c.adopted) => sessOfId[c.id] \in {NoSession, c.session}
====
