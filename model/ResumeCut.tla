------------------------------ MODULE ResumeCut ------------------------------
\* A plugin's resume request whose daemon ends before the request does (issue
\* #971): in line, or halfway through the start. Plugin.tla runs a resume in one
\* step, so it cannot show a resume cut between its mark, its tab, its start
\* command and the moment herdr names the session.
\*
\* One request, one key, one session. `phase` is the daemon's memory and ends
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
EXTENDS Integers, FiniteSets

CONSTANTS PluginKeeps, Look, TellsPane, BeganProves, TrustShell, MaxCrash, MaxPane

VARIABLES up, crashes, phase, kept, mark, pane, opened, heard

vars == <<up, crashes, phase, kept, mark, pane, opened, heard>>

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

Shown == \E p \in Panes : pane[p] = "session"
\* A harness that was told to start counts as a copy before herdr names its session.
Copies == Cardinality({p \in Panes : pane[p] \in {"starting", "session"}})

\* What a look at herdr's pane list answers for a marked key.
Verdict ==
  IF Shown THEN "runs"
  ELSE IF mark.pane = 0 THEN (IF BeganProves THEN "nothing-started" ELSE "unsure")
  ELSE IF pane[mark.pane] = "gone" \/ TrustShell THEN "nothing-started"
  ELSE "unsure"

Settle(o) ==
  /\ mark' = Outcome(o)
  /\ phase' = "idle"

\* The request leaves the line: a key with no mark starts, and a marked one is looked at first.
Begin ==
  /\ up /\ phase = "line" /\ mark.state \in {"none", "began"}
  /\ IF mark.state = "began" /\ Look /\ Verdict # "nothing-started"
       THEN Settle(IF Verdict = "runs" THEN "resumed" ELSE "refused")
       ELSE mark' = Began(0) /\ phase' = "began"
  /\ UNCHANGED <<up, crashes, kept, pane, opened, heard>>

OpenTab ==
  /\ up /\ phase = "began" /\ opened < MaxPane
  /\ opened' = opened + 1
  /\ pane' = [pane EXCEPT ![opened + 1] = "shell"]
  /\ phase' = "tab"
  /\ UNCHANGED <<up, crashes, kept, mark, heard>>

TellPane ==
  /\ up /\ phase = "tab"
  /\ mark' = IF TellsPane THEN Began(opened) ELSE mark
  /\ phase' = "told"
  /\ UNCHANGED <<up, crashes, kept, pane, opened, heard>>

SendStart ==
  /\ up /\ phase = "told" /\ pane[opened] = "shell"
  /\ pane' = [pane EXCEPT ![opened] = "starting"]
  /\ phase' = "sent"
  /\ UNCHANGED <<up, crashes, kept, mark, opened, heard>>

\* The harness reports its session to herdr, whether or not a daemon runs.
ShowSession ==
  /\ \E p \in Panes : pane[p] = "starting" /\ pane' = [pane EXCEPT ![p] = "session"]
  /\ UNCHANGED <<up, crashes, phase, kept, mark, opened, heard>>

Finish ==
  /\ up /\ phase = "sent" /\ pane[opened] = "session"
  /\ Settle("resumed")
  /\ UNCHANGED <<up, crashes, kept, pane, opened, heard>>

\* The pane went while the resume worked in it.
Fail ==
  /\ up /\ phase \in {"tab", "told", "sent"} /\ pane[opened] = "gone"
  /\ Settle("refused")
  /\ UNCHANGED <<up, crashes, kept, pane, opened, heard>>

\* The plugin hears the outcome its key holds, and drops the request it kept.
Hear ==
  /\ up /\ phase = "idle" /\ mark.state \in Final /\ heard = "nothing"
  /\ heard' = mark.state
  /\ kept' = FALSE
  /\ UNCHANGED <<up, crashes, phase, mark, pane, opened>>

\* A person closes a pane, or its harness and shell end.
ClosePane ==
  /\ \E p \in Panes : pane[p] \in {"shell", "starting", "session"} /\ pane' = [pane EXCEPT ![p] = "gone"]
  /\ UNCHANGED <<up, crashes, phase, kept, mark, opened, heard>>

\* A crash, or a hand-over whose grace ran out: the line and the resume under way end.
Stop ==
  /\ up /\ crashes < MaxCrash
  /\ up' = FALSE
  /\ crashes' = crashes + 1
  /\ phase' = "lost"
  /\ UNCHANGED <<kept, mark, pane, opened, heard>>

\* The next daemon starts the plugin, which asks again for the request it kept.
Start ==
  /\ ~up
  /\ up' = TRUE
  /\ phase' = IF kept /\ PluginKeeps THEN (IF mark.state \in Final THEN "idle" ELSE "line") ELSE "lost"
  /\ UNCHANGED <<crashes, kept, mark, pane, opened, heard>>

Next ==
  \/ Begin \/ OpenTab \/ TellPane \/ SendStart \/ ShowSession \/ Finish \/ Fail \/ Hear
  \/ ClosePane \/ Stop \/ Start

Spec == Init /\ [][Next]_vars
FairSpec == Spec /\ WF_vars(Begin) /\ WF_vars(OpenTab) /\ WF_vars(TellPane) /\ WF_vars(SendStart)
  /\ WF_vars(ShowSession) /\ WF_vars(Finish) /\ WF_vars(Fail) /\ WF_vars(Hear) /\ WF_vars(Start)

\* A session never runs twice.
OneCopy == Copies <= 1
\* The person hears what became of the request, without asking again.
Settles == <>(heard # "nothing")
=============================================================================
