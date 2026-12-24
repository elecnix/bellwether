---- MODULE Ownership ----
\* Whose worktree a retirement removes (issues #341 and #328). Written with the change that
\* adds `ownsWorktree` to the child record and `owned` to a departure.
\*
\* A child starts in a directory that existed before it did: the spawn needs it as the place
\* to start. Somebody else made it, either for the child or for their own work. Only the
\* spawn's word, `owns_worktree`, says which, and the record keeps it as `ownsWorktree`. A
\* child may also make a worktree of its own while it runs, and name it to
\* `request_retirement` as `worktree`. A move takes the child to a directory its parent
\* prepared, and the departure keeps the word the record held when it left.
\*
\* The code before this change read the child's recorded cwd as its worktree, whoever made
\* it (`InferFromCwd`). That removed a worktree the parent was using (#341), and refused the
\* worktree a child spawned in a main worktree had made for itself (#341, second instance).
\*
\* A spawn that claims a main worktree is refused before the record lands (issue #902). The
\* reap's own condition reads the directory as it stands then, and a linked worktree that
\* only its default branch marks as main stops reading as main once the child switches it.
\* The spawn writes no field it did not write before, and it judges `spawn` before the first
\* write, so the refusal is a bound on `declared` in Init.
\*
\* A move may take the child into a main worktree too (issue #939). The destination's machine
\* judges it before the source changes, the record names the destination and drops the claim
\* in one write, and the crossing's mark keeps the word the record held for the place it left:
\* the commit writes it on the departure, and an undo writes it back on the record. The same
\* steps hold for a daemon that finishes or undoes the crossing of one that stopped, because
\* it reads the mark. A person can also reopen an exited session in another directory, and
\* the claim ends there (`Reopen`, backInPane).
EXTENDS Naturals

CONSTANTS InferFromCwd,      \* the code before this change: the intent is the recorded cwd, whatever the spawn said
          ParentMisdeclares, \* the spawn says owns_worktree for a directory the parent made for itself
          ChildNamesOther,   \* the child names, as its own, a worktree the parent made for itself
          SpawnClaimsMain,   \* the code before #902: the spawn takes owns_worktree on a main worktree as given
          MoveKeepsClaim,    \* the code before #939: a move keeps the claim on a destination nobody checked
          ReopenKeepsClaim,  \* the code before #939: a session reopened by hand keeps the claim wherever it runs
          StopJudgesCwdOnly, \* the code before #939: a stop that leaves the child's directory in place asks for nothing else
          FarNamesCwd,       \* the code before #939: a child on another machine may name the directory it stands in as its own
          DepartureReadsRecord, \* a fix that drops the claim and lets the departure read the record after it
          RefuseUndeclared   \* the code before this change: a request that names nothing is refused, and the record keeps no trace

\* The places in play. `spawn` is where the child starts; `far` is where a move takes it;
\* `own` is a worktree the child may make; `other` is another worktree of the parent's.
Dirs == {"spawn", "far", "own", "other"}
Places == {"spawn", "far"}
Other(d) == IF d = "spawn" THEN "far" ELSE "spawn"

VARIABLES
  forChild,  \* the parent made `spawn` and `far` for the child, rather than for its own work
  declared,  \* the spawn said owns_worktree
  main,      \* the places that are their repository's main worktree, the shared reference checkout
  byBranch,  \* the ones that only the default branch checked out there marks as main
  switched,  \* the ones where the child checked out a branch of its own
  answers,   \* the machine that holds `far` can say whether it is a main worktree
  made,      \* the child made `own`
  at,        \* the directory the record names
  claimed,   \* the record's ownsWorktree, for the directory it names
  crossing,  \* a move named its destination on the record and has neither committed nor been undone
  mark,      \* what the crossing's mark keeps: whether the record claimed the place the child leaves
  leftOwned, \* the departures that keep owned = TRUE
  leftOther, \* the departures that do not
  reopened,  \* ghost: a person reopened the session somewhere else
  intent,    \* the set of places the retirement intent names
  stage,     \* "running", "requested", "stopped", "reaped"
  removed,   \* the places retirement removed
  namedOwn,  \* ghost: the child named `own` in its request
  asked,     \* ghost: the child asked to be retired, whatever the record kept
  owed,      \* ghost: the places the departures owned when the retirement was asked for
  kept       \* the request keeps the place it names: a main worktree, or one no spawn declared

fixed == <<forChild, declared, main, byBranch, answers>>
place == <<at, claimed, crossing, mark, leftOwned, leftOther, reopened>>
ask == <<intent, stage, removed, namedOwn, asked, owed, kept>>
vars == <<fixed, switched, made, place, ask>>

Init ==
  /\ forChild \in BOOLEAN
  /\ main \in SUBSET Places
  \* A main worktree is the shared reference checkout: nobody makes it for one child.
  /\ "spawn" \in main => ~forChild
  /\ byBranch \in SUBSET main /\ switched = {}
  /\ answers \in BOOLEAN
  /\ declared \in (IF ParentMisdeclares THEN BOOLEAN ELSE {forChild})
  \* The spawn refuses the claim on a main worktree (#902), so no record carries it.
  /\ ~SpawnClaimsMain => ~(declared /\ "spawn" \in main)
  /\ at = "spawn" /\ claimed = declared /\ crossing = FALSE /\ mark = FALSE
  /\ leftOwned = {} /\ leftOther = {} /\ reopened = FALSE
  /\ made = FALSE
  /\ intent = {} /\ stage = "running" /\ removed = {} /\ namedOwn = FALSE
  /\ asked = FALSE /\ owed = {} /\ kept = FALSE

\* What git shows of a place now, which is all the spawn, the move, the request and the reap can read.
ReadsMain(d) == d \in main /\ ~(d \in byBranch /\ d \in switched)

\* The places the record lets a retirement take without a name from the child: its place
\* when the record claims it, and each place it left when the departure says so.
\* Before the change, the recorded cwd and every departure counted.
Given == IF InferFromCwd
         THEN {at} \cup leftOwned \cup leftOther
         ELSE (IF claimed THEN {at} ELSE {}) \cup leftOwned

\* The child makes a worktree of its own (git worktree add).
Make == stage = "running" /\ ~made /\ made' = TRUE
        /\ UNCHANGED <<fixed, switched, place, ask>>

\* The child checks out a branch of its own in the directory it runs in (git switch -c). It
\* waits for the crossing to end: a crossing that fails started no child there to switch it.
Switch == stage = "running" /\ ~crossing /\ at \in byBranch /\ at \notin switched
          /\ switched' = switched \cup {at}
          /\ UNCHANGED <<fixed, made, place, ask>>

\* Whether the destination's machine lets the claim cross (crossingClaim): the child carries
\* one, or comes back to a place it left as its own. A place it left as not its own never
\* takes one, whatever git shows there now.
Crosses(d) == /\ claimed \/ d \in leftOwned
              /\ d \notin leftOther
              /\ d = "far" => answers
              /\ ~ReadsMain(d)

\* agent_move or agent_teleport: one write names the destination and says whether the record
\* claims it. The child can run there, and ask to be retired, before the commit.
Cross == /\ stage = "running" /\ ~crossing
         /\ at' = Other(at) /\ crossing' = TRUE /\ mark' = claimed
         /\ claimed' = (IF MoveKeepsClaim THEN claimed ELSE Crosses(Other(at)))
         /\ UNCHANGED <<fixed, switched, made, leftOwned, leftOther, reopened, ask>>

\* The crossing ends, or the next daemon finds the session at the destination and finishes it:
\* the departure keeps the word the record held for the place the child left (recordDeparture).
Commit == /\ crossing /\ crossing' = FALSE
          /\ LET owned == IF DepartureReadsRecord THEN claimed ELSE mark
                 from == Other(at)
             IN /\ leftOwned' = IF owned THEN {from} ELSE {}
                /\ leftOther' = IF owned THEN {} ELSE {from}
          /\ UNCHANGED <<fixed, switched, made, at, claimed, mark, reopened, ask>>

\* The start failed, or the next daemon finds no session at the destination: the record names
\* the source again, with the claim it had.
Undo == /\ crossing /\ stage = "running" /\ crossing' = FALSE
        /\ at' = Other(at) /\ claimed' = mark
        /\ UNCHANGED <<fixed, switched, made, mark, leftOwned, leftOther, reopened, ask>>

\* A person reopens the exited session in the other place, and this parent holds it again
\* (backInPane). Nobody made that place for the child, so the claim ends. No departure is
\* written. Under the adoption retirement takes nothing, and a later resume makes the child
\* one Bellwether started again, which is the state the steps after this one speak for.
Reopen == /\ stage = "running" /\ ~crossing
          /\ at' = Other(at) /\ reopened' = TRUE
          /\ claimed' = (IF ReopenKeepsClaim THEN claimed ELSE FALSE)
          /\ UNCHANGED <<fixed, switched, made, crossing, mark, leftOwned, leftOther, ask>>

\* request_retirement with no worktree: the places the record gives, or a refusal that
\* writes nothing when it gives none.
RequestGiven == stage = "running" /\ Given /= {}
                /\ intent' = Given /\ stage' = "requested" /\ asked' = TRUE /\ owed' = leftOwned
                /\ UNCHANGED <<fixed, switched, made, place, removed, namedOwn, kept>>

\* The code before this change: a request that names no place is refused, and
\* the child's ask leaves no trace on the record.
RequestRefused == RefuseUndeclared /\ stage = "running" /\ Given = {}
                 /\ asked' = TRUE
                 /\ UNCHANGED <<fixed, switched, made, place, intent, stage, removed, namedOwn, owed, kept>>

\* A request that names no place, or one retirement never removes, is recorded
\* with `kept`: the parent reads that the child is done, and why the place stays. The places
\* the child left as its own are retired all the same.
RequestKept == stage = "running" /\ (Given = {} \/ ReadsMain(at))
               /\ intent' = Given \ {at}
               /\ kept' = TRUE
               /\ stage' = "requested"
               /\ asked' = TRUE /\ owed' = leftOwned
               /\ UNCHANGED <<fixed, switched, made, place, removed, namedOwn>>

\* request_retirement with worktree: a directory the child started in is refused unless the
\* record claims it, because it existed before the child did. Before the change, the name did
\* not exist and the request took the recorded cwd.
Named(d) == IF InferFromCwd THEN Given
            ELSE IF d \in Places /\ ~claimed /\ ~(FarNamesCwd /\ d = "far") THEN {} ELSE {d} \cup leftOwned
RequestNamed(d) ==
  /\ stage = "running"
  /\ d \in (IF made THEN {"own"} ELSE {}) \cup {at} \cup (IF ChildNamesOther THEN {"other"} ELSE {})
  /\ Named(d) /= {}
  /\ intent' = Named(d) /\ stage' = "requested"
  /\ namedOwn' = (d = "own") /\ asked' = TRUE /\ owed' = leftOwned
  /\ UNCHANGED <<fixed, switched, made, place, removed, kept>>

\* agent_stop: a child that asked keeps its own request; any other gets the places the
\* record gives, which may be none.
Stop == stage \in {"running", "requested"}
        /\ intent' = (IF stage = "requested" THEN intent
                      ELSE IF StopJudgesCwdOnly /\ (~claimed \/ ReadsMain(at)) THEN {}
                      ELSE Given)
        /\ owed' = (IF stage = "requested" THEN owed ELSE leftOwned)
        /\ stage' = "stopped"
        /\ asked' = TRUE
        /\ UNCHANGED <<fixed, switched, made, place, removed, namedOwn, kept>>

\* The child exits without a stop, after its request.
Exit == stage = "requested" /\ stage' = "stopped"
        /\ UNCHANGED <<fixed, switched, made, place, intent, removed, namedOwn, asked, owed, kept>>

\* The reap, with the work clean, pushed and nobody inside, which is how #341 lost its
\* directory. It never removes what reads as a main worktree then (condition 2), and it takes
\* the child's lock, which a crossing holds to its end.
Reap == stage = "stopped" /\ ~crossing
        /\ removed' = {d \in intent : ~ReadsMain(d)}
        /\ stage' = "reaped"
        /\ UNCHANGED <<fixed, switched, made, place, intent, namedOwn, asked, owed, kept>>

Next == Make \/ Switch \/ Cross \/ Commit \/ Undo \/ Reopen \/ RequestGiven \/ RequestRefused \/ RequestKept \/ Stop \/ Exit \/ Reap \/ \E d \in Dirs : RequestNamed(d)

Spec == Init /\ [][Next]_vars

\* The worktrees that are the child's to retire: the ones its parent made for it, and the one
\* it made itself. A shared checkout is nobody's.
Childs == (IF forChild THEN Places \ main ELSE {}) \cup (IF made THEN {"own"} ELSE {})

\* #341: a retirement removes only a worktree that is the child's.
ForeignWorktreeKept == removed \subseteq Childs

\* #341, second instance: a worktree the child made and named is removed with it.
OwnWorktreeRetired == (stage = "reaped" /\ namedOwn) => "own" \in removed

\* #328: the shared reference checkout is never removed.
MainKept == removed \cap main = {}

\* #902 and #939: no record claims a main worktree for its child, where the child runs, where
\* a crossing would put it back, or among the places it left.
MainNeverClaimed == /\ claimed => at \notin main
                    /\ (crossing /\ mark) => Other(at) \notin main
                    /\ leftOwned \cap main = {}

\* #939: a claim dropped at a destination stays on the worktree it was made for, so the
\* worktree the child left is still retired. A session a person reopened elsewhere is the
\* exception, and its claim ends.
SourceStaysClaimed == (declared /\ ~reopened) =>
                        \/ at = "spawn" /\ claimed
                        \/ "spawn" \in leftOwned
                        \/ crossing /\ at = "far" /\ mark

\* A child that asked to be retired has its ask on the record. Before the
\* change, a request that named no place left the record reading as a live
\* child that never asked, and the parent never learned the child was done.
RecordedAsk == asked => stage /= "running"

\* A request that keeps its place removes nothing there.
KeptRemovesNothing == kept => at \notin removed

\* #939: whichever way the retirement was asked for, it takes each worktree the child left as
\* its own, also when the directory it stands in stays.
LeftPlacesTaken == owed \subseteq intent

TypeOK == /\ intent \subseteq Dirs /\ removed \subseteq Dirs /\ at \in Places
          /\ stage \in {"running", "requested", "stopped", "reaped"}
====
