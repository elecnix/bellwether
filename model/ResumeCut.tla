------------------------------ MODULE ResumeCut ------------------------------
\* A plugin's resume request whose daemon ends before the request does (issue
\* #971): in line, or halfway through the start. Plugin.tla runs a resume in one
\* step, so it cannot show a resume cut between its mark, its tab, its start
\* command and the moment herdr names the session.
\*
\* One request, one key, one session, and a rival that starts the same session
\* once: the child's own parent, or another card's request that waited in line.
\* A rival runs in one step, under the lock a start holds. `phase` is the daemon's memory and ends
\* with it. `mark` is the key in the store, `kept` the request in the plugin's
\* starts.json, and a pane belongs to herdr, so those three outlast a daemon.
\*
\* Constants, and what each one off (or on) shows:
\*   PluginKeeps   the plugin keeps the request and asks the next daemon   Settles
\*   Look          a repeat of a marked key looks before it starts         OneCopy
\*   TellsPane     the pane goes on the mark before the start command: a
\*                 child's resume does this, a root session's does not
\*   BeganProves   a mark with no pane counts as proof that nothing started OneCopy,
\*                 which is true only where the resume tells its pane
\*   TrustShell    a marked pane that shows no session counts as proof too OneCopy
\*   ReadsRecord   the look also reads the pane the child's record names   OneCopy
\*   AsksPane      the look asks herdr for the pane by its id, so one that
\*                 moved is still found; off, it reads the pane list only  OneCopy
\*   KnowsHerdr    a pane another herdr server opened is never proof       OneCopy
\*   RivalLooks    a rival for a root reads the marks of other keys        OneCopy
EXTENDS Integers, FiniteSets

CONSTANTS PluginKeeps, Look, TellsPane, BeganProves, TrustShell, ReadsRecord, AsksPane,
          KnowsHerdr, RivalLooks, MaxCrash, MaxPane

VARIABLES up, crashes, phase, kept, mark, pane, opened, heard,
  record,  \* The pane a child's record names, 0 for none. A root's record is written too late to tell.
  rival,   \* 0 until the rival asks, then the pane it opened, or -1 when it was refused.
  moved,   \* The panes a person moved, which herdr lists under another id.
  herdr    \* FALSE once herdr restarted, after which it knows none of the panes before.

world == <<record, rival, moved, herdr>>
vars == <<up, crashes, phase, kept, mark, pane, opened, heard, world>>

Panes == 1..MaxPane
\* A key's mark: nothing, a resume under way with the pane it told (0 for none), or its outcome.
None == [state |-> "none", pane |-> 0]
Began(p) == [state |-> "began", pane |-> p]
Outcome(o) == [state |-> o, pane |-> 0]
Final == {"resumed", "refused"}

Init ==
  /\ up = TRUE
  /\ crashes = 0
  /\ phase = "line"
  /\ kept = TRUE
  /\ mark = None
  /\ pane = [p \in Panes |-> "unopened"]
  /\ opened = 0
  /\ heard = "nothing"
  /\ record = 0
  /\ rival = 0
  /\ moved = {}
  /\ herdr = TRUE

Shown == \E p \in Panes : pane[p] = "session"
\* A harness that was told to start counts as a copy before herdr names its session.
Copies == Cardinality({p \in Panes : pane[p] \in {"starting", "session"}})

\* What the look takes for a pane that is gone. A herdr that restarted knows none
\* of the panes before it, although a harness may outlive the server.
Gone(p) ==
  IF herdr THEN pane[p] = "gone" \/ (~AsksPane /\ p \in moved) ELSE ~KnowsHerdr

\* What a look at herdr answers for a marked key.
Verdict ==
  IF Shown THEN "runs"
  ELSE IF ReadsRecord /\ record # 0 /\ record # mark.pane /\ ~Gone(record) THEN "unsure"
  ELSE IF mark.pane = 0 THEN (IF BeganProves THEN "nothing-started" ELSE "unsure")
  ELSE IF Gone(mark.pane) \/ TrustShell THEN "nothing-started"
  ELSE "unsure"

\* A start holds the lock, so a rival waits for it, and the look too.
Busy == phase \in {"began", "tab", "told", "sent"}

\* A child's record names a pane until that pane is gone, and any start refuses until then.
HeldByRecord == TellsPane /\ record # 0 /\ pane[record] # "gone"

\* A rival for a root leaves a mark of its own, which stands until herdr shows the session.
RivalStarting == ~TellsPane /\ RivalLooks /\ rival > 0 /\ pane[rival] = "starting"

Settle(o) ==
  /\ mark' = Outcome(o)
  /\ phase' = "idle"

\* The request leaves the line: a key with no mark starts, and a marked one is looked at first.
Begin ==
  /\ up /\ phase = "line" /\ mark.state \in {"none", "began"}
  /\ IF mark.state = "none" /\ (Shown \/ HeldByRecord \/ RivalStarting)
       THEN Settle("refused")
     ELSE IF mark.state = "began" /\ Look /\ Verdict # "nothing-started"
       THEN Settle(IF Verdict = "runs" THEN "resumed" ELSE "refused")
       ELSE mark' = Began(0) /\ phase' = "began"
  /\ UNCHANGED <<up, crashes, kept, pane, opened, heard, world>>

OpenTab ==
  /\ up /\ phase = "began" /\ opened < MaxPane
  /\ opened' = opened + 1
  /\ pane' = [pane EXCEPT ![opened + 1] = "shell"]
  /\ phase' = "tab"
  /\ UNCHANGED <<up, crashes, kept, mark, heard, world>>

TellPane ==
  /\ up /\ phase = "tab"
  /\ mark' = IF TellsPane THEN Began(opened) ELSE mark
  /\ record' = IF TellsPane THEN opened ELSE record
  /\ phase' = "told"
  /\ UNCHANGED <<up, crashes, kept, pane, opened, heard, rival, moved, herdr>>

SendStart ==
  /\ up /\ phase = "told" /\ pane[opened] = "shell"
  /\ pane' = [pane EXCEPT ![opened] = "starting"]
  /\ phase' = "sent"
  /\ UNCHANGED <<up, crashes, kept, mark, opened, heard, world>>

\* The harness reports its session to herdr, whether or not a daemon runs.
ShowSession ==
  /\ \E p \in Panes : pane[p] = "starting" /\ pane' = [pane EXCEPT ![p] = "session"]
  /\ UNCHANGED <<up, crashes, phase, kept, mark, opened, heard, world>>

Finish ==
  /\ up /\ phase = "sent" /\ pane[opened] = "session"
  /\ Settle("resumed")
  /\ UNCHANGED <<up, crashes, kept, pane, opened, heard, world>>

\* The pane went while the resume worked in it.
Fail ==
  /\ up /\ phase \in {"tab", "told", "sent"} /\ pane[opened] = "gone"
  /\ Settle("refused")
  /\ UNCHANGED <<up, crashes, kept, pane, opened, heard, world>>

\* The plugin hears the outcome its key holds, and drops the request it kept.
Hear ==
  /\ up /\ phase = "idle" /\ mark.state \in Final /\ heard = "nothing"
  /\ heard' = mark.state
  /\ kept' = FALSE
  /\ UNCHANGED <<up, crashes, phase, mark, pane, opened, world>>

\* A person closes a pane, or its harness and shell end.
ClosePane ==
  /\ \E p \in Panes : pane[p] \in {"shell", "starting", "session"} /\ pane' = [pane EXCEPT ![p] = "gone"]
  /\ UNCHANGED <<up, crashes, phase, kept, mark, opened, heard, world>>

\* A crash, or a hand-over whose grace ran out: the line and the resume under way end.
Stop ==
  /\ up /\ crashes < MaxCrash
  /\ up' = FALSE
  /\ crashes' = crashes + 1
  /\ phase' = "lost"
  /\ UNCHANGED <<kept, mark, pane, opened, heard, world>>

\* The next daemon starts the plugin, which asks again for the request it kept.
Start ==
  /\ ~up
  /\ up' = TRUE
  /\ phase' = IF kept /\ PluginKeeps THEN (IF mark.state \in Final THEN "idle" ELSE "line") ELSE "lost"
  /\ UNCHANGED <<crashes, kept, mark, pane, opened, heard, world>>

\* The rival: a child's parent resumes it, or the next key in line asks for the same root.
\* The first rival of a root that finds a mark is refused, as the marked key is.
Rival ==
  /\ up /\ rival = 0 /\ ~Busy /\ opened < MaxPane
  /\ IF Shown \/ HeldByRecord \/ (~TellsPane /\ RivalLooks /\ mark.state \in {"began", "refused"})
       THEN rival' = -1 /\ UNCHANGED <<opened, pane, record>>
       ELSE /\ opened' = opened + 1
            /\ rival' = opened + 1
            /\ pane' = [pane EXCEPT ![opened + 1] = "starting"]
            /\ record' = IF TellsPane THEN opened + 1 ELSE record
  /\ UNCHANGED <<up, crashes, phase, kept, mark, heard, moved, herdr>>

Move ==
  /\ moved = {}
  /\ \E p \in Panes : pane[p] \in {"shell", "starting"} /\ moved' = {p}
  /\ UNCHANGED <<up, crashes, phase, kept, mark, pane, opened, heard, record, rival, herdr>>

\* herdr restarts while no daemon runs. Its panes stay in `pane`, because a harness may outlive them.
HerdrRestarts ==
  /\ ~up /\ herdr
  /\ herdr' = FALSE
  /\ UNCHANGED <<up, crashes, phase, kept, mark, pane, opened, heard, record, rival, moved>>

Next ==
  \/ Begin \/ OpenTab \/ TellPane \/ SendStart \/ ShowSession \/ Finish \/ Fail \/ Hear
  \/ ClosePane \/ Stop \/ Start \/ Rival \/ Move \/ HerdrRestarts

Spec == Init /\ [][Next]_vars
FairSpec == Spec /\ WF_vars(Begin) /\ WF_vars(OpenTab) /\ WF_vars(TellPane) /\ WF_vars(SendStart)
  /\ WF_vars(ShowSession) /\ WF_vars(Finish) /\ WF_vars(Fail) /\ WF_vars(Hear) /\ WF_vars(Start)

\* A session never runs twice.
OneCopy == Copies <= 1
\* The person hears what became of the request, without asking again.
Settles == <>(heard # "nothing")
=============================================================================
