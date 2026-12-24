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
\* A cut start never starts again by itself. The look answers that the session
\* runs, or that it may have been cut off, and says where to look.
\*
\* Constants, and what each one off (or on) shows:
\*   PluginKeeps   the plugin keeps the request and asks the next daemon   Settles
\*   Look          a repeat of a marked key looks and never starts         OneCopy
\*   TellsPane     the record names the pane before the start command: a
\*                 child's resume does this, a root session's does not.
\*                 On, a new request is refused over a stale record        AskAgain
\*   RivalLooks    a rival for a root reads the marks of other keys        OneCopy
\*   PersonsTime   a request counts from when the person made it, so a
\*                 rival that waited elsewhere is older than a `cut off`
\*                 answer; off, it counts from its arrival                 OneCopy
\*   KeepsMark     a refusal given before the look leaves the mark; off,
\*                 the refusal replaces it, and no rival sees the start   OneCopy
\*   LooksAtPane   a root's start asks herdr about the pane on its record,
\*                 and refuses while an unnamed program runs in it        OneCopy
\*   NamesLeft     a root's failed start names the pane where its harness
\*                 may still run, for the next start to look at          OneCopy
EXTENDS Integers, FiniteSets

CONSTANTS PluginKeeps, Look, TellsPane, RivalLooks, PersonsTime, KeepsMark, LooksAtPane, NamesLeft, MaxCrash, MaxPane

VARIABLES up, crashes, phase, kept, mark, pane, opened, heard,
  record,  \* The pane a child's record names as live, 0 for none, stale until a daemon notes the end. A root's record gets it once its start is over, and keeps it. A root's failed start leaves the pane its harness may still run in.
  rival,   \* 0 until the rival asks, then the pane it opened, or -1 when it was refused.
  again    \* The new request a person makes once the card said `cut off`: 0, its pane, or -1 refused with nothing running.

world == <<record, rival, again>>
vars == <<up, crashes, phase, kept, mark, pane, opened, heard, world>>

Panes == 1..MaxPane
\* A key's mark: nothing, a resume under way, or its outcome.
\* A `cut` outcome is the refusal that tells the person where to look.
Final == {"resumed", "refused", "cut"}

Init ==
  /\ up = TRUE
  /\ crashes = 0
  /\ phase = "line"
  /\ kept = TRUE
  /\ mark = "none"
  /\ pane = [p \in Panes |-> "unopened"]
  /\ opened = 0
  /\ heard = "nothing"
  /\ record = 0
  /\ rival = 0
  /\ again = 0

Shown == \E p \in Panes : pane[p] = "session"
\* A harness that was told to start counts as a copy before herdr names its session.
Copies == Cardinality({p \in Panes : pane[p] \in {"starting", "session"}})

\* A start holds the lock, so a rival waits for it, and the look too.
Busy == phase \in {"began", "tab", "told", "sent"}

\* Any start of a child refuses while its record names a pane.
HeldByRecord == TellsPane /\ record # 0

\* herdr has named no session in the pane a root's record names (issue #1024), so its start may still be under way.
Unnamed == ~TellsPane /\ LooksAtPane /\ record # 0 /\ pane[record] = "starting"

Settle(o) ==
  /\ mark' = o
  /\ phase' = "idle"

\* The request leaves the line: a key with no mark starts, and a marked one is looked at first.
Begin ==
  /\ up /\ phase = "line" /\ mark \in {"none", "began"}
  /\ IF mark = "none" /\ (Shown \/ HeldByRecord \/ Unnamed)
       THEN Settle("refused")
     ELSE IF mark = "began" /\ Look
       THEN Settle(IF Shown THEN "resumed" ELSE "cut")
       ELSE mark' = "began" /\ phase' = "began"
  \* A child's record shows the run before as ended until the new one tells its pane.
  /\ record' = IF TellsPane /\ phase' = "began" THEN 0 ELSE record
  /\ UNCHANGED <<up, crashes, kept, pane, opened, heard, rival, again>>

\* The daemon refuses the request before it looks: it waited too long in line, its plugin may not ask
\* any more, or nothing answers to its target. The plugin hears that and drops the request.
RefuseEarly ==
  /\ up /\ phase = "line" /\ mark \in {"none", "began"}
  /\ mark' = IF mark = "began" /\ KeepsMark THEN "began" ELSE "refused"
  /\ phase' = "idle"
  /\ heard' = "refused"
  /\ kept' = FALSE
  /\ UNCHANGED <<up, crashes, pane, opened, world>>

OpenTab ==
  /\ up /\ phase = "began" /\ opened < MaxPane
  /\ opened' = opened + 1
  /\ pane' = [pane EXCEPT ![opened + 1] = "shell"]
  /\ phase' = "tab"
  /\ UNCHANGED <<up, crashes, kept, mark, heard, world>>

TellPane ==
  /\ up /\ phase = "tab"
  /\ record' = IF TellsPane THEN opened ELSE record
  /\ phase' = "told"
  /\ UNCHANGED <<up, crashes, kept, mark, pane, opened, heard, rival, again>>

SendStart ==
  /\ up /\ phase = "told" /\ pane[opened] = "shell"
  /\ pane' = [pane EXCEPT ![opened] = "starting"]
  /\ phase' = "sent"
  /\ UNCHANGED <<up, crashes, kept, mark, opened, heard, world>>

\* The harness reports its session to herdr, whether or not a daemon runs.
ShowSession ==
  /\ \E p \in Panes : pane[p] = "starting" /\ pane' = [pane EXCEPT ![p] = "session"]
  /\ UNCHANGED <<up, crashes, phase, kept, mark, opened, heard, world>>

\* A root's start is over a few seconds after its harness began, whether or not herdr shows the session by then.
Finish ==
  /\ up /\ phase = "sent" /\ pane[opened] \in (IF TellsPane THEN {"session"} ELSE {"starting", "session"})
  /\ Settle("resumed")
  /\ record' = opened
  /\ UNCHANGED <<up, crashes, kept, pane, opened, heard, rival, again>>

\* The pane went while the resume worked in it.
Fail ==
  /\ up /\ phase \in {"tab", "told", "sent"} /\ pane[opened] = "gone"
  /\ Settle("refused")
  /\ UNCHANGED <<up, crashes, kept, pane, opened, heard, world>>

\* A root's harness stops on a question, so its start fails. The undo closes the pane, or leaves it open when
\* somebody moved it, herdr did not say where it is, or the close failed. A kept pane stays open too.
FailAsking ==
  /\ ~TellsPane /\ up /\ phase = "sent" /\ pane[opened] = "starting"
  /\ Settle("refused")
  /\ \/ pane' = [pane EXCEPT ![opened] = "gone"] /\ record' = 0
     \/ pane' = pane /\ record' = IF NamesLeft THEN opened ELSE 0
  /\ UNCHANGED <<up, crashes, kept, opened, heard, rival, again>>

\* The plugin hears the outcome its key holds, and drops the request it kept.
Hear ==
  /\ up /\ phase = "idle" /\ mark \in Final /\ heard = "nothing"
  /\ heard' = mark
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
  /\ phase' = IF kept /\ PluginKeeps THEN (IF mark \in Final THEN "idle" ELSE "line") ELSE "lost"
  /\ UNCHANGED <<crashes, kept, mark, pane, opened, heard, world>>

\* The rival: a child's parent resumes it, or the next key in line asks for the same root.
\* Its person asked before the first card said `cut off`, whenever the request arrives.
Rival ==
  /\ up /\ rival = 0 /\ ~Busy /\ opened < MaxPane
  /\ IF Shown \/ HeldByRecord \/ Unnamed \/ (~TellsPane /\ RivalLooks /\ mark \in (IF PersonsTime THEN {"began", "cut"} ELSE {"began"}))
       THEN rival' = -1 /\ UNCHANGED <<opened, pane, record>>
       ELSE /\ opened' = opened + 1
            /\ rival' = opened + 1
            /\ pane' = [pane EXCEPT ![opened + 1] = "starting"]
            /\ record' = opened + 1
  /\ UNCHANGED <<up, crashes, phase, kept, mark, heard, again>>

\* The person looked, found no copy, and asks again under a new key.
Again ==
  /\ up /\ again = 0 /\ heard = "cut" /\ ~Busy /\ opened < MaxPane
  /\ Copies = 0
  /\ IF HeldByRecord \/ Unnamed
       THEN /\ again' = -1
            /\ UNCHANGED <<opened, pane, record>>
       ELSE /\ opened' = opened + 1
            /\ again' = opened + 1
            /\ pane' = [pane EXCEPT ![opened + 1] = "starting"]
            /\ record' = opened + 1
  /\ UNCHANGED <<up, crashes, phase, kept, mark, heard, rival>>

\* A watcher or a quiet pass writes the end of a closed pane. Nothing says when: a parent may not be connected.
\* The quiet pass in the code goes by herdr's pane list, so it also ends a pane that moved (issue #986), or one
\* of a herdr before a restart. This step ends only a pane that is really gone, so OneCopy says nothing of those two.
NoteExit ==
  /\ TellsPane /\ up /\ ~Busy /\ record # 0 /\ pane[record] = "gone"
  /\ record' = 0
  /\ UNCHANGED <<up, crashes, phase, kept, mark, pane, opened, heard, rival, again>>

Next ==
  \/ Begin \/ RefuseEarly \/ OpenTab \/ TellPane \/ SendStart \/ ShowSession \/ Finish \/ Fail \/ FailAsking \/ Hear
  \/ ClosePane \/ Stop \/ Start \/ Rival \/ Again \/ NoteExit

Spec == Init /\ [][Next]_vars
FairSpec == Spec /\ WF_vars(Begin) /\ WF_vars(OpenTab) /\ WF_vars(TellPane) /\ WF_vars(SendStart)
  /\ WF_vars(ShowSession) /\ WF_vars(Finish) /\ WF_vars(Fail) /\ WF_vars(Hear) /\ WF_vars(Start)

\* A session never runs twice.
OneCopy == Copies <= 1
\* A person who found no copy is not refused over one that no longer runs. A child's record can still refuse them.
AskAgain == again # -1
\* The person hears what became of the request, without asking again.
Settles == <>(heard # "nothing")
=============================================================================
