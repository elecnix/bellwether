---- MODULE RunEnd ----
\* Who may end an agent, close a pane or type into one
\* (docs/design/ending-agents.md), written before the code.
\*
\* A session id names a conversation, not a running process, so the proof is
\* the process Bellwether itself started. One child, the panes it can be in, a
\* pane beside it in the same tab, and the people and programs that use them.
\*
\* What the spec judges:
\*   StrangerSpared  no signal reaches a process that is not the child's
\*   EmptyAtClose    no pane closes with anything in it beyond the jobs a move
\*                   listed when it began
\*   TextToOwn       the start line reaches nothing but a shell at its prompt
\*   OwnSession      the record never names a stranger's session
\*   OneRun          Bellwether never starts a session that still runs, or that
\*                   a wrapper in the pane it looked at is about to start again
\*   NoVainEnd       no restart or move ends an agent when herdr already shows
\*                   the session in another pane, so nothing could start
\*   NoLateStart     nothing starts once an act has said that it gave up
\*   EndedHasEnded   the record calls no agent ended that still runs
\*   ActEnds         every act ends, also behind a program that stays in front
\*   SameSession     a restart or a move goes on in the session the agent left
\*   ProofIsChild    the proven process is the run the record speaks of
\*   KillAfterTerm   SIGKILL goes only to the process this act sent SIGTERM
\*   CallerIsAgent   an act on oneself runs only for the child's own agent
\*   OnlyLiveBlocks  a pane that is an empty shell never stops a start, though
\*                   herdr goes on listing the session there
\*
\* A look and the act it allows are ONE step here. In the code they are two,
\* and herdr takes no condition with a close or a text, so something that
\* arrives between them is outside this spec. "Holds" does not say that gap is
\* closed: section 8 of the design names it.
\*
\* The rest the spec leaves out is in the design's section 7. Close to these
\* rules: an adoption here of a session whose record says it runs on another
\* machine; an agent that herdr does not list; a wrapper that pauses in a pane
\* other than the record's; and a person who opens the child's own session by
\* hand and whom the parent then confirms, since nothing tells that agent from
\* the child.
EXTENDS Naturals, FiniteSets

\* Each constant turns one rule off, so that its invariant must break.
CONSTANTS
  ProofBySession,    \* the pane's agent is proven by the session it shows
  KeepOldAfterFork,  \* the record keeps the session the child has left
  CloseTab,          \* a close takes the whole tab
  SessionFromPane,   \* the record takes the session a pane shows
  EmptyByPid,        \* only the shell's pid is compared, not the program it runs now
  EmptyByChildren,   \* a job counts only while it is the shell's child
  StartAfterSignal,  \* the start line goes out with no look at the pane
  EmptyWhileBusy,    \* a shell that is busy by itself counts as at its prompt
  ProveAnyone,       \* the prove call takes any harness in the pane
  KillByRecord,      \* the look before SIGKILL reads the record again
  StopUnlocked,      \* a stop does not hold the child lock
  ProveByArguments,  \* the prove call takes the launch line's arguments over the session
  ProveUnlocked,     \* the prove call does not take the child lock
  CallerBelow,       \* any agent below the proven process may ask
  BindTwice,         \* the listener stays open after its first connection
  ListenOn,          \* the listener outlives the launch it was opened for
  BindPending,       \* a binding that is still pending proves its process
  KeepProofOnFollow, \* the record moves to another run and keeps the proof
  CopyUnproven,      \* a teleport copies and starts before it has a proof
  NoFirstLook,       \* another pane that shows the session is not looked for before the signal
  NoSecondLook,      \* nor right before the start
  ResumeBlind,       \* a resume does not look for the session in any pane
  TrustListing,      \* a listed pane stops a start though its shell is alone
  MoveBlind,         \* a move starts the other side whatever runs in the source pane
  MoveHarnessOnly,   \* a move asks only whether a harness runs there, not whether the shell is alone
  AcceptAnyJob,      \* a move closes over jobs that are not on its list
  EndBlind,          \* a record ends with its agent, whatever still runs in the pane
  WaitForever,       \* the wait for the shell has no bound
  LateStart,         \* the wait goes on after the act has said that it gave up
  RetryTyping,       \* the start line goes out again when its answer is lost
  PidOnly            \* a proof is a pid with no start time

\* Three describe the world, not a rule.
CONSTANTS
  HiddenBusy,        \* a busy shell can look as if it is at its prompt
                     \* (`read -e`, a terminal left raw): an open gap
  LeavesTerminal,    \* an agent can go on outside its pane's terminal, as in a
                     \* detached tmux, behind a shell that looks alone: an open gap
  Watching,          \* no rule and no world: it keeps the marks the reachability checks read
  OnlyOldSessions    \* a stranger opens only a session the child has left

P1 == "p1"  \* the child's pane
P2 == "p2"  \* beside it in the same tab, with somebody's agent
P3 == "p3"  \* a pane opened later, in a tab of its own
P4 == "p4"  \* a tab Bellwether opens for a resume
Panes == {P1, P2, P3, P4}

Runs == {"c1", "c2", "hand"}  \* Bellwether's two launches, and a resume by hand
\* "rerun" is the launch line run again from the history, and "inner" an agent
\* the child started from its own shell.
Procs == Runs \cup {"respawn", "stranger", "rerun", "inner", "neighbour"}
Jobs == {"below", "orphan"}   \* a job of the shell's, and one it no longer owns
Shell == {"prompt", "busy", "hidden"}
None == "none"

VARIABLES
  fg,       \* what holds each pane's foreground: a process, the shell, or the pane is "none" or "closed"
  execd,    \* the stranger in P1 took the shell's own process
  wraps,    \* the child runs in a script that starts it again
  jobs,     \* background jobs in P1
  nested,   \* an agent the child started from its own shell runs
  sess,     \* the session each process runs
  stale,    \* the session herdr still lists in a pane whose agent has left
  away,     \* the agent that runs outside its pane's terminal
  far,      \* a copy of the session runs on another machine
  used,     \* the processes that have run
  listening, \* the launch's socket is open
  rpane, rsess, proof, \* the child's record: its pane, its session, its proven process
  life,     \* and its state: "runs"; "held", ended with its pane still in use; or "ended"
  act, stage, target, kills, listed, \* the act that holds the lock: its signal's target, its `kill`, its list of jobs
  run,      \* ghost: the run the record speaks of
  owned,    \* ghost: the processes that are the child's
  struck, badClose, badText, twice, badKill, badCaller, badSess, badEnd, badLate, \* ghosts: a rule was broken
  did       \* ghost: what the last act that came to its end was

world == <<fg, execd, wraps, jobs, nested, sess, stale, away, far, used>>
record == <<listening, rpane, rsess, proof, life>>
doing == <<act, stage, target, kills, listed>>
truth == <<run, owned>>
broken == <<struck, badClose, badText, twice, badKill, badCaller, badSess, badEnd, badLate, did>>
vars == <<world, record, doing, truth, broken>>

Alive(p) == away = p \/ (p = "inner" /\ nested) \/ \E q \in Panes : fg[q] = p
Runs2(s) == \E p \in Procs : Alive(p) /\ sess[p] = s

\* The wrapper in the record's pane is between two runs of the session.
Comes(s) == rpane = P1 /\ fg[P1] = "loop" /\ sess["c1"] = s

Mark(marks) == did' = IF Watching THEN marks ELSE did

Init ==
  /\ fg = [p \in Panes |-> CASE p = P1 -> "c1" [] p = P2 -> "neighbour" [] OTHER -> None]
  /\ execd = FALSE /\ wraps \in BOOLEAN /\ jobs = {} /\ nested = FALSE
  /\ sess = [p \in Procs |-> CASE p = "c1" -> "own" [] p = "neighbour" -> "other" [] OTHER -> None]
  /\ stale = [p \in Panes |-> None] /\ away = None
  /\ far = None /\ used = {"c1", "neighbour"}
  /\ listening = TRUE /\ rpane = P1 /\ rsess = "own" /\ proof = None /\ life = "runs"
  /\ act = None /\ stage = None /\ target = None /\ kills = FALSE /\ listed = {}
  /\ run = "c1" /\ owned = {"c1"}
  /\ struck = FALSE /\ badClose = FALSE /\ badText = FALSE /\ twice = FALSE
  /\ badKill = FALSE /\ badCaller = FALSE /\ badSess = FALSE /\ badEnd = FALSE /\ badLate = FALSE /\ did = {}

\* ---- The launch's handshake ----

\* The launcher connects, becomes the harness, and is bound.
Connect ==
  /\ listening /\ fg[P1] = "c1" /\ proof = None
  /\ proof' = "c1" /\ listening' = BindTwice
  /\ UNCHANGED <<world, rpane, rsess, life, doing, truth, broken>>

\* Another process connects first. It is no launcher below this shell, so its
\* pending binding never becomes a proof.
Intrude ==
  /\ listening /\ proof = None
  /\ proof' = IF BindPending THEN "neighbour" ELSE proof
  /\ listening' = FALSE
  /\ UNCHANGED <<world, rpane, rsess, life, doing, truth, broken>>

\* An agent below the child runs the launch line again. It meets every check,
\* so only a listener that has closed keeps it out.
ConnectsAgain ==
  /\ listening /\ proof = "c1" /\ nested
  /\ proof' = "inner" /\ listening' = FALSE
  /\ UNCHANGED <<world, rpane, rsess, life, doing, truth, broken>>

\* ---- What people and programs do ----

\* What a pane shows once the process in it has ended. A wrapper pauses before it
\* starts the agent again, and it does so once.
After(p) ==
  IF fg[p] = "stranger" /\ execd THEN "closed"
  ELSE IF fg[p] = "c1" /\ wraps THEN "loop" ELSE "prompt"

Ends(p) ==
  /\ fg' = [fg EXCEPT ![p] = After(p)]
  /\ nested' = (nested /\ fg[p] # "c1")
  /\ execd' = (execd /\ fg[p] # "stranger")
  /\ \E s \in {None, sess[fg[p]]} :  \* herdr drops the session at once, or lists it on
       stale' = [stale EXCEPT ![p] = IF After(p) = "closed" THEN None ELSE s]

\* The launch is over for its listener: its process ended, the record moved to
\* another run, or a person's word gave the proof.
LaunchOver == listening' = (listening /\ ListenOn)

\* An agent quits by itself.
Leaves ==
  /\ \E p \in {P1, P3, P4} : fg[p] \in Procs /\ Ends(p)
  /\ LaunchOver
  /\ UNCHANGED <<wraps, jobs, sess, used, away, far, rpane, rsess, proof, life, doing, truth, broken>>

\* The wrapper's pause ends: it starts the agent again, or a person stops it.
Loops ==
  /\ fg[P1] = "loop"
  /\ \/ /\ fg' = [fg EXCEPT ![P1] = "respawn"] /\ stale' = [stale EXCEPT ![P1] = None]
        /\ sess' = [sess EXCEPT !["respawn"] = sess["c1"]] /\ used' = used \cup {"respawn"}
     \/ fg' = [fg EXCEPT ![P1] = "prompt"] /\ UNCHANGED <<sess, used, stale>>
  /\ UNCHANGED <<execd, wraps, jobs, nested, away, far, record, doing, truth, broken>>

\* Somebody starts an agent in the shell the child left: a new session, the
\* child's own, or the one the child has left behind.
StrangerStarts ==
  /\ fg[P1] = "prompt" /\ used \cap {"stranger", "rerun"} = {}
  /\ \E s \in {"other", "own", "fork"}, x \in BOOLEAN :
       /\ s = "fork" => sess["c1"] = "fork" /\ ~OnlyOldSessions
       /\ s = "own" => (OnlyOldSessions => sess["c1"] = "fork")
       /\ sess' = [sess EXCEPT !["stranger"] = s]
       /\ execd' = x
  /\ fg' = [fg EXCEPT ![P1] = "stranger"] /\ stale' = [stale EXCEPT ![P1] = None]
  /\ used' = used \cup {"stranger"}
  /\ UNCHANGED <<wraps, jobs, nested, away, far, record, doing, truth, broken>>

\* The launch line is run again from the shell's history. It has the child's
\* arguments and opens a session of its own.
Rerun ==
  /\ fg[P1] = "prompt" /\ used \cap {"stranger", "rerun"} = {}
  /\ fg' = [fg EXCEPT ![P1] = "rerun"] /\ stale' = [stale EXCEPT ![P1] = None]
  /\ sess' = [sess EXCEPT !["rerun"] = "other"]
  /\ used' = used \cup {"rerun"}
  /\ proof' = IF listening THEN "rerun" ELSE proof
  /\ listening' = FALSE
  /\ UNCHANGED <<execd, wraps, jobs, nested, away, far, rpane, rsess, life, doing, truth, broken>>

\* The child goes on in a new session, as after a fork. What the proven
\* process reports itself is the one thing that moves the record's session.
Fork ==
  /\ fg[P1] = "c1" /\ sess["c1"] = "own"
  /\ ~listening \/ proof # None  \* the launcher becomes the harness only once it is answered
  /\ sess' = [sess EXCEPT !["c1"] = "fork"]
  /\ rsess' = IF (proof = "c1" \/ ProofBySession) /\ ~KeepOldAfterFork THEN "fork" ELSE rsess
  /\ UNCHANGED <<fg, execd, wraps, jobs, nested, stale, away, far, used, listening, rpane, proof, life, doing, truth, broken>>

\* The shell runs something of its own, such as `read` or a loop.
ShellWorks ==
  /\ \/ fg[P1] = "prompt" /\ fg' = [fg EXCEPT ![P1] = "busy"]
     \/ fg[P1] = "prompt" /\ HiddenBusy /\ fg' = [fg EXCEPT ![P1] = "hidden"]
     \/ fg[P1] \in {"busy", "hidden"} /\ fg' = [fg EXCEPT ![P1] = "prompt"]
  /\ UNCHANGED <<execd, wraps, jobs, nested, sess, stale, away, far, used, record, doing, truth, broken>>

JobStarts ==
  /\ fg[P1] # "closed"
  /\ \E j \in Jobs \ jobs : jobs' = jobs \cup {j}
  /\ UNCHANGED <<fg, execd, wraps, nested, sess, stale, away, far, used, record, doing, truth, broken>>

NestedStarts ==
  /\ fg[P1] = "c1" /\ ~nested
  /\ nested' = TRUE
  /\ UNCHANGED <<fg, execd, wraps, jobs, sess, stale, away, far, used, record, doing, truth, broken>>

\* A person opens the child's session in a pane of their own, also while the
\* child still runs.
HandResumes ==
  /\ fg[P3] = None /\ "hand" \notin used
  /\ far = None
  /\ fg' = [fg EXCEPT ![P3] = "hand"]
  /\ sess' = [sess EXCEPT !["hand"] = rsess]
  /\ used' = used \cup {"hand"}
  /\ UNCHANGED <<execd, wraps, jobs, nested, stale, away, far, record, doing, truth, broken>>

\* herdr stops listing a session whose agent has left.
Unlists ==
  /\ \E p \in Panes : stale[p] # None /\ stale' = [stale EXCEPT ![p] = None]
  /\ UNCHANGED <<fg, execd, wraps, jobs, nested, sess, away, far, used, record, doing, truth, broken>>

\* The agent in the person's pane goes on without its terminal, and the pane
\* shows a shell alone at its prompt.
GoesAway ==
  /\ LeavesTerminal /\ fg[P3] = "hand"
  /\ away' = "hand" /\ fg' = [fg EXCEPT ![P3] = "prompt"]
  /\ stale' = [stale EXCEPT ![P3] = sess["hand"]]
  /\ UNCHANGED <<execd, wraps, jobs, nested, sess, far, used, record, doing, truth, broken>>

\* ---- The record's other writers ----

\* The record follows the child to the pane where it was resumed by hand, once
\* no agent is left in the old one. Under the child lock.
Follows ==
  /\ act = None \/ (StopUnlocked /\ act = "stop")
  /\ far = None /\ fg[P3] = "hand" /\ rpane # P3
  /\ sess["hand"] = rsess /\ fg[rpane] \notin Procs
  /\ rpane' = P3 /\ life' = "runs"
  /\ proof' = IF KeepProofOnFollow THEN proof ELSE None
  /\ run' = "hand" /\ owned' = owned \cup {"hand"}
  /\ LaunchOver
  /\ UNCHANGED <<world, rsess, doing, broken>>

\* A look at the pane.
Looks ==
  /\ SessionFromPane /\ fg[rpane] \in Procs
  /\ rsess' = sess[fg[rpane]]
  /\ UNCHANGED <<world, listening, rpane, proof, life, doing, truth, broken>>

\* The parent names the process in the record's pane. It must be the child by
\* its own word: the session it reports is the record's. Its arguments count only
\* while it reports none, and every agent here reports one. Under the child lock.
Proves ==
  /\ act = None \/ ProveUnlocked \/ (StopUnlocked /\ act = "stop")
  /\ far = None /\ fg[rpane] \in Procs /\ proof # fg[rpane]
  /\ LET p == fg[rpane] IN
       /\ sess[p] = rsess \/ ProveAnyone \/ (ProveByArguments /\ p = "rerun")
       /\ proof' = p
       /\ run' = IF sess[p] = rsess THEN p ELSE run
       /\ owned' = IF sess[p] = rsess THEN owned \cup {p} ELSE owned
  /\ life' = "runs"
  /\ LaunchOver
  /\ UNCHANGED <<world, rpane, rsess, doing, broken>>

\* ---- The looks ----

\* The process an act may signal now, or none.
Proven ==
  IF ProofBySession
  THEN IF fg[rpane] \in Procs /\ sess[fg[rpane]] = rsess THEN fg[rpane] ELSE None
  ELSE IF proof # None /\ Alive(proof) THEN proof
  ELSE IF PidOnly /\ proof # None /\ Alive("stranger") THEN "stranger"
  ELSE None

\* The shell is at its prompt, as far as the look can tell.
AtPrompt(p) ==
  \/ fg[p] \in {"prompt", "hidden"}
  \/ EmptyWhileBusy /\ fg[p] = "busy"
  \/ EmptyByPid /\ p = P1 /\ execd  \* `exec claude`: the shell's pid, raw like a prompt

\* Nothing is left in the pane that could start the agent again.
Quiet(p) == fg[p] = "closed" \/ AtPrompt(p)

\* What the record says of an agent that has ended.
Over == IF Quiet(rpane) \/ EndBlind THEN "ended" ELSE "held"
Settled == IF life = "held" /\ Over = "ended" THEN {IF fg[rpane] = "closed" THEN "held-closed" ELSE "held-settled"} ELSE {}

\* The jobs the look before a close sees in the pane.
JobsSeen(p) ==
  IF p # P1 THEN {}
  ELSE IF EmptyByChildren THEN jobs \ {"orphan"} ELSE jobs

\* The session herdr lists in a pane. It can go on listing one that has ended.
Listed(p) == IF fg[p] \in Procs THEN sess[fg[p]] ELSE stale[p]

\* herdr lists the record's session in one of these panes, and the look at that
\* pane can't say that its shell is alone. That proves nothing, so it never lets
\* an act end an agent. It is reason enough to start nothing.
ShownIn(panes) ==
  \E q \in panes : Listed(q) = rsess /\ (TrustListing \/ ~(AtPrompt(q) /\ JobsSeen(q) = {}))
ShownElsewhere == ShownIn(Panes \ {rpane})

\* Close a pane. The ghost says whether anything was in it.
Close(p, allowed) ==
  /\ fg' = [q \in Panes |-> IF q = p \/ (CloseTab /\ p = P1 /\ q = P2) THEN "closed" ELSE fg[q]]
  /\ badClose' = (badClose \/ fg[p] # "prompt" \/ (p = P1 /\ ~(jobs \subseteq allowed)) \/ (CloseTab /\ p = P1 /\ fg[P2] \in Procs))
  /\ jobs' = IF p = P1 THEN {} ELSE jobs
  /\ stale' = [stale EXCEPT ![p] = None]
  /\ execd' = (execd /\ p # P1)

\* Processes that aren't the child's. What its own wrapper started again is.
Strangers == Procs \ (owned \cup {"respawn"})

\* ---- The acts ----

\* The watcher hears that the agent has ended, and later that a pane it left in
\* use has closed. It runs no timer, so it doesn't hear that the program there
\* has ended: the next act on the child finds that out. Under the child lock.
WatcherEnds ==
  /\ act = None \/ (StopUnlocked /\ act = "stop")
  /\ far = None /\ ~Alive(run)
  /\ life = "runs" \/ (life = "held" /\ fg[rpane] = "closed")
  /\ life' = Over
  /\ Mark(Settled)
  /\ UNCHANGED <<world, listening, rpane, rsess, proof, doing, truth, struck, badClose, badText, twice, badKill, badCaller, badSess, badEnd, badLate>>

\* An act begins with its signal, on one look. The caller is the child's parent
\* or an agent that says it is the child. The spec takes the walk from the caller
\* up to its agent as given: `by` is the agent that walk finds.
Signals ==
  /\ act = None /\ far = None /\ Proven # None /\ fg[rpane] # "closed"
  /\ \E a \in {"restart", "stop", "move"}, k \in BOOLEAN, by \in {"parent"} \cup {q \in Procs : Alive(q)} :
       /\ k => a = "stop"
       /\ by # "parent" => a # "stop"
       /\ a # "stop" => NoFirstLook \/ ~ShownElsewhere
       /\ by \in {"parent", Proven} \/ (CallerBelow /\ by = "inner")
       /\ act' = a /\ kills' = k
       /\ badCaller' = (badCaller \/ (by # "parent" /\ by \in Strangers))
       /\ badEnd' = (badEnd \/ (a # "stop" /\ ShownElsewhere))
  /\ stage' = "termed" /\ target' = Proven
  /\ listed' = IF act' = "move" THEN jobs ELSE {}
  /\ struck' = (struck \/ Proven \in Strangers)
  /\ UNCHANGED <<world, record, truth, badClose, badText, twice, badKill, badSess, badLate, did>>

\* The signalled process ends. A wrapper may start the agent again.
TargetEnds ==
  /\ stage \in {"termed", "killed"}
  /\ \E p \in Panes : fg[p] = target /\ Ends(p)
  /\ LaunchOver
  /\ UNCHANGED <<wraps, jobs, sess, used, away, far, rpane, rsess, proof, life, doing, truth, broken>>

\* It still runs after the bound: the act says so and leaves everything.
GivesUp ==
  /\ stage \in {"termed", "killed"} /\ Alive(target)
  /\ act' = None /\ stage' = None /\ target' = None /\ kills' = FALSE /\ listed' = {}
  /\ UNCHANGED <<world, record, truth, broken>>

\* A stop with `kill` looks a second time and sends SIGKILL.
Kills ==
  /\ act = "stop" /\ stage = "termed" /\ kills
  /\ LET t == IF KillByRecord THEN Proven ELSE target IN
       /\ t # None /\ Alive(t)
       /\ badKill' = (badKill \/ t # target)
       /\ struck' = (struck \/ t \in Strangers)
       /\ target' = t
  /\ stage' = "killed"
  /\ UNCHANGED <<world, record, act, kills, listed, truth, badClose, badText, twice, badCaller, badSess, badEnd, badLate, did>>

\* The restart types its start line into the pane the agent left.
Types ==
  /\ act = "restart" /\ stage \in {"termed", "typed", "late"} /\ ~Alive(target)
  /\ badLate' = (badLate \/ stage = "late")
  /\ stage = "typed" => RetryTyping
  /\ NoSecondLook \/ ~ShownElsewhere
  /\ AtPrompt(rpane) \/ StartAfterSignal \/ stage = "typed"
  /\ IF fg[rpane] = "prompt" /\ "c2" \notin used
     THEN /\ fg' = [fg EXCEPT ![rpane] = "c2"]
          /\ sess' = [sess EXCEPT !["c2"] = rsess] /\ stale' = [stale EXCEPT ![rpane] = None]
          /\ used' = used \cup {"c2"}
          /\ proof' = "c2" /\ run' = "c2" /\ owned' = owned \cup {"c2"}
          /\ twice' = (twice \/ Runs2(rsess) \/ Comes(rsess) \/ far = rsess)
          /\ badSess' = (badSess \/ sess[target] # rsess)
          /\ Mark({"restart"} \cup (IF sess[target] = "fork" THEN {"restart-forked"} ELSE {})
                  \cup (IF target \in {"hand", "respawn"} THEN {"restart-proven-by-hand"} ELSE {})
                  \cup (IF \E q \in Panes \ {rpane} : Listed(q) = rsess THEN {"restart-past-listing"} ELSE {}))
          /\ UNCHANGED badText
     ELSE /\ badText' = (badText \/ fg[rpane] # "prompt")
          /\ UNCHANGED <<fg, sess, stale, used, proof, run, owned, twice, badSess, did>>
  /\ life' = "runs"
  /\ IF RetryTyping /\ stage = "termed"
     THEN stage' = "typed" /\ UNCHANGED <<act, target, kills, listed>>
     ELSE act' = None /\ stage' = None /\ target' = None /\ kills' = FALSE /\ listed' = {}
  /\ UNCHANGED <<execd, wraps, jobs, nested, away, far, listening, rpane, rsess, struck, badClose, badKill, badCaller, badEnd>>

\* The wait has a bound. When it runs out and the shell still isn't alone at its
\* prompt, or another pane shows the session, nothing starts, and the record and
\* the reply say so. Waiting itself changes nothing, so it isn't a step.
Abandons ==
  /\ act = "restart" /\ stage = "termed" /\ ~Alive(target) /\ ~WaitForever
  /\ ~AtPrompt(rpane) \/ (~NoSecondLook /\ ShownElsewhere)
  /\ life' = Over
  /\ IF LateStart THEN stage' = "late" /\ UNCHANGED <<act, target, kills, listed>>
     ELSE act' = None /\ stage' = None /\ target' = None /\ kills' = FALSE /\ listed' = {}
  /\ Mark(IF AtPrompt(rpane) THEN {"blocked"} ELSE {"timeout-restart"})
  /\ UNCHANGED <<world, listening, rpane, rsess, proof, truth, struck, badClose, badText, twice, badKill, badCaller, badSess, badEnd, badLate>>

\* A stop whose process is gone, by its signal or before it, asks about the
\* record: it ends, or it says that the agent has ended and its pane is in use.
StopSettles ==
  /\ \/ act = "stop" /\ stage \in {"termed", "killed"} /\ ~Alive(target)
     \/ act = None /\ far = None /\ life # "ended" /\ ~Alive(run) /\ Proven = None /\ fg[rpane] \notin Procs
  /\ life' = IF life = "ended" THEN life ELSE Over
  /\ Mark(Settled \cup (IF act = "stop" THEN {"stop-live"} ELSE {}) \cup (IF stage = "killed" THEN {"stop-killed"} ELSE {}))
  /\ act' = "stop" /\ stage' = "closing" /\ target' = None /\ kills' = FALSE /\ listed' = {}
  /\ UNCHANGED <<world, listening, rpane, rsess, proof, truth, struck, badClose, badText, twice, badKill, badCaller, badSess, badEnd, badLate>>

\* Then it asks about the pane, and closes it or leaves it.
StopCloses ==
  /\ act = "stop" /\ stage = "closing"
  /\ IF fg[rpane] # "closed" /\ AtPrompt(rpane) /\ JobsSeen(rpane) = {}
     THEN Close(rpane, {}) /\ Mark(did \cup {"stop-closed"})
     ELSE UNCHANGED <<fg, jobs, execd, stale, badClose, did>>
  /\ act' = None /\ stage' = None
  /\ UNCHANGED <<wraps, nested, sess, away, far, used, record, target, kills, listed, truth, struck, badText, twice, badKill, badCaller, badSess, badEnd, badLate>>

\* A move starts the session on the other machine once the source has ended and
\* its shell is alone at its prompt, so no wrapper can start it again. Then it closes the
\* pane, with only the jobs it listed in it. From then on the record speaks of
\* the pane over there, so nothing here acts on the old one.
FarStarts ==
  /\ far = None
  /\ \/ act = "move" /\ stage \in {"termed", "late"} /\ ~Alive(target)
        /\ (Quiet(rpane) \/ MoveBlind \/ (MoveHarnessOnly /\ fg[rpane] \notin Procs))
        /\ (NoSecondLook \/ ~ShownElsewhere)
     \/ CopyUnproven /\ act = None /\ Proven = None /\ fg[rpane] \in Procs
  /\ far' = rsess
  /\ twice' = (twice \/ Runs2(rsess) \/ Comes(rsess))
  /\ badSess' = (badSess \/ (target # None /\ sess[target] # rsess))
  /\ act' = "move" /\ stage' = "closing" /\ target' = None
  /\ badLate' = (badLate \/ stage = "late")
  /\ Mark({"move"})
  /\ UNCHANGED <<fg, execd, wraps, jobs, nested, sess, stale, away, used, record, kills, listed, truth, struck, badClose, badText, badKill, badCaller, badEnd>>

\* Something runs there again, or another pane shows the session: nothing
\* starts elsewhere once the wait runs out, and the record stays with the source.
MoveStays ==
  /\ act = "move" /\ stage = "termed" /\ ~Alive(target) /\ ~WaitForever
  /\ ~Quiet(rpane) \/ (~NoSecondLook /\ ShownElsewhere)
  /\ life' = Over
  /\ IF LateStart THEN stage' = "late" /\ UNCHANGED <<act, target, kills, listed>>
     ELSE act' = None /\ stage' = None /\ target' = None /\ kills' = FALSE /\ listed' = {}
  /\ Mark(IF Quiet(rpane) THEN {"blocked"} ELSE {"timeout-move"})
  /\ UNCHANGED <<world, listening, rpane, rsess, proof, truth, struck, badClose, badText, twice, badKill, badCaller, badSess, badEnd, badLate>>

MoveCloses ==
  /\ act = "move" /\ stage = "closing"
  /\ IF fg[rpane] # "closed" /\ AtPrompt(rpane) /\ (JobsSeen(rpane) \subseteq listed \/ AcceptAnyJob)
     THEN Close(rpane, listed) /\ Mark({"move-closed"} \cup (IF jobs # {} THEN {"move-closed-jobs"} ELSE {}))
     ELSE UNCHANGED <<fg, jobs, execd, stale, badClose, did>>
  /\ act' = None /\ stage' = None /\ listed' = {}
  /\ UNCHANGED <<wraps, nested, sess, away, far, used, record, target, kills, truth, struck, badText, twice, badKill, badCaller, badSess, badEnd, badLate>>

\* A resume of an ended child opens a new tab, unless herdr shows its session in
\* a pane, the child's own last one included. It goes on in the record's session,
\* which for a child without proof can be the one from before a fork.
Resumes ==
  /\ act = None \/ (StopUnlocked /\ act = "stop")
  /\ life = "ended" \/ (life = "held" /\ Over = "ended")
  /\ far = None /\ "c2" \notin used
  /\ ResumeBlind \/ ~ShownIn(Panes)
  /\ twice' = (twice \/ Runs2(rsess) \/ Comes(rsess))
  /\ Mark({"resume"} \cup Settled)
  /\ fg' = [fg EXCEPT ![P4] = "c2"]
  /\ sess' = [sess EXCEPT !["c2"] = rsess]
  /\ used' = used \cup {"c2"}
  /\ rpane' = P4 /\ proof' = "c2" /\ life' = "runs"
  /\ run' = "c2" /\ owned' = owned \cup {"c2"}
  /\ UNCHANGED <<execd, wraps, jobs, nested, stale, away, far, listening, rsess, doing, struck, badClose, badText, badKill, badCaller, badSess, badEnd, badLate>>

Next ==
  \/ Connect \/ Intrude \/ ConnectsAgain \/ Leaves \/ Loops \/ StrangerStarts \/ Rerun \/ Fork \/ ShellWorks \/ JobStarts
  \/ NestedStarts \/ HandResumes \/ Unlists \/ GoesAway \/ Follows \/ Looks \/ Proves \/ WatcherEnds \/ Signals
  \/ TargetEnds \/ GivesUp \/ Kills \/ Types \/ Abandons \/ StopSettles \/ StopCloses
  \/ FarStarts \/ MoveStays \/ MoveCloses \/ Resumes

Spec == Init /\ [][Next]_vars

\* The daemon goes on with an act it has begun: it takes a next step while there
\* is one. People, programs and the watcher owe nothing.
Goes ==
  \/ GivesUp \/ Kills \/ Types \/ Abandons \/ (act # None /\ StopSettles) \/ StopCloses
  \/ FarStarts \/ MoveStays \/ MoveCloses
FairSpec == Spec /\ WF_vars(Goes)

TypeOK ==
  /\ fg \in [Panes -> Procs \cup Shell \cup {None, "loop", "closed"}]
  /\ stale \in [Panes -> {None, "own", "other", "fork"}] /\ away \in {None, "hand"}
  /\ jobs \subseteq Jobs /\ listed \subseteq Jobs /\ used \subseteq Procs /\ owned \subseteq Procs
  /\ proof \in Procs \cup {None} /\ target \in Procs \cup {None}
  /\ act \in {None, "restart", "stop", "move"}
  /\ stage \in {None, "termed", "killed", "typed", "late", "closing"}
  /\ life \in {"runs", "held", "ended"}

StrangerSpared == ~struck
EmptyAtClose == ~badClose
TextToOwn == ~badText
OwnSession == rsess # "other"
OneRun == ~twice
ProofIsChild == proof # None => proof = run
KillAfterTerm == ~badKill
CallerIsAgent == ~badCaller
SameSession == ~badSess
NoVainEnd == ~badEnd
NoLateStart == ~badLate
\* The record never calls an agent ended while it runs.
EndedHasEnded == life # "runs" => ~Alive(run)
\* Every act comes to its end, by its look or by the bound of its wait.
ActEnds == (act # None) ~> (act = None)
OnlyLiveBlocks ==
  ShownElsewhere => \E q \in Panes \ {rpane} : Listed(q) = rsess /\ ~(fg[q] = "prompt" /\ (q = P1 => jobs = {}))

\* A spec that always refuses would keep every rule above. Each of these must
\* break: the trace is an act that comes to its end, or one a live agent stops.
NeverRestarts == "restart" \notin did
NeverRestartsForked == "restart-forked" \notin did
NeverRestartsProven == "restart-proven-by-hand" \notin did
NeverRestartsPast == "restart-past-listing" \notin did
NeverResumes == "resume" \notin did
NeverStopsLive == "stop-live" \notin did
NeverStopsKilled == "stop-killed" \notin did
NeverClosesLive == ~({"stop-live", "stop-closed"} \subseteq did)
NeverMoves == "move" \notin did
NeverClosesMoved == "move-closed" \notin did
NeverClosesJobs == "move-closed-jobs" \notin did
NeverBlocks == "blocked" \notin did
\* The wait runs out behind a program, a wrapper's pause and an agent.
NeverTimesOut == "timeout-restart" \notin did
NeverTimesOutMove == "timeout-move" \notin did
NeverTimesOutLoop == ~("timeout-restart" \in did /\ fg[rpane] = "loop")
NeverTimesOutMoveLoop == ~("timeout-move" \in did /\ fg[rpane] = "loop")
\* A record says "ended, its pane still in use", and settles both ways.
NeverHolds == life # "held"
NeverSettles == "held-settled" \notin did
NeverSettlesClosed == "held-closed" \notin did
====
