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
CONSTANT NoHold

VARIABLES dep, held, late, ownerRetired
vars == <<dep, held, late, ownerRetired>>

Init ==
  /\ dep = "idle"
  /\ held = FALSE
  /\ late = "idle"
  /\ ownerRetired = FALSE

\* The check lists the owner's running workflows, and takes the hold at once.
Depart ==
  /\ dep = "idle"
  /\ ~ownerRetired
  /\ dep' = "listed"
  /\ held' = ~NoHold
  /\ UNCHANGED <<late, ownerRetired>>

\* Every workflow the owner has stops.
Sweep ==
  /\ dep = "listed"
  /\ dep' = "swept"
  /\ late' = IF late = "running" THEN "stopped" ELSE late
  /\ UNCHANGED <<held, ownerRetired>>

\* The retirement is written, which ends the hold.
Record ==
  /\ dep = "swept"
  /\ dep' = "recorded"
  /\ ownerRetired' = TRUE
  /\ held' = FALSE
  /\ UNCHANGED late

\* A departure whose other checks refused it writes nothing and releases the hold.
Refuse ==
  /\ dep \in {"listed", "swept"}
  /\ dep' = "idle"
  /\ held' = FALSE
  /\ UNCHANGED <<late, ownerRetired>>

\* The session calls workflow_start. A written retirement refuses it, as the
\* engine's owner check does, and so does the hold.
StartLate ==
  /\ late = "idle"
  /\ ~ownerRetired
  /\ ~held
  /\ late' = "running"
  /\ UNCHANGED <<dep, held, ownerRetired>>

Next == Depart \/ Sweep \/ Record \/ Refuse \/ StartLate

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ dep \in {"idle", "listed", "swept", "recorded"}
  /\ held \in BOOLEAN
  /\ late \in {"idle", "running", "stopped"}
  /\ ownerRetired \in BOOLEAN

\* Once the owner's retirement is written, no workflow of it runs.
NoLateWorkflow == ownerRetired => late /= "running"

\* The hold stands from the check to the write or the refusal, and at no other time.
HoldOnlyInDeparture == held => dep \in {"listed", "swept"}

====
