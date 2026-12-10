---- MODULE WorkflowDeparture ----
\* An owner's departure and a workflow that starts during it (docs/design/workflows.md,
\* "Changes to the owner", issue #717). A retirement or a stop of a session that
\* owns workflows lists them, stops each, and only then writes the retirement,
\* and the stop awaits each workflow's steps, so a call from the session can
\* reach workflow_start between the list and the write. Workflow.tla holds one
\* workflow that already runs; this spec holds the one that did not exist yet.
\*
\* The departure is three acts. Depart is the check that lists the owner's
\* running workflows: it takes the daemon's hold on the owner in the same step,
\* with nothing awaited between the two. Sweep stops every workflow the owner
\* has. Record writes the retirement and releases the hold, and Refuse ends a
\* departure whose other checks failed, which releases it too. A start for the
\* owner is refused while the hold stands, and once the retirement is written.
\*
\* NoHold takes no hold, so a start can land between Sweep and Record.
EXTENDS Naturals

CONSTANT NoHold, NoRelease, NoEnd, NoExpire, HoldBound

VARIABLES dep, held, late, ownerRetired, clock, heldTicks, parentGone
vars == <<dep, held, late, ownerRetired, clock, heldTicks>>

Init ==
  /\ dep = "idle"
  /\ held = FALSE
  /\ late = "idle"
  /\ ownerRetired = FALSE
  /\ clock = 0
  /\ heldTicks = 0
  /\ parentGone = FALSE

\* The check lists the owner's running workflows, and takes the hold at once.
Depart ==
  /\ dep = "idle"
  /\ ~ownerRetired
  /\ dep' = "listed"
  /\ held' = ~NoHold
  /\ heldTicks' = IF NoHold THEN heldTicks ELSE 0
  /\ UNCHANGED <<late, ownerRetired, clock, heldTicks, parentGone>>

\* Every workflow the owner has stops.
Sweep ==
  /\ dep = "listed"
  /\ dep' = "swept"
  /\ late' = IF late = "running" THEN "stopped" ELSE late
  /\ UNCHANGED <<held, ownerRetired, clock, heldTicks, parentGone>>

\* The retirement is written, which ends the hold.
Record ==
  /\ ~NoEnd
  /\ dep = "swept"
  /\ ~parentGone
  /\ dep' = "recorded"
  /\ ownerRetired' = TRUE
  /\ held' = FALSE
  /\ UNCHANGED <<late, clock, heldTicks, parentGone>>

\* A departure whose other checks refused it writes nothing and releases the hold.
Refuse ==
  /\ ~NoEnd
  /\ dep \in {"listed", "swept"}
  /\ dep' = "idle"
  /\ held' = FALSE
  /\ UNCHANGED <<late, ownerRetired, clock, heldTicks, parentGone>>

\* The clock moves, so a hold that no release ends runs out.
Tick ==
  /\ clock < HoldBound + 2
  /\ (NoExpire \/ ~held \/ heldTicks < HoldBound)
  /\ clock' = clock + 1
  /\ heldTicks' = IF held THEN heldTicks + 1 ELSE heldTicks
  /\ UNCHANGED <<dep, held, late, ownerRetired, parentGone>>

\* The hold lapses at the bound a far parent sends, as a parent that stopped leaves it.
Expire ==
  /\ ~NoExpire
  /\ held
  /\ heldTicks >= HoldBound
  /\ held' = FALSE
  /\ parentGone' = TRUE
  /\ UNCHANGED <<dep, late, ownerRetired, clock, heldTicks, parentGone>>

\* The parent's release, which runs in the same finally as its own mark when
\* the stop never reached its write. It ends the hold without recording a
\* retirement, so the owner may start a workflow again.
Release ==
  /\ ~NoRelease
  /\ held
  /\ dep \in {"listed", "swept"}
  /\ dep' = "idle"
  /\ held' = FALSE
  /\ UNCHANGED <<late, ownerRetired, clock, heldTicks, parentGone>>

\* The clock moves, so a hold a parent never released lapses. A written retirement refuses it, as the
\* engine's owner check does, and so does the hold.
StartLate ==
  /\ late = "idle"
  /\ ~ownerRetired
  /\ ~held
  /\ late' = "running"
  /\ UNCHANGED <<dep, held, ownerRetired, clock, heldTicks, parentGone>>

Next == Depart \/ Sweep \/ Record \/ Refuse \/ Release \/ Tick \/ Expire \/ StartLate

Spec == Init /\ [][Next]_vars

\* With weak fairness, a departure that starts ends: its write, its refusal or its
\* release runs. Without a release, a parent that stopped nothing leaves the
\* hold standing, and the owner can start nothing more.
FairSpec == Spec /\ WF_vars(Record \/ Refuse \/ Release \/ Expire)

TypeOK ==
  /\ dep \in {"idle", "listed", "swept", "recorded"}
  /\ held \in BOOLEAN
  /\ late \in {"idle", "running", "stopped"}
  /\ ownerRetired \in BOOLEAN

\* Once the owner's retirement is written, no workflow of it runs.
NoLateWorkflow == ownerRetired => late /= "running"

\* The hold stands from the check to the write, the refusal or the release, and at no other time.
HoldOnlyInDeparture == held => dep \in {"listed", "swept"}

\* Under weak fairness, every hold ends: a departure reaches its write, its refusal
\* or its release. Without one, the bound the parent sent ends it, so no state
\* holds an owner past that bound. A parent that stopped leaves only the bound.
HoldWithinBound == held => heldTicks <= HoldBound

====
