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
EXTENDS Naturals

CONSTANTS InferFromCwd,      \* the code before this change: the intent is the recorded cwd, whatever the spawn said
          ParentMisdeclares, \* the spawn says owns_worktree for a directory the parent made for itself
          ChildNamesOther,   \* the child names, as its own, a worktree the parent made for itself
          SpawnClaimsMain,   \* the code before #902: the spawn takes owns_worktree on a main worktree as given
          RefuseUndeclared   \* the code before this change: a request that names nothing is refused, and the record keeps no trace

\* The places in play. `spawn` is where the child starts; `far` is where a move takes it;
\* `own` is a worktree the child may make; `other` is another worktree of the parent's.
Dirs == {"spawn", "far", "own", "other"}

VARIABLES
  forChild,  \* the parent made `spawn` and `far` for the child, rather than for its own work
  declared,  \* the spawn said owns_worktree; the record keeps it as ownsWorktree
  isMain,    \* `spawn` is the repository's main worktree, the shared reference checkout
  byBranch,  \* only the default branch checked out in `spawn` marks it as main
  switched,  \* the child checked out a branch of its own in `spawn`
  made,      \* the child made `own`
  moved,     \* the child moved from `spawn` to `far`
  departedOwned, \* the departure from `spawn` keeps owned = TRUE
  intent,    \* the set of places the retirement intent names
  stage,     \* "running", "requested", "stopped", "reaped"
  removed,   \* the places retirement removed
  namedOwn,  \* ghost: the child named `own` in its request
  asked,     \* ghost: the child asked to be retired, whatever the record kept
  kept       \* the request keeps the place it names: a main worktree, or one no spawn declared

vars == <<forChild, declared, isMain, byBranch, switched, made, moved, departedOwned, intent, stage, removed, namedOwn, asked, kept>>

Init ==
  /\ forChild \in BOOLEAN
  /\ isMain \in BOOLEAN
  \* A main worktree is the shared reference checkout: nobody makes it for one child.
  /\ isMain => ~forChild
  /\ byBranch \in BOOLEAN /\ (byBranch => isMain) /\ switched = FALSE
  /\ declared \in (IF ParentMisdeclares THEN BOOLEAN ELSE {forChild})
  \* The spawn refuses the claim on a main worktree (#902), so no record carries it.
  /\ ~SpawnClaimsMain => ~(declared /\ isMain)
  /\ made = FALSE /\ moved = FALSE /\ departedOwned = FALSE
  /\ intent = {} /\ stage = "running" /\ removed = {} /\ namedOwn = FALSE
  /\ asked = FALSE /\ kept = FALSE

\* What git shows of `spawn` now, which is all the request and the reap can read.
ReadsMain == isMain /\ ~(byBranch /\ switched)

\* The child's own place now: `far` after a move, `spawn` before it.
Here == IF moved THEN "far" ELSE "spawn"

\* The places the record lets a retirement take without a name from the child: its place
\* when the spawn said it was the child's, and the place it left when the departure says so.
\* Before the change, the recorded cwd and every departure counted.
Given == IF InferFromCwd
         THEN {Here} \cup (IF moved THEN {"spawn"} ELSE {})
         ELSE (IF declared THEN {Here} ELSE {}) \cup (IF moved /\ departedOwned THEN {"spawn"} ELSE {})

\* The child makes a worktree of its own (git worktree add).
Make == stage = "running" /\ ~made /\ made' = TRUE
        /\ UNCHANGED <<forChild, declared, isMain, byBranch, switched, moved, departedOwned, intent, stage, removed, namedOwn, asked, kept>>

\* The child checks out a branch of its own in the directory it started in (git switch -c).
Switch == stage = "running" /\ ~moved /\ byBranch /\ ~switched /\ switched' = TRUE
          /\ UNCHANGED <<forChild, declared, isMain, byBranch, made, moved, departedOwned, intent, stage, removed, namedOwn, asked, kept>>

\* agent_move or agent_teleport: the record names `far`, keeps ownsWorktree, and the
\* departure keeps the word it held (recordDeparture).
Move == stage = "running" /\ ~moved /\ moved' = TRUE /\ departedOwned' = declared
        /\ UNCHANGED <<forChild, declared, isMain, byBranch, switched, made, intent, stage, removed, namedOwn, asked, kept>>

\* request_retirement with no worktree: the places the record gives, or a refusal that
\* writes nothing when it gives none.
RequestGiven == stage = "running" /\ Given /= {}
                /\ intent' = Given /\ stage' = "requested" /\ asked' = TRUE
                /\ UNCHANGED <<forChild, declared, isMain, byBranch, switched, made, moved, departedOwned, removed, namedOwn, kept>>

\* The code before this change: a request that names no place is refused, and
\* the child's ask leaves no trace on the record.
RequestRefused == RefuseUndeclared /\ stage = "running" /\ Given = {}
                 /\ asked' = TRUE
                 /\ UNCHANGED <<forChild, declared, isMain, byBranch, switched, made, moved, departedOwned, intent, stage, removed, namedOwn, kept>>

\* A request that names no place, or one retirement never removes, is recorded
\* with `kept`: the parent reads that the child is done, and why the place stays.
RequestKept == stage = "running" /\ (Given = {} \/ (Here \in {"spawn"} /\ ReadsMain))
               /\ intent' = {}
               /\ kept' = TRUE
               /\ stage' = "requested"
               /\ asked' = TRUE
               /\ UNCHANGED <<forChild, declared, isMain, byBranch, switched, made, moved, departedOwned, removed, namedOwn>>

\* request_retirement with worktree: a directory the child started in is refused unless the
\* spawn gave it, because it existed before the child did. Before the change, the name did
\* not exist and the request took the recorded cwd.
Named(d) == IF InferFromCwd THEN Given
            ELSE IF d \in {"spawn", "far"} /\ ~declared THEN {} ELSE {d}
RequestNamed(d) ==
  /\ stage = "running"
  /\ d \in (IF made THEN {"own"} ELSE {}) \cup {"spawn", "far"} \cup (IF ChildNamesOther THEN {"other"} ELSE {})
  /\ d = "far" => moved
  /\ d = "spawn" => ~moved
  /\ Named(d) /= {}
  /\ intent' = Named(d) /\ stage' = "requested"
  /\ namedOwn' = (d = "own") /\ asked' = TRUE
  /\ UNCHANGED <<forChild, declared, isMain, byBranch, switched, made, moved, departedOwned, removed, kept>>

\* agent_stop: a child that asked keeps its own request; any other gets the places the
\* record gives, which may be none.
Stop == stage \in {"running", "requested"}
        /\ intent' = (IF stage = "requested" THEN intent ELSE Given)
        /\ stage' = "stopped"
        /\ asked' = TRUE
        /\ UNCHANGED <<forChild, declared, isMain, byBranch, switched, made, moved, departedOwned, removed, namedOwn, kept>>

\* The child exits without a stop, after its request.
Exit == stage = "requested" /\ stage' = "stopped"
        /\ UNCHANGED <<forChild, declared, isMain, byBranch, switched, made, moved, departedOwned, intent, removed, namedOwn, asked, kept>>

\* The reap, with the work clean, pushed and nobody inside, which is how #341 lost its
\* directory. It never removes what reads as a main worktree then (condition 2).
Reap == stage = "stopped"
        /\ removed' = {d \in intent : ~(d = "spawn" /\ ReadsMain)}
        /\ stage' = "reaped"
        /\ UNCHANGED <<forChild, declared, isMain, byBranch, switched, made, moved, departedOwned, intent, namedOwn, asked, kept>>

Next == Make \/ Switch \/ Move \/ RequestGiven \/ RequestRefused \/ RequestKept \/ Stop \/ Exit \/ Reap \/ \E d \in Dirs : RequestNamed(d)

Spec == Init /\ [][Next]_vars

\* The worktrees that are the child's to retire: the ones its parent made for it, and the one
\* it made itself.
Childs == (IF forChild THEN {"spawn", "far"} ELSE {}) \cup (IF made THEN {"own"} ELSE {})

\* #341: a retirement removes only a worktree that is the child's.
ForeignWorktreeKept == removed \subseteq Childs

\* #341, second instance: a worktree the child made and named is removed with it.
OwnWorktreeRetired == (stage = "reaped" /\ namedOwn) => "own" \in removed

\* #328: the shared reference checkout is never removed.
MainKept == isMain => "spawn" \notin removed

\* #902: no spawn claims a main worktree for its child. A move carries the claim to `far`,
\* which this spec takes as a worktree the parent made; the code does not check it.
MainNeverClaimed == isMain => ~declared

\* A child that asked to be retired has its ask on the record. Before the
\* change, a request that named no place left the record reading as a live
\* child that never asked, and the parent never learned the child was done.
RecordedAsk == asked => stage /= "running"

\* A request that keeps its place removes nothing there.
KeptRemovesNothing == kept => removed = {}

TypeOK == /\ intent \subseteq Dirs /\ removed \subseteq Dirs
          /\ stage \in {"running", "requested", "stopped", "reaped"}
====
