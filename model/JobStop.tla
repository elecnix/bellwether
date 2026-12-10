---- MODULE JobStop ----
\* The stop an hour after a scheduled job's until (issue #631,
\* docs/design/scheduled-spawns.md, "Ending a job"). Two daemons meet during a
\* hand-over. Each takes the job's lock, checks the agent's work, stops the
\* agent through agent_stop without force or leaves it running, tells the owner
\* and records the outcome, and may stop at any step. The agent can start a turn
\* and change its work between the check and the stop, and a replace, which
\* takes the same lock, can bring the job back before the stop.
\*
\* Calibrations, each a bug the spec must catch:
\* Force closes a working agent, as agent_stop with force would.
\* NoProofs skips the check, so the stop closes an agent with unfinished work.
\* NoLock lets a replace run without the job's lock.
\* RecordFirst records the outcome before the owner's notice.
\* NoReceipt sends the notice without the receipt that makes it apply once.
EXTENDS Naturals

CONSTANTS Force, NoProofs, NoLock, RecordFirst, NoReceipt

Daemons == {"a", "b"}

\* jobState: active or ended.
\* stopDue: the ended job holds a stop that has not settled.
\* agent: idle, working (in a turn), closing (agent_stop took it) or gone.
\* work: clean, or unfinished (uncommitted, unpushed, or an open pull request).
\* lock: the daemon that holds the job's lock, or "none".
\* alive: the daemons that run.
\* stage: where each daemon stands in its stop: idle, read, checked, acted, told or recorded.
\* verdict: what each daemon's check or act decided: none, stop, leave or gone.
\* checked: the work as each daemon's check read it.
\* outcome: what the record settled: none, stopped, left or gone.
\* noticeKept: the owner's spool holds this end's stop notice.
\* notices: how many stop notices for this end reached the owner.
\* cutTurn: the stop closed an agent in the middle of a turn.
\* closedRefused: the stop closed an agent whose work its check would refuse.
\* stoppedActive: the stop closed the agent of a job a replace made active.
VARIABLES jobState, stopDue, agent, work, lock, alive, stage, verdict, checked, outcome,
          noticeKept, notices, cutTurn, closedRefused, stoppedActive

vars == <<jobState, stopDue, agent, work, lock, alive, stage, verdict, checked, outcome,
          noticeKept, notices, cutTurn, closedRefused, stoppedActive>>

flags == <<cutTurn, closedRefused, stoppedActive>>

\* The job reaches its until with its agent running, so a stop is due.
Init ==
  /\ jobState = "ended"
  /\ stopDue = TRUE
  /\ agent = "idle"
  /\ work \in {"clean", "unfinished"}
  /\ lock = "none"
  /\ alive = [d \in Daemons |-> TRUE]
  /\ stage = [d \in Daemons |-> "idle"]
  /\ verdict = [d \in Daemons |-> "none"]
  /\ checked = [d \in Daemons |-> "clean"]
  /\ outcome = "none"
  /\ noticeKept = FALSE
  /\ notices = 0
  /\ cutTurn = FALSE
  /\ closedRefused = FALSE
  /\ stoppedActive = FALSE

\* The agent's own steps: a turn starts, changes the work, ends, or the agent exits.
TurnStarts ==
  /\ agent = "idle"
  /\ agent' = "working"
  /\ UNCHANGED <<jobState, stopDue, work, lock, alive, stage, verdict, checked, outcome, noticeKept, notices, flags>>

WorkChanges ==
  /\ agent = "working"
  /\ work' \in {"clean", "unfinished"} \ {work}
  /\ UNCHANGED <<jobState, stopDue, agent, lock, alive, stage, verdict, checked, outcome, noticeKept, notices, flags>>

TurnEnds ==
  /\ agent = "working"
  /\ agent' = "idle"
  /\ UNCHANGED <<jobState, stopDue, work, lock, alive, stage, verdict, checked, outcome, noticeKept, notices, flags>>

AgentExits ==
  /\ agent \in {"idle", "working", "closing"}
  /\ agent' = "gone"
  /\ UNCHANGED <<jobState, stopDue, work, lock, alive, stage, verdict, checked, outcome, noticeKept, notices, flags>>

\* cron_add with replace: the job is active again and its stop is cancelled.
\* It takes the job's lock, unless NoLock.
Replace ==
  /\ jobState = "ended"
  /\ NoLock \/ lock = "none"
  /\ jobState' = "active"
  /\ stopDue' = FALSE
  /\ UNCHANGED <<agent, work, lock, alive, stage, verdict, checked, outcome, noticeKept, notices, flags>>

\* The job ends again at a later until, with a new stop and a new receipt.
EndAgain ==
  /\ jobState = "active"
  /\ lock = "none"
  /\ agent # "gone"
  /\ jobState' = "ended"
  /\ stopDue' = TRUE
  /\ outcome' = "none"
  /\ noticeKept' = FALSE
  /\ notices' = 0
  /\ UNCHANGED <<agent, work, lock, alive, stage, verdict, checked, flags>>

\* A pass finds the stop due and takes the lock.
Begin(d) ==
  /\ alive[d]
  /\ stage[d] = "idle"
  /\ lock = "none"
  /\ jobState = "ended"
  /\ stopDue
  /\ lock' = d
  /\ stage' = [stage EXCEPT ![d] = "read"]
  /\ UNCHANGED <<jobState, stopDue, agent, work, alive, verdict, checked, outcome, noticeKept, notices, flags>>

\* The checks: a busy agent or unfinished work leaves the agent running.
Check(d) ==
  /\ alive[d]
  /\ stage[d] = "read"
  /\ verdict' = [verdict EXCEPT ![d] =
       IF agent \in {"gone", "closing"} THEN "gone"
       ELSE IF agent = "working" /\ ~Force THEN "leave"
       ELSE IF work = "unfinished" /\ ~NoProofs THEN "leave"
       ELSE "stop"]
  /\ checked' = [checked EXCEPT ![d] = work]
  /\ stage' = [stage EXCEPT ![d] = "checked"]
  /\ UNCHANGED <<jobState, stopDue, agent, work, lock, alive, outcome, noticeKept, notices, flags>>

\* agent_stop without force refuses an agent in a turn, so the act reads the
\* agent again; a turn that started after the check leaves it running.
Act(d) ==
  /\ alive[d]
  /\ stage[d] = "checked"
  /\ LET closes == verdict[d] = "stop" /\ agent \in {"idle", "working"} /\ (agent = "idle" \/ Force)
     IN /\ agent' = IF closes THEN "closing" ELSE agent
        /\ verdict' = [verdict EXCEPT ![d] =
             IF verdict[d] # "stop" THEN verdict[d]
             ELSE IF closes THEN "stop"
             ELSE IF agent = "gone" THEN "gone"
             ELSE "leave"]
        /\ cutTurn' = (cutTurn \/ (closes /\ agent = "working"))
        /\ closedRefused' = (closedRefused \/ (closes /\ checked[d] = "unfinished"))
        /\ stoppedActive' = (stoppedActive \/ (closes /\ jobState = "active"))
  /\ stage' = [stage EXCEPT ![d] = "acted"]
  /\ UNCHANGED <<jobState, stopDue, work, lock, alive, checked, outcome, noticeKept, notices>>

Outcome(v) == CASE v = "stop" -> "stopped" [] v = "leave" -> "left" [] OTHER -> "gone"

Notify(d) ==
  /\ alive[d]
  /\ stage[d] = IF RecordFirst THEN "recorded" ELSE "acted"
  /\ notices' = IF noticeKept /\ ~NoReceipt THEN notices ELSE notices + 1
  /\ noticeKept' = TRUE
  /\ stage' = [stage EXCEPT ![d] = IF RecordFirst THEN "idle" ELSE "told"]
  /\ lock' = IF RecordFirst THEN "none" ELSE lock
  /\ UNCHANGED <<jobState, stopDue, agent, work, alive, verdict, checked, outcome, flags>>

\* The record settles the stop: no stop is due afterwards.
Record(d) ==
  /\ alive[d]
  /\ stage[d] = IF RecordFirst THEN "acted" ELSE "told"
  /\ outcome' = Outcome(verdict[d])
  /\ stopDue' = FALSE
  /\ stage' = [stage EXCEPT ![d] = IF RecordFirst THEN "recorded" ELSE "idle"]
  /\ lock' = IF RecordFirst THEN lock ELSE "none"
  /\ UNCHANGED <<jobState, agent, work, alive, verdict, checked, noticeKept, notices, flags>>

\* A daemon stops where it stands, which loses its stage and lets go of its lock.
Crash(d) ==
  /\ alive[d]
  /\ alive' = [alive EXCEPT ![d] = FALSE]
  /\ lock' = IF lock = d THEN "none" ELSE lock
  /\ stage' = [stage EXCEPT ![d] = "idle"]
  /\ UNCHANGED <<jobState, stopDue, agent, work, verdict, checked, outcome, noticeKept, notices, flags>>

DaemonStart(d) ==
  /\ ~alive[d]
  /\ alive' = [alive EXCEPT ![d] = TRUE]
  /\ UNCHANGED <<jobState, stopDue, agent, work, lock, stage, verdict, checked, outcome, noticeKept, notices, flags>>

Next ==
  \/ \E d \in Daemons : Begin(d) \/ Check(d) \/ Act(d) \/ Notify(d) \/ Record(d) \/ Crash(d) \/ DaemonStart(d)
  \/ TurnStarts \/ WorkChanges \/ TurnEnds \/ AgentExits
  \/ Replace \/ EndAgain

Spec == Init /\ [][Next]_vars

\* The stop never closes an agent in the middle of a turn.
NoTurnCut == ~cutTurn

\* The stop never closes an agent whose work its check read as unfinished.
\* A turn that starts and ends between the check and the act can still leave
\* work behind an agent the stop closes; retirement's own proofs keep that
\* worktree (src/core/retire.ts), as they do after a person's agent_stop.
ProofsHonored == ~closedRefused

\* A replace cancels the stop: the stop never closes the agent of an active job.
ReplaceCancelsStop == ~stoppedActive

\* The owner hears of one stop once, with a crash allowed between the notice and the record.
OneStopNotice == notices <= 1

\* A settled stop told the owner, whichever way it went.
SettledTold == outcome # "none" => noticeKept

====
