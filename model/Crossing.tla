---- MODULE Crossing ----
\* A crossing: agent_move or agent_teleport of a live child from one machine to another
\* (carryChild, src/core/carry.ts:195-476), a daemon that stops part way, and the next daemon's
\* recovery of the interrupted crossing (recoverOne, src/core/recover-crossing.ts:86-180).
\* Written at f3fe3a7 for #240, #247, #251, #252 and #261, and brought up to the code at 10c1e32
\* for #291 (the destination's tab in the mark, closed before an undo), #292 (the record stays
\* exited until its new tab names a pane) and #293 (an import lists its files first). A
\* self-teleport (#251, #252) records
\* teleportRequest and runs the same carry once its turn ends, so it adds no step here.
\* The child's watches (docs/design/watch-plugins.md, "Another machine") cross with it: the
\* source stops each plugin before the copy, which fixes its cursor, and a watch starts again
\* wherever the record points once no crossing holds the child, which is the destination after a
\* commit and the source after a rollback or an undo.
\* One child, one session, two machines. Every step below is separated from the next by an
\* await in the code, so a daemon can stop between any two.
EXTENDS Naturals, FiniteSets

CONSTANTS HandResumes,      \* a person starts the session by hand on a machine whose panes don't hold it
          PeerResumes,      \* another parent resumes the session by id (agent_spawn resume), which
                            \* takes the session lock (spawn-resume.ts:91) and checks its own machine
          CarrySessionLock, \* what-if: carry and recovery also take the session lock. FALSE is the code.
          StartBeforeStop   \* what-if: a watch starts on the destination once the copy is verified,
                            \* before the source stops it. FALSE is the design.

M == {"src", "dst"}
Active == {"checked", "imported", "copied", "verified", "closed", "stopped", "pointed", "checkedDst",
           "tabbed", "launched", "started", "rb", "rb1", "rb2", "rb3", "rb4", "rb5"}
RActive == {"readDst", "closeDst", "readSrc", "resume", "res2", "res3", "res4", "res5"}

VARIABLES
  run,        \* herdr on each machine: "none", "starting" (the launch line typed, herdr hasn't
              \* reported the session) or "running"
  host,       \* the record's host
  exited,     \* the record's exitedAt
  paneSet,    \* the record names a pane (resumeChild writes paneId "" before the tab, resume.ts:230)
  failed,     \* crossingFailed on the record
  departed,   \* the source is in the record's departures (#261)
  mark,       \* the record's moving mark: "none" or its stage
  markOld,    \* the daemon named in the mark has stopped (interrupted, recover-crossing.ts:54)
  tgt,        \* the copy on the destination: "none", "listed" (importSession wrote its list
              \* before the first file, #293) or "kept" (committed)
  lock,       \* the child lock: "free", "carry" or "recover". A dead holder's lock is free.
  cpc,        \* carryChild's step, "idle", "dead" (its daemon stopped) or "done"
  rpc,        \* recoverOne's step
  daemon,     \* "up" or "down"
  watch       \* on each machine, whether the child's watch plugin runs there

vars == <<run, host, exited, paneSet, failed, departed, mark, markOld, tgt, lock, cpc, rpc, daemon, watch>>

Init == /\ run = [m \in M |-> IF m = "src" THEN "running" ELSE "none"]
        /\ host = "src" /\ exited = FALSE /\ paneSet = TRUE /\ failed = FALSE /\ departed = FALSE
        /\ mark = "none" /\ markOld = FALSE /\ tgt = "none" /\ lock = "free"
        /\ cpc = "idle" /\ rpc = "idle" /\ daemon = "up"
        /\ watch = [m \in M |-> m = "src"]

Rec == <<host, exited, paneSet, failed, departed>>
Up == daemon = "up"

\* ---------------- carryChild ----------------
\* withChildLock (carry.ts:210), the refusals and leftover checks, then the mark (:326-342).
CStart == /\ Up /\ cpc = "idle" /\ lock = "free" /\ mark = "none" /\ ~exited /\ ~failed
          /\ host = "src" /\ run["src"] = "running"
          /\ lock' = "carry" /\ mark' = "checked" /\ markOld' = FALSE /\ cpc' = "checked"
          /\ UNCHANGED <<run, Rec, tgt, rpc, daemon, watch>>
\* importSession lists every file it plans on the destination, and syncs that list to disk,
\* before it writes the first one (session-state.ts:337-343, #293). So the files are accounted
\* for in the import's own list at the step that writes them, and the mark that names them is
\* only the record catching up.
CImport == /\ Up /\ cpc = "checked" /\ (StartBeforeStop \/ ~watch["src"]) /\ tgt' = "listed" /\ mark' = "listed" /\ cpc' = "imported"
           /\ UNCHANGED <<run, Rec, markOld, lock, rpc, daemon, watch>>
\* ... and the carry reads that list back with the copy's answer (:304-310), so the mark it
\* writes with the verified stage names the files the list already holds.
CListFiles == /\ Up /\ cpc = "imported" /\ cpc' = "copied"
              /\ UNCHANGED <<run, Rec, mark, markOld, tgt, lock, rpc, daemon, watch>>
\* verifyCopy, then the mark's stage and target session (:349).
CVerify == /\ Up /\ cpc = "copied" /\ mark' = "verified" /\ cpc' = "verified"
           /\ UNCHANGED <<run, Rec, tgt, markOld, lock, rpc, daemon, watch>>
\* tabClose on the source (:353-358).
CClose == /\ Up /\ cpc = "verified" /\ run' = [run EXCEPT !["src"] = "none"] /\ cpc' = "closed"
          /\ UNCHANGED <<Rec, mark, markOld, tgt, lock, rpc, daemon, watch>>
\* agentList: a pane still holding the session throws, and the rollback for "verified" puts the
\* record back with no restart (:361-364). Otherwise the stage is "stopped".
CStopCheck == /\ Up /\ cpc = "closed"
              /\ IF run["src"] = "none"
                 THEN mark' = "stopped" /\ cpc' = "stopped" /\ UNCHANGED <<Rec, tgt, lock>>
                 ELSE /\ mark' = "none" /\ tgt' = "none" /\ lock' = "free" /\ cpc' = "done"
                      /\ UNCHANGED Rec
              /\ UNCHANGED <<run, markOld, rpc, daemon, watch>>
\* upsertChild(moved): host is the destination, exitedAt set (:377-384). The mark stays.
CPoint == /\ Up /\ cpc = "stopped" /\ host' = "dst" /\ exited' = TRUE /\ cpc' = "pointed"
          /\ UNCHANGED <<run, paneSet, failed, departed, mark, markOld, tgt, lock, rpc, daemon, watch>>
\* resumeChild on the destination: holdsSession there only (resume.ts:162), then
\* runAwaitsPane writes paneId "" while the record keeps its exitedAt, with any crossingFailed
\* it carries (incarnation.ts:327-336, #292).
CResCheck == /\ Up /\ cpc = "pointed"
             /\ IF run["dst"] /= "none"
                THEN cpc' = "rb" /\ UNCHANGED <<exited, paneSet>>
                ELSE paneSet' = FALSE /\ cpc' = "checkedDst"
             /\ UNCHANGED <<run, host, exited, failed, departed, mark, markOld, tgt, lock, rpc, daemon, watch>>
\* The tab opens, and runOpens drops the exit and the failure the record carried, in the one
\* write that names the new pane (incarnation.ts:339-342, #290, #292). resumeChild then calls
\* the carry's onTab hook, which records the destination's tab in the mark as "launching"
\* before the launch line goes in (carry.ts:398-402, #291).
COpen == /\ Up /\ cpc = "checkedDst" /\ paneSet' = TRUE /\ exited' = FALSE /\ failed' = FALSE
          /\ mark' = "launching" /\ cpc' = "tabbed"
          /\ UNCHANGED <<run, host, departed, markOld, tgt, lock, rpc, daemon, watch>>
\* startHarness types the launch line.
CLaunch == /\ Up /\ cpc = "tabbed" /\ run' = [run EXCEPT !["dst"] = "starting"] /\ cpc' = "launched"
           /\ UNCHANGED <<Rec, mark, markOld, tgt, lock, rpc, daemon, watch>>
\* The start fails before herdr reports the session: resumeChild closes its own pane, and
\* restoreRun puts the run before it back (resume.ts:249-251). A failure past "launching" rolls
\* back as one past "stopped" does, because a failed start closes its own pane (move-plan.ts).
\* This step, RBFail and RFail assume that close works. An undo that leaves its pane open, and
\* names it in the error, may leave a harness there, which no step here follows.
CLaunchFail == /\ Up /\ cpc \in {"checkedDst", "tabbed", "launched"} /\ run["dst"] /= "running"
               /\ run' = [run EXCEPT !["dst"] = "none"] /\ cpc' = "rb"
               /\ UNCHANGED <<Rec, mark, markOld, tgt, lock, rpc, daemon, watch>>
\* herdr reports the session in the pane the record names. The mark keeps its
\* "launching" stage, because the carry writes no stage after that one (:391).
CStarted == /\ Up /\ cpc = "launched" /\ run["dst"] = "running" /\ cpc' = "started"
            /\ UNCHANGED <<run, Rec, mark, markOld, tgt, lock, rpc, daemon, watch>>
\* commit, relay-cleanup on the source, then one write: no mark, a departure (:449-456).
CCommit == /\ Up /\ cpc = "started" /\ tgt' = "kept" /\ mark' = "none" /\ departed' = TRUE
           /\ lock' = "free" /\ cpc' = "done"
           /\ UNCHANGED <<run, host, exited, paneSet, failed, markOld, rpc, daemon, watch>>
\* Rollback after "stopped" (:391-445): discard the copy, then upsertChild(original), which
\* carries no mark, then one write that ends the run and sets crossingFailed (:432-441, #292).
\* Until resumeChild names a pane on the source, the record stays exited.
RB1 == /\ Up /\ cpc = "rb" /\ tgt' = "none" /\ mark' = "none" /\ host' = "src" /\ cpc' = "rb1"
       /\ UNCHANGED <<run, Rec, markOld, lock, rpc, daemon, watch>>
RB2 == /\ Up /\ cpc = "rb1" /\ exited' = TRUE /\ failed' = TRUE /\ cpc' = "rb2"
       /\ UNCHANGED <<run, host, paneSet, departed, mark, markOld, tgt, lock, rpc, daemon, watch>>
RB3 == /\ Up /\ cpc = "rb2"
       /\ IF run["src"] /= "none"
          THEN lock' = "free" /\ cpc' = "done" /\ UNCHANGED <<exited, paneSet, failed>>
          ELSE paneSet' = FALSE /\ cpc' = "rb3" /\ UNCHANGED <<exited, failed, lock>>
       /\ UNCHANGED <<run, host, departed, mark, markOld, tgt, rpc, daemon, watch>>
\* The tab opens, and runOpens drops the exit and the failure together (#290, #292).
RB4 == /\ Up /\ cpc = "rb3" /\ paneSet' = TRUE /\ exited' = FALSE /\ failed' = FALSE /\ cpc' = "rb4"
       /\ UNCHANGED <<run, host, departed, mark, markOld, tgt, lock, rpc, daemon, watch>>
RB5 == /\ Up /\ cpc = "rb4" /\ run' = [run EXCEPT !["src"] = "starting"] /\ cpc' = "rb5"
       /\ UNCHANGED <<Rec, mark, markOld, tgt, lock, rpc, daemon, watch>>
RB6 == /\ Up /\ cpc = "rb5" /\ run["src"] = "running" /\ lock' = "free" /\ cpc' = "done"
       /\ UNCHANGED <<run, Rec, mark, markOld, tgt, rpc, daemon, watch>>
\* A start that fails past its tab closes its pane and puts the exited run back, with the
\* failure (:226-251).
RBFail == /\ Up /\ cpc \in {"rb5"} /\ run["src"] /= "running"
          /\ run' = [run EXCEPT !["src"] = "none"] /\ failed' = TRUE /\ exited' = TRUE
          /\ lock' = "free" /\ cpc' = "done"
          /\ UNCHANGED <<host, paneSet, departed, mark, markOld, tgt, rpc, daemon, watch>>

\* The source stops the child's watch plugins once the crossing holds the lock and before the copy,
\* so the cursor the copy carries is the last one the source committed.
CWatchStop == /\ Up /\ cpc \in {"checked", "imported", "copied", "verified", "closed"} /\ watch["src"]
              /\ watch' = [watch EXCEPT !["src"] = FALSE]
              /\ UNCHANGED <<run, Rec, mark, markOld, tgt, lock, cpc, rpc, daemon>>
\* The wrong order: the copy goes ahead with the plugin still running at the source, and the
\* destination starts the copied watch as soon as the copy is verified.
CWatchEarly == /\ StartBeforeStop /\ Up /\ cpc = "verified" /\ ~watch["dst"]
               /\ watch' = [watch EXCEPT !["dst"] = TRUE]
               /\ UNCHANGED <<run, Rec, mark, markOld, tgt, lock, cpc, rpc, daemon>>

Carry == CWatchStop \/ CWatchEarly \/ CStart \/ CImport \/ CListFiles \/ CVerify \/ CClose \/ CStopCheck \/ CPoint \/ CResCheck
         \/ COpen \/ CLaunch \/ CLaunchFail \/ CStarted \/ CCommit
         \/ RB1 \/ RB2 \/ RB3 \/ RB4 \/ RB5 \/ RB6 \/ RBFail

\* ---------------- the daemon stops, and the next one recovers ----------------
\* Whatever the daemon held in memory goes: the act, the lock (its pid is dead), the files
\* list of an import whose mark never came.
Stop == /\ Up /\ daemon' = "down"
        /\ cpc' = (IF cpc \in Active THEN "dead" ELSE cpc)
        /\ rpc' = (IF rpc \in RActive THEN "idle" ELSE rpc)
        /\ lock' = "free" /\ markOld' = (mark /= "none")
        /\ UNCHANGED <<run, Rec, mark, tgt, watch>>
Start == daemon = "down" /\ daemon' = "up"
         /\ UNCHANGED <<run, Rec, mark, markOld, tgt, lock, cpc, rpc, watch>>

\* recoverCrossings at a parent's service start, under the child lock (recover-crossing.ts:65).
RBegin == /\ Up /\ rpc = "idle" /\ lock = "free" /\ mark /= "none" /\ markOld
          /\ lock' = "recover" /\ rpc' = "readDst"
          /\ UNCHANGED <<run, Rec, mark, markOld, tgt, cpc, daemon, watch>>
\* 1. The destination holds the target session: finish (:96-119). The mark names the target
\* session from "verified" on, and names the destination's tab from "launching" on.
RReadDst == /\ Up /\ rpc = "readDst"
            /\ IF run["dst"] = "running" /\ mark \in {"verified", "stopped", "launching"}
               THEN /\ tgt' = "kept" /\ host' = "dst" /\ paneSet' = TRUE /\ exited' = FALSE /\ departed' = TRUE
                    /\ mark' = "none" /\ lock' = "free" /\ rpc' = "idle"
               ELSE rpc' = "closeDst" /\ UNCHANGED <<tgt, host, paneSet, exited, departed, mark, lock>>
            /\ UNCHANGED <<run, failed, markOld, cpc, daemon, watch>>
\* 2a. It does not run there, and the mark names a tab the carry opened: that tab closes before
\* anything is undone, because herdr reports a harness only once it loads, so that tab's session
\* may still come up (closeOpened, recover-crossing.ts:92-116, #291). A pane that is gone is not
\* the crossing's to close, and the undo goes on.
RCloseDst == /\ Up /\ rpc = "closeDst" /\ run["dst"] /= "running" /\ mark = "launching"
             /\ run' = [run EXCEPT !["dst"] = "none"] /\ rpc' = "readSrc"
             /\ UNCHANGED <<Rec, mark, markOld, tgt, lock, cpc, daemon, watch>>
\* 2b. The tab will not close, or the destination cannot be read: nothing changes, and the mark
\* stays for the next start (recover-crossing.ts:146). Taking this step late stands for a
\* daemon that starts again.
RCloseFail == /\ Up /\ rpc = "closeDst" /\ run["dst"] /= "running" /\ mark = "launching"
              /\ rpc' = "idle"
              /\ UNCHANGED <<run, Rec, mark, markOld, tgt, lock, cpc, daemon, watch>>
\* 2c. Undo: discard the files the mark lists, point the record at the source (:122-151).
RReadSrc == /\ Up /\ rpc = "readSrc" /\ run["dst"] = "none"
            /\ tgt' = (IF tgt = "listed" THEN "none" ELSE tgt)
            /\ host' = "src" /\ paneSet' = TRUE
            /\ IF run["src"] = "running"
               THEN exited' = FALSE /\ mark' = "none" /\ lock' = "free" /\ rpc' = "idle"
               ELSE exited' = TRUE /\ rpc' = "resume" /\ UNCHANGED <<mark, lock>>
            /\ UNCHANGED <<run, failed, departed, markOld, cpc, daemon, watch>>
\* 3. It ran nowhere: the mark goes, with crossingFailed in its place, then resumeChild on the
\* source (:167-179, #292). Until that start names a pane, the record stays exited.
RDropMark == /\ Up /\ rpc = "resume" /\ mark' = "none" /\ failed' = TRUE /\ rpc' = "res2"
             /\ UNCHANGED <<run, Rec, markOld, tgt, lock, cpc, daemon, watch>>
RResCheck == /\ Up /\ rpc = "res2"
             /\ IF run["src"] /= "none"
                THEN lock' = "free" /\ rpc' = "idle" /\ UNCHANGED <<exited, paneSet, failed>>
                ELSE paneSet' = FALSE /\ rpc' = "res3" /\ UNCHANGED <<exited, failed, lock>>
             /\ UNCHANGED <<run, host, departed, mark, markOld, tgt, cpc, daemon, watch>>
\* The tab opens, and runOpens drops the exit and the failure together (#292).
RResOpens == /\ Up /\ rpc = "res3" /\ paneSet' = TRUE /\ exited' = FALSE /\ failed' = FALSE /\ rpc' = "res4"
             /\ UNCHANGED <<run, host, departed, mark, markOld, tgt, lock, cpc, daemon, watch>>
RLaunch == /\ Up /\ rpc = "res4" /\ run' = [run EXCEPT !["src"] = "starting"] /\ rpc' = "res5"
           /\ UNCHANGED <<Rec, mark, markOld, tgt, lock, cpc, daemon, watch>>
RStarted == /\ Up /\ rpc = "res5" /\ run["src"] = "running" /\ lock' = "free" /\ rpc' = "idle"
            /\ UNCHANGED <<run, Rec, mark, markOld, tgt, cpc, daemon, watch>>
\* A start that fails after its tab exists closes its pane and puts the run before it back, with
\* the exit and the crossingFailed (:226-251).
RFail == /\ Up /\ rpc \in {"res4", "res5"} /\ run["src"] /= "running"
         /\ run' = [run EXCEPT !["src"] = "none"] /\ failed' = TRUE /\ exited' = TRUE
         /\ lock' = "free" /\ rpc' = "idle"
         /\ UNCHANGED <<host, paneSet, departed, mark, markOld, tgt, cpc, daemon, watch>>

Recover == RBegin \/ RReadDst \/ RCloseDst \/ RCloseFail \/ RReadSrc \/ RDropMark \/ RResCheck
           \/ RResOpens \/ RLaunch \/ RStarted \/ RFail

\* ---------------- herdr, the watcher and other starters ----------------
\* herdr reports a harness whose launch line was typed, whatever the daemon is doing.
Detect(m) == run[m] = "starting" /\ run' = [run EXCEPT ![m] = "running"]
             /\ UNCHANGED <<Rec, mark, markOld, tgt, lock, cpc, rpc, daemon, watch>>
\* The watcher marks exited a live record whose pane runs no session. It skips a crossing child
\* and a record with no pane (watcher.ts:362-370).
WatcherExit == /\ Up /\ mark = "none" /\ ~exited /\ paneSet /\ run[host] = "none"
               /\ exited' = TRUE
               /\ UNCHANGED <<run, host, paneSet, failed, departed, mark, markOld, tgt, lock, cpc, rpc, daemon, watch>>
\* Someone else starts the session on the source, whose panes don't hold it then. The source
\* keeps its session file through the crossing. A start on the destination from the copy needs
\* a session id no record there names, which this model leaves out.
OtherResume(peer) ==
  /\ IF peer THEN PeerResumes /\ ~(CarrySessionLock /\ lock /= "free") ELSE HandResumes
  /\ run["src"] = "none"
  /\ run' = [run EXCEPT !["src"] = "running"]
  /\ UNCHANGED <<Rec, mark, markOld, tgt, lock, cpc, rpc, daemon, watch>>

\* A watch runs where its owner's record points once no crossing holds the child: the daemon there
\* arms it from its cursor. The record names its machine with no mark and the lock free after a
\* commit, after a rollback and after a recovery, so this one step stands for all three starts.
WatchArms == /\ mark = "none" /\ lock = "free" /\ ~failed /\ \A m \in M : ~watch[m]
             /\ watch' = [watch EXCEPT ![host] = TRUE]
             /\ UNCHANGED <<run, Rec, mark, markOld, tgt, lock, cpc, rpc, daemon>>

Next == WatchArms \/ Carry \/ Recover \/ Stop \/ Start \/ WatcherExit
        \/ \E m \in M : Detect(m)
        \/ \E b \in BOOLEAN : OtherResume(b)
Spec == Init /\ [][Next]_vars

\* ---- Invariants ----
\* 2a across machines. A session runs in at most one place, counting a harness herdr has not
\* yet reported.
SessionOnePlace == Cardinality({m \in M : run[m] /= "none"}) <= 1
\* 4 for a crossing. No act holds the child, and its record names no pane, no exit, no mark and
\* no crossingFailed: nothing would repair it, and nothing tells a person where the session is.
RecordNeverStranded == ~(lock = "free" /\ mark = "none" /\ ~exited /\ ~failed /\ ~paneSet)
\* Every file a crossing wrote on the destination is either kept or listed before it is
\* written, so a rollback or a recovery can remove it (#293). The copy is "listed" once the
\* import has written its own list, which is the one step in which the files exist: the carry
\* then reads it back, verifies the copy and writes the mark.
\* A copy the carry lists is accounted for once the mark names it, which the verified stage
\* does, or once the crossing ended: then the next daemon's discard or commit settles it.
CopyAccounted == tgt = "listed" => mark /= "checked" \/ cpc \in {"dead", "done"}
\* A finished crossing records the place it left, which retirement walks (#261).
LeftPlaceRecorded == (host = "dst" /\ mark = "none" /\ ~failed) => departed
\* A watch's plugin runs on at most one machine, so its source is never read twice.
WatchOnePlace == Cardinality({m \in M : watch[m]}) <= 1
====
