---- MODULE Burst ----
\* A burst node: a rented cloud machine a parent bursts children onto, and the
\* two reapers that are supposed to end its bill. Written with docs/burst.md at
\* eda2378, before any code that creates a server, because a server is a
\* mutation on a record and a charge on a card.
\*
\* Three actors hold different pieces of the truth, and the design turns on the
\* fact that no one of them holds all of it:
\*   PROVISIONER writes a creating row with a client token, then asks the
\*     provider for a machine whose labels arrive in the same request. It
\*     describes the machine afterwards and deletes it at once on a mismatch,
\*     and it lists the provider's servers for its token when a reply never
\*     arrives.
\*   DAEMON is Bellwether's daemon on the operator's machine. It holds the child
\*     records, so it is the only actor that knows what runs where. It writes
\*     burst-quiet-after from the last activity, holds burst-busy-until forward
\*     while a child is live, runs the retire proofs, writes burst-hold when
\*     they refuse, and tells the owner.
\*   ENFORCER is the cron job on the always-on control plane. Every
\*     ENFORCER_EVERY it lists the servers labelled burst=1 and destroys each
\*     one whose labels allow it. It reads the labels and nothing else.
\* The provider is the only actor that can stop the bill, so `destroying` is a
\* request the provider accepted and `absent` is the bill stopping.
\*
\* The delete rule is one expression over four labels, and both guards compute it:
\*   now >= min( max(burst-quiet-after, burst-busy-until, burst-hold),
\*               burst-created + HARD_CAP )
\* The three stay clocks are an AND, because a silent live child must outlast the
\* quiet clock, and their AND is a max. The cap sits outside as a bound on that
\* max, never as a fourth conjunct: a conjunct can only delay a delete, so
\* `now >= created + HARD_CAP` written beside the other three would delay every
\* delete until the cap. `burst-deadline` is gone. Whatever the two guards
\* disagree about, they disagree about the inputs of this expression and never
\* about the expression.
\*
\* The state is per node: what the provider bills for, when billing stopped, the
\* four label times, the record's own copy of the lease, whether the retire
\* proofs hold the node, whether the labels are the ones the enforcer matches,
\* the record's row, what the owner has been asked and told, and who asked the
\* provider to destroy it. Per child: which node it runs on. Per machine: the
\* daemon's liveness, the provider's reachability, and the last tick a child did
\* anything.
\*
\* One paragraph per constant turned into a bug. Each names the configuration
\* that exhibits it.
\*
\* CapIsConjunct. `now >= created + HARD_CAP` written as a fourth conjunct delays
\*   every delete until the cap, so every node lives eight hours and the fifteen
\*   minutes never happen. BurstCapAsConjunct-QuietReaped.cfg is that run, and it
\*   is the row that teaches why the cap sits outside.
\*
\* WithdrawsLease. The expression fires at the latest of its three stay clocks, so
\*   a node whose last child left at t waits for busy-until and stops at
\*   t + LEASE_BUDGET, not at t + QUIET_AFTER, unless the owner writes busy-until
\*   back to lastActivity + QUIET_AFTER once it holds no live child. Only the
\*   owner may do that, and never lower. BurstNoWithdraw-QuietReaped.cfg leaves
\*   the lease forward and breaks; Burst-QuietReaped.cfg is the same run with the
\*   withdrawal on, and holds.
\*
\* TwoPass. The enforcer destroys only a machine it judged deletable on its
\*   previous pass, which costs one tick and closes the last race against the
\*   daemon's hold write. BurstOnePass-OnePredicate.cfg drops the second pass and
\*   breaks; Burst-OnePredicate.cfg holds.
\*
\* HoldAtAsk = FALSE. The page runs the retire proofs at the reap. Written only
\*   then, burst-hold lands on the tick the lease conjunct passes, and the
\*   enforcer reads the labels before the hold reaches them.
\*   BurstHoldAtReap-OnePredicate.cfg shows it. Run the proofs when the daemon
\*   asks, at half of QUIET_AFTER, and the hold arrives with ticks to spare.
\*   A hold is also cleared in the tick its work is resolved: once nothing is left
\*   to rescue, a stale hold bars nothing, which is EffectiveHold.
\*
\* EnforcerListsByName = FALSE. The enforcer lists only the servers labelled
\*   burst=1, so a machine whose labels never matched has one handle left: the
\*   provisioner's own token listing, which needs the laptop awake.
\*   BurstLabelsWrong-OrphanFound.cfg is that hole, and
\*   BurstNamesBySlot-OrphanFound.cfg closes it with the name list.
\*
\* EnforcerChecksHold = FALSE. The enforcer drops the hold conjunct. That is the
\*   one way the two guards stop computing the same list.
\*   BurstIgnoreHold-OnePredicate.cfg.
\*
\* ClampsHold = FALSE. burst-hold is honoured past created + HARD_CAP, so a hold
\*   taken late in a node's life rebuilds the forgotten machine.
\*   BurstUnboundedHold-QuietReaped.cfg.
\*
\* EnforcerRuns = FALSE. The cron job is the only guard that survives the laptop.
\*   BurstBothDead-QuietReaped.cfg.
\*
\* EnforcerTestsLease = FALSE. The enforcer destroys without testing the labels.
\*   BurstNoLeaseTest-TwoGuards.cfg.
\*
\* OutageRenews = TRUE. A delete the provider never received is not evidence that
\*   the node is still in use, but code that reads "the call failed" as "still
\*   busy" holds busy-until forward, and each retry buys another LEASE_BUDGET.
\*   BurstOutageRenews-QuietReapedWithdrawn.cfg.
\*
\* KeepExtendsCap = TRUE. The owner's keep extends busy-until, which costs money
\*   and no work. A handler that moves created moves the cap with it.
\*   BurstKeepExtendsCap-NoExtendPastCap.cfg.
\*
\* RecordStale = TRUE. The record's own lease writes keep failing, so its copy
\*   falls behind the label. Nothing reads the record for a delete, so the stale
\*   copy is harmless, and BurstStaleRecord-LabelDecides.cfg holds. Handing that
\*   copy to the reconcile is the harm: RecordLowersLabel lets a stale record
\*   pull the label back while a child is live, and
\*   BurstStaleRecordLowers-LabelDecides.cfg deletes a node with a live child.
\*
\* ListsCloud = FALSE. Nothing reconciles the record against the provider, so a
\*   row that says live outlives its machine. BurstNoReconcile-LedgerAccurate.cfg.
\*
\* LaptopCanSleep enables DaemonDies. A laptop sleeps, and the second reaper
\*   exists for that. BurstQuietReapedAfterDaemonDies.cfg measures it.
\*
\* CloudFlaps enables CloudGoesDown and CloudComesUp. An outage delays a delete
\*   and never moves a label, apart from OutageRenews above.
EXTENDS Naturals

CONSTANTS Nodes,             \* the nodes the operator asks for, such as {n1, n2}
          Children,          \* the children a parent may put on one
          QUIET_AFTER,       \* 15 min: burst-quiet-after is this far past the last activity
          ASK_AFTER,         \* half of QUIET_AFTER: when the daemon puts its question
          RENEW_EVERY,       \* 60 s: how often the daemon holds busy-until forward
          LEASE_BUDGET,      \* 45 min: how far ahead a renewal sets busy-until
          HARD_CAP,          \* 8 h: the life of the node from creation
          HOLD_GRACE,        \* 2 h: the epoch a burst-hold buys, clamped by the cap
          ENFORCER_EVERY,    \* 60 s: the enforcer's period
          MaxTick,           \* the horizon, in ticks
          Margin,            \* model slack: a question, a delete and a settle
          LaptopCanSleep,    \* the laptop may sleep, so the daemon may die
          EnforcerRuns,      \* the cron job runs at all
          EnforcerTestsLease,\* the enforcer tests the labels before it deletes
          EnforcerChecksHold,\* the enforcer honours burst-hold
          EnforcerListsByName,\* the enforcer also lists servers by their burst slot name
          CapIsConjunct,     \* the cap is a fourth conjunct (as written) and not an upper bound
          ClampsHold,        \* the hold is honoured only up to the hard cap
          CloudFlaps,        \* the provider may go unreachable and come back
          OutageRenews,      \* a failed delete holds busy-until forward (bug)
          KeepExtendsCap,    \* the owner's keep moves created, and the cap with it (bug)
          WithdrawsLease,    \* the owner writes busy-until back when no child is live
          TwoPass,           \* the enforcer destroys only what it judged deletable last pass
          RecordStale,       \* the record's own lease writes keep failing
          RecordLowersLabel, \* the reconcile copies the record's lease into the label (bug)
          HoldAtAsk,         \* the retire proofs run when the daemon asks, not at the reap
          ListsCloud         \* the daemon lists the provider's servers

VARIABLES
  now,         \* the model clock, in ticks of one minute
  cloud,       \* cloud[s]: "absent", "running" or "destroying": what is billed
  goneAt,      \* goneAt[s]: the tick the provider stopped billing for s
  created,     \* created[s]: burst-created, the tick the provisioner asked
  capAt,       \* capAt[s]: the hard cap the labels carry, which nothing may move
  quietAfter,  \* quietAfter[s]: burst-quiet-after, last activity + QUIET_AFTER
  busy,        \* busy[s]: burst-busy-until, held forward by a live child
  floor,       \* floor[s]: the record's own copy of the lease
  hold,        \* hold[s]: burst-hold, the epoch the daemon wrote when it refused
  work,        \* work[s]: the node holds work the retire proofs refuse
  mislabelled, \* mislabelled[s]: the labels the provider holds never match burst=1
  ledger,      \* ledger[s]: "none", "creating", "live", "destroying", "gone?" or "gone"
  sent,        \* sent[s]: the create call left the provisioner
  asked,       \* asked[s]: the owner has the daemon's question and has not answered
  cost,        \* cost[s]: the owner was told what s's hour cost
  owed,        \* owed[s]: the record holds a debt to tell the owner
  reapedBy,    \* reapedBy[s]: who asked the provider to destroy s
  passable,    \* passable[s]: the enforcer judged the labels deletable on its last pass
  leasePassed, \* leasePassed[s]: the enforcer's test of the labels passed for s
  host,        \* host[c]: the node a child runs on, or "none"
  act,         \* act[s]: the last tick a child on s did anything
  daemonUp,    \* the daemon runs; it stops when the laptop sleeps
  cloudUp      \* the provider answers

vars == <<now, cloud, goneAt, created, capAt, quietAfter, busy, floor, hold, work,
          mislabelled, ledger, sent, asked, cost, owed, reapedBy, passable,
          leasePassed, host, act, daemonUp, cloudUp>>

MinOf(S) == CHOOSE x \in S : \A y \in S : x <= y
Max2(a, b) == IF a >= b THEN a ELSE b
Min2(a, b) == IF a <= b THEN a ELSE b

\* A child runs on s. This is the only thing the daemon knows that the enforcer
\* cannot find out.
Live(s) == \E c \in Children : host[c] = s

\* burst-hold, and whether it still bars a delete. The enforcer honours a hold
\* only up to created + HARD_CAP, so a held node goes at its cap.
Held(s) == hold[s] > 0
HoldUntil(s) ==
  IF hold[s] = 0 THEN 0
  ELSE IF ClampsHold THEN Min2(hold[s], capAt[s])
  ELSE hold[s]

\* The hold as the tick that clears it leaves it: once a person has resolved the
\* work, the daemon takes burst-hold off the labels before either guard reads
\* them, so a hold on a node with nothing left to rescue bars nothing.
EffectiveHold(s) == IF work[s] THEN HoldUntil(s) ELSE 0

\* burst-busy-until as the daemon writes it for tick t: held forward by a live
\* child, and, when it holds none, written back if WithdrawsLease says so. The
\* page's monotone rule is what stops the second half, and the second half is
\* what makes the fifteen minutes true.
BusyAt(s, t) ==
  LET written ==
        IF ~daemonUp \/ cloud[s] = "absent" THEN busy[s]
        ELSE IF Live(s) /\ t % RENEW_EVERY = 0 THEN Max2(busy[s], t + LEASE_BUDGET)
        ELSE IF WithdrawsLease THEN act[s] + QUIET_AFTER
        ELSE busy[s] IN
  IF RecordLowersLabel /\ daemonUp /\ cloud[s] # "absent"
  THEN Min2(written, FloorAt(s, t))
  ELSE written

\* The record's own copy follows the same renewal unless its writes fail.
FloorAt(s, t) ==
  IF RecordStale \/ ~daemonUp \/ cloud[s] = "absent" THEN floor[s]
  ELSE IF Live(s) /\ t % RENEW_EVERY = 0 THEN Max2(floor[s], t + LEASE_BUDGET)
  ELSE IF WithdrawsLease THEN act[s] + QUIET_AFTER
  ELSE floor[s]

\* burst-quiet-after, which only the daemon can write. A daemon that dies leaves
\* it where it was, and it is a label the enforcer reads.
QuietAfterAt(s) == act[s] + QUIET_AFTER

\* The delete rule, in one place, so that both guards compute the same list from
\* the same labels. Quiet and busy are an AND, because a silent live child must
\* survive the quiet clock, and their AND is a max. The cap is a bound on that
\* max and never a floor: written as a conjunct it would hold every delete back
\* until the cap, and a node would then live its full eight hours whatever its
\* activity. The hold is a conjunct of its own, which is why its clamp to the cap
\* is what stops it from outliving the node.
MaxOf3(a, b, c) == Max2(a, Max2(b, c))
LabelsAllowAt(s, t) ==
  IF CapIsConjunct
  THEN /\ t >= quietAfter[s]
       /\ t >= BusyAt(s, t)
       /\ t >= EffectiveHold(s)
       /\ t >= capAt[s]
  ELSE t >= Min2(capAt[s], MaxOf3(quietAfter[s], BusyAt(s, t), EffectiveHold(s)))

\* The delete the daemon would make but for the work it refuses.
WouldReap(s, t) ==
  /\ daemonUp
  /\ cloud[s] = "running"
  /\ ~mislabelled[s]
  /\ asked[s]
  /\ LabelsAllowAt(s, t)

\* The daemon's only extra input is the retire proofs, which run on the records
\* the enforcer cannot read.
DaemonWants(s, t) ==
  /\ daemonUp
  /\ cloud[s] = "running"
  /\ ~mislabelled[s]
  /\ asked[s]
  /\ ~work[s]
  /\ LabelsAllowAt(s, t)

\* The enforcer lists the servers labelled burst=1, and, when it lists names
\* too, every server whose name starts with a burst slot. A machine whose labels
\* never matched has no clock to read, so its name alone decides: it goes at
\* once. That is the second handle on the typo case.
EnforcerWants(s, t) ==
  /\ EnforcerRuns
  /\ t % ENFORCER_EVERY = 0
  /\ cloud[s] # "absent"
  /\ IF mislabelled[s]
     THEN EnforcerListsByName
     ELSE /\ (TwoPass => passable[s])
          /\ (EnforcerTestsLease => LabelsAllowAt(s, t))
          /\ (EnforcerChecksHold => t >= EffectiveHold(s))

\* A second destroy request on a server the provider is already terminating. The
\* provider answers that the machine is gone, and nothing in the record changes.
Repeat(s, t) == EnforcerWants(s, t) /\ cloud[s] = "destroying"

Deletes(s, t) == (DaemonWants(s, t) \/ EnforcerWants(s, t)) /\ cloudUp

\* What the provider terminates on its own, having accepted a delete on an
\* earlier tick. The bill stops here, and the row learns of it separately.
Settles(s, t) == cloud[s] = "destroying"

\* The daemon asks at half of QUIET_AFTER, and it runs the retire proofs then if
\* HoldAtAsk, which is the only moment the hold reaches the labels before the
\* lease lapses.
AskedAfter(s, t) ==
  IF asked[s] THEN TRUE
  ELSE daemonUp /\ cloud[s] = "running" /\ ~Live(s) /\ t >= act[s] + ASK_AFTER

HeldAfter(s, t) ==
  IF hold[s] > 0 THEN (IF work[s] THEN hold[s] ELSE 0)
  ELSE IF daemonUp /\ work[s] /\ cloud[s] = "running"
          /\ (IF HoldAtAsk THEN ~Live(s) /\ t >= act[s] + ASK_AFTER
              ELSE WouldReap(s, t))
       THEN t + HOLD_GRACE
  ELSE 0

\* The record's row. The daemon writes `destroying` when it asks the provider,
\* `gone?` when it finds the machine gone, and `gone` when it has told the owner.
\* The enforcer writes nothing, so between its delete and the daemon's next
\* listing the row still says `live`.
LedgerAfter(s, t) ==
  IF DaemonWants(s, t) THEN "destroying"
  ELSE IF ListsCloud /\ daemonUp /\ cloud[s] = "absent"
          /\ ledger[s] \in {"live", "destroying"}
       THEN "gone?"
  ELSE IF Recovers(s) /\ mislabelled[s] /\ cloudUp /\ cloud[s] = "running"
       THEN "gone"
  ELSE IF daemonUp /\ ledger[s] = "creating" /\ sent[s]
       THEN (IF cloud[s] = "running" THEN "live" ELSE "gone")
  ELSE ledger[s]

\* The token listing also finds a machine whose labels never matched burst=1, and
\* that is the second key: the enforcer matches labels, the provisioner matches its
\* own token.
Recovers(s) == daemonUp /\ ledger[s] = "creating" /\ sent[s]

\* Every destroy leaves the owner either told or owed.
OwedAfter(s, t) ==
  IF cost[s] THEN owed[s]
  ELSE IF owed[s] THEN TRUE
  ELSE IF daemonUp /\ cloud[s] = "running" /\ Deletes(s, t) THEN TRUE
  ELSE IF ListsCloud /\ daemonUp /\ cloud[s] = "absent"
          /\ ledger[s] \in {"live", "destroying"}
       THEN TRUE
  ELSE owed[s]

Init ==
  /\ now = 0
  /\ cloud = [s \in Nodes |-> "absent"]
  /\ goneAt = [s \in Nodes |-> 0]
  /\ created = [s \in Nodes |-> 0]
  /\ capAt = [s \in Nodes |-> 0]
  /\ quietAfter = [s \in Nodes |-> 0]
  /\ busy = [s \in Nodes |-> 0]
  /\ floor = [s \in Nodes |-> 0]
  /\ hold = [s \in Nodes |-> 0]
  /\ work = [s \in Nodes |-> FALSE]
  /\ mislabelled = [s \in Nodes |-> FALSE]
  /\ ledger = [s \in Nodes |-> "none"]
  /\ sent = [s \in Nodes |-> FALSE]
  /\ asked = [s \in Nodes |-> FALSE]
  /\ cost = [s \in Nodes |-> FALSE]
  /\ owed = [s \in Nodes |-> FALSE]
  /\ reapedBy = [s \in Nodes |-> "none"]
  /\ passable = [s \in Nodes |-> FALSE]
  /\ leasePassed = [s \in Nodes |-> FALSE]
  /\ host = [c \in Children |-> "none"]
  /\ act = [s \in Nodes |-> 0]
  /\ daemonUp = TRUE
  /\ cloudUp = TRUE

\* Intent before create: the row, with its token, reaches the disk first. A node
\* gets one machine in this model, and a second create on the same node is not
\* offered.
ProvisionIntent(s) ==
  /\ cloud[s] = "absent"
  /\ ledger[s] = "none"
  /\ ledger' = [ledger EXCEPT ![s] = "creating"]
  /\ UNCHANGED <<now, cloud, goneAt, created, capAt, quietAfter, busy, floor,
                   hold, work, mislabelled, sent, asked, cost, owed, reapedBy,
                   passable, leasePassed, host, act, daemonUp, cloudUp>>

\* The provider creates the machine with its labels in the same request.
Create(s) ==
  /\ cloud[s] = "absent"
  /\ ledger[s] = "creating"
  /\ cloud' = [cloud EXCEPT ![s] = "running"]
  /\ goneAt' = [goneAt EXCEPT ![s] = 0]
  /\ created' = [created EXCEPT ![s] = now]
  /\ capAt' = [capAt EXCEPT ![s] = now + HARD_CAP]
  /\ quietAfter' = [quietAfter EXCEPT ![s] = now + QUIET_AFTER]
  /\ busy' = [busy EXCEPT ![s] = now + LEASE_BUDGET]
  /\ floor' = [floor EXCEPT ![s] = now + LEASE_BUDGET]
  /\ hold' = [hold EXCEPT ![s] = 0]
  /\ work' = [work EXCEPT ![s] = FALSE]
  /\ mislabelled' = [mislabelled EXCEPT ![s] = FALSE]
  /\ act' = [act EXCEPT ![s] = now]
  /\ reapedBy' = [reapedBy EXCEPT ![s] = "none"]
  /\ passable' = [passable EXCEPT ![s] = FALSE]
  /\ leasePassed' = [leasePassed EXCEPT ![s] = FALSE]
  /\ owed' = [owed EXCEPT ![s] = FALSE]
  /\ sent' = [sent EXCEPT ![s] = TRUE]
  /\ UNCHANGED <<now, ledger, asked, cost, host, daemonUp, cloudUp>>

\* The reply arrives and the labels read back as the ones that were sent.
CreateVerified(s) ==
  /\ cloud[s] = "running"
  /\ ledger[s] = "creating"
  /\ ledger' = [ledger EXCEPT ![s] = "live"]
  /\ UNCHANGED <<now, cloud, goneAt, created, capAt, quietAfter, busy, floor,
                   hold, work, mislabelled, sent, asked, cost, owed, reapedBy,
                   passable, leasePassed, host, act, daemonUp, cloudUp>>

\* The reply never arrives. The row stays `creating`, which is what makes the
\* machine accounted for until a listing finds it.
CreateReplyLost(s) ==
  /\ cloud[s] = "running"
  /\ ledger[s] = "creating"
  /\ UNCHANGED <<now, cloud, goneAt, created, capAt, quietAfter, busy, floor,
                   hold, work, mislabelled, ledger, sent, asked, cost, owed,
                   reapedBy, passable, leasePassed, host, act, daemonUp, cloudUp>>

\* The describe answers with labels that are not the ones that were sent. The
\* provisioner deletes the machine at once; when that call does not reach the
\* provider the machine stays, and only the token listing can find it again.
CreateLabelsWrong(s) ==
  /\ cloud[s] = "running"
  /\ ledger[s] = "creating"
  /\ mislabelled' = [mislabelled EXCEPT ![s] = TRUE]
  /\ cloud' = IF cloudUp THEN [cloud EXCEPT ![s] = "absent"] ELSE cloud
  /\ goneAt' = IF cloudUp THEN [goneAt EXCEPT ![s] = now] ELSE goneAt
  /\ ledger' = IF cloudUp THEN [ledger EXCEPT ![s] = "gone"] ELSE ledger
  /\ UNCHANGED <<now, created, capAt, quietAfter, busy, floor, hold, work, sent,
                   asked, cost, owed, reapedBy, passable, leasePassed, host, act,
                   daemonUp, cloudUp>>

\* A parent starts a child on a node the record knows.
ChildStarts(c, s) ==
  /\ host[c] = "none"
  /\ cloud[s] = "running"
  /\ ledger[s] = "live"
  /\ host' = [host EXCEPT ![c] = s]
  /\ act' = [act EXCEPT ![s] = now]
  /\ busy' = [busy EXCEPT ![s] = Max2(busy[s], now + LEASE_BUDGET)]
  /\ floor' = [floor EXCEPT ![s] = Max2(floor[s], now + LEASE_BUDGET)]
  /\ UNCHANGED <<now, cloud, goneAt, created, capAt, quietAfter, hold, work,
                   mislabelled, ledger, sent, asked, cost, owed, reapedBy,
                   passable, leasePassed, daemonUp, cloudUp>>

\* A child takes a turn. A renewal is not a turn: counting a renewal as activity
\* is how a stuck child keeps a node alive to its cap without anyone deciding to
\* pay for it.
ChildTurns(s) ==
  /\ Live(s)
  /\ cloud[s] = "running"
  /\ act' = [act EXCEPT ![s] = now]
  /\ UNCHANGED <<now, cloud, goneAt, created, capAt, quietAfter, busy, floor,
                   hold, work, mislabelled, ledger, sent, asked, cost, owed,
                   reapedBy, passable, leasePassed, host, daemonUp, cloudUp>>

\* A child exits. Its exit is the last activity on the node.
ChildLeaves(c) ==
  /\ \E s \in Nodes : host[c] = s
  /\ LET s == host[c] IN
       /\ host' = [host EXCEPT ![c] = "none"]
       /\ act' = [act EXCEPT ![s] = now]
  /\ UNCHANGED <<now, cloud, goneAt, created, capAt, quietAfter, busy, floor,
                   hold, work, mislabelled, ledger, sent, asked, cost, owed,
                   reapedBy, passable, leasePassed, daemonUp, cloudUp>>

\* A child leaves an uncommitted change, an unpushed commit or a stash.
WorkLeft(s) ==
  /\ cloud[s] = "running"
  /\ ~work[s]
  /\ work' = [work EXCEPT ![s] = TRUE]
  /\ UNCHANGED <<now, cloud, goneAt, created, capAt, quietAfter, busy, floor,
                   hold, mislabelled, ledger, sent, asked, cost, owed, reapedBy,
                   passable, leasePassed, host, act, daemonUp, cloudUp>>

\* A person commits or pushes. The labels are the daemon's to write, so the hold
\* comes off on the daemon's next tick.
ResolveWork(s) ==
  /\ work[s]
  /\ work' = [work EXCEPT ![s] = FALSE]
  /\ UNCHANGED <<now, cloud, goneAt, created, capAt, quietAfter, busy, floor,
                   hold, mislabelled, ledger, sent, asked, cost, owed, reapedBy,
                   passable, leasePassed, host, act, daemonUp, cloudUp>>

\* The laptop sleeps or dies.
DaemonDies ==
  /\ LaptopCanSleep
  /\ daemonUp
  /\ daemonUp' = FALSE
  /\ UNCHANGED <<now, cloud, goneAt, created, capAt, quietAfter, busy, floor,
                   hold, work, mislabelled, ledger, sent, asked, cost, owed,
                   reapedBy, passable, leasePassed, host, act, cloudUp>>

\* The owner says keep. It extends busy-until and is itself activity, so the quiet
\* clock starts again. It may not move the cap.
OwnerKeeps(s) ==
  /\ asked[s]
  /\ cloud[s] = "running"
  /\ busy' = [busy EXCEPT ![s] = Max2(busy[s], now + LEASE_BUDGET)]
  /\ floor' = [floor EXCEPT ![s] = Max2(floor[s], now + LEASE_BUDGET)]
  /\ created' = IF KeepExtendsCap THEN [created EXCEPT ![s] = now] ELSE created
  /\ act' = [act EXCEPT ![s] = now]
  /\ asked' = [asked EXCEPT ![s] = FALSE]
  /\ UNCHANGED <<now, cloud, goneAt, capAt, quietAfter, hold, work, mislabelled,
                   ledger, sent, cost, owed, reapedBy, passable, leasePassed, host,
                   daemonUp, cloudUp>>

\* The daemon tells the owner what the hour cost and closes the row.
TellCost(s) ==
  /\ daemonUp
  /\ cloud[s] = "absent"
  /\ ledger[s] = "gone?"
  /\ ~cost[s]
  /\ cost' = [cost EXCEPT ![s] = TRUE]
  /\ owed' = [owed EXCEPT ![s] = FALSE]
  /\ ledger' = [ledger EXCEPT ![s] = "gone"]
  /\ UNCHANGED <<now, cloud, goneAt, created, capAt, quietAfter, busy, floor,
                   hold, work, mislabelled, sent, asked, reapedBy, passable,
                   leasePassed, host, act, daemonUp, cloudUp>>

CloudGoesDown ==
  /\ CloudFlaps
  /\ cloudUp
  /\ cloudUp' = FALSE
  /\ UNCHANGED <<now, cloud, goneAt, created, capAt, quietAfter, busy, floor,
                   hold, work, mislabelled, ledger, sent, asked, cost, owed,
                   reapedBy, passable, leasePassed, host, act, daemonUp>>

CloudComesUp ==
  /\ CloudFlaps
  /\ ~cloudUp
  /\ cloudUp' = TRUE
  /\ UNCHANGED <<now, cloud, goneAt, created, capAt, quietAfter, busy, floor,
                   hold, work, mislabelled, ledger, sent, asked, cost, owed,
                   reapedBy, passable, leasePassed, host, act, daemonUp>>

\* One tick. Both timers fire in it, in this order: the daemon writes the labels
\* and asks, both guards test the same four conjuncts, the provider terminates
\* what it accepted, the daemon reconciles its row, and the provisioner recovers
\* an intent whose reply never arrived. Nothing here is a choice, because a timer
\* that may decline to fire is not a timer.
Tick ==
  /\ now < MaxTick
  /\ LET t == now + 1 IN
     /\ now' = t
     /\ busy' = [s \in Nodes |-> BusyAt(s, t)]
     /\ floor' = [s \in Nodes |-> FloorAt(s, t)]
     /\ quietAfter' = [s \in Nodes |->
          IF daemonUp /\ cloud[s] # "absent" THEN QuietAfterAt(s) ELSE quietAfter[s]]
     /\ asked' = [s \in Nodes |-> AskedAfter(s, t)]
     /\ hold' = [s \in Nodes |-> HeldAfter(s, t)]
     /\ cloud' = [s \in Nodes |->
          IF cloud[s] = "running" /\ Deletes(s, t) THEN "destroying"
          ELSE IF Settles(s, t) THEN "absent"
          ELSE IF Recovers(s) /\ mislabelled[s] /\ cloudUp /\ cloud[s] = "running"
               THEN "absent"
          ELSE cloud[s]]
     /\ goneAt' = [s \in Nodes |->
          IF Settles(s, t) THEN t
          ELSE IF Recovers(s) /\ mislabelled[s] /\ cloudUp /\ cloud[s] = "running"
               THEN t
          ELSE goneAt[s]]
     /\ reapedBy' = [s \in Nodes |->
          IF cloud[s] = "running" /\ Deletes(s, t)
          THEN IF DaemonWants(s, t) THEN "daemon" ELSE "enforcer"
          ELSE IF Recovers(s) /\ mislabelled[s] /\ cloudUp /\ cloud[s] = "running"
               THEN "provisioner"
          ELSE reapedBy[s]]
     /\ passable' = [s \in Nodes |->
          IF EnforcerRuns /\ t % ENFORCER_EVERY = 0 /\ cloud[s] # "absent"
             /\ ~mislabelled[s]
          THEN LabelsAllowAt(s, t)
          ELSE passable[s]]
     /\ leasePassed' = [s \in Nodes |->
          IF EnforcerRuns /\ t % ENFORCER_EVERY = 0 /\ EnforcerTestsLease
             /\ cloud[s] # "absent" /\ LabelsAllowAt(s, t)
          THEN TRUE
          ELSE leasePassed[s]]
     /\ ledger' = [s \in Nodes |-> LedgerAfter(s, t)]
     /\ owed' = [s \in Nodes |-> OwedAfter(s, t)]
     /\ UNCHANGED <<created, capAt, work, mislabelled, sent, cost, host, act,
                   daemonUp, cloudUp>>

Next == \/ Tick
        \/ \E s \in Nodes : ProvisionIntent(s)
        \/ \E s \in Nodes : Create(s)
        \/ \E s \in Nodes : CreateVerified(s)
        \/ \E s \in Nodes : CreateReplyLost(s)
        \/ \E s \in Nodes : CreateLabelsWrong(s)
        \/ \E c \in Children, s \in Nodes : ChildStarts(c, s)
        \/ \E s \in Nodes : ChildTurns(s)
        \/ \E c \in Children : ChildLeaves(c)
        \/ \E s \in Nodes : WorkLeft(s)
        \/ \E s \in Nodes : ResolveWork(s)
        \/ DaemonDies
        \/ \E s \in Nodes : OwnerKeeps(s)
        \/ \E s \in Nodes : TellCost(s)
        \/ CloudGoesDown
        \/ CloudComesUp

Spec == Init /\ [][Next]_vars

\* The invariants -----------------------------------------------------------

\* 1. The operator's contract: a node with no activity for QUIET_AFTER stops
\* billing within one enforcement tick, apart from the bounded exception for
\* unsaved work. The four conjuncts fire at the latest of their times, so this
\* holds only when the daemon writes busy-until back after its last child leaves.
QuietReaped ==
  \A s \in Nodes :
    ~Live(s) /\ now >= act[s] + QUIET_AFTER + 2 * ENFORCER_EVERY + Margin
      => cloud[s] # "running"
         \/ ((Held(s) \/ work[s]) /\ now < capAt[s] + 2 * ENFORCER_EVERY + Margin)

\* 1b. The same statement while the daemon runs, which is the operator's number:
\* a node with no live child stops within QUIET_AFTER of its last activity, and
\* that holds only when the daemon writes busy-until back after its last child
\* leaves. Without the withdrawal the four-conjunct rule waits for the lease.
QuietReapedWhileDaemon ==
  \A s \in Nodes :
    daemonUp /\ ~Live(s) /\ ~Held(s)
      /\ now >= act[s] + QUIET_AFTER + 2 * ENFORCER_EVERY + Margin
      => cloud[s] # "running"

\* 2. The same statement with the daemon gone for good: the labels can hold a
\* node no longer than the lease a live child last asked for.
QuietReapedAfterDaemonDies ==
  \A s \in Nodes :
    ~daemonUp /\ ~Live(s) /\ ~Held(s)
      /\ now >= act[s] + LEASE_BUDGET + 2 * ENFORCER_EVERY + Margin
      => cloud[s] # "running"

\* 3. A node held for unsaved work stops at its cap.
HoldBounded ==
  \A s \in Nodes :
    (Held(s) \/ work[s]) /\ now >= capAt[s] + 2 * ENFORCER_EVERY + Margin
      => cloud[s] # "running"

\* 4. A node with a live child never stops, the cap included. False by design
\* once the cap passes, and it says so.
BusyNotReaped ==
  \A s \in Nodes : \A c \in Children :
    host[c] = s => cloud[s] = "running"

\* 5. A machine that exists has a row that says so. Intent before create is what
\* makes this true: the row reaches the disk before the call, so a reply that
\* never arrives leaves `creating` rather than nothing.
Accounted ==
  \A s \in Nodes :
    cloud[s] # "absent" => ledger[s] \in {"creating", "live", "destroying"}

\* 6. A row that says the machine is there does not outlast the machine by more
\* than a tick. The row reaches `gone?` when the daemon lists the provider, and
\* only then: the enforcer writes nothing.
LedgerAccurate ==
  \A s \in Nodes :
    cloud[s] = "absent"
      /\ (\/ ledger[s] \in {"live", "destroying"}
          \/ ledger[s] = "creating" /\ sent[s])
      => now <= goneAt[s] + Margin

\* 7. Every destroy leaves the owner told or owed, and a daemon reap was a
\* question first.
Notified ==
  \A s \in Nodes :
    reapedBy[s] \in {"daemon", "enforcer"}
      => /\ (cost[s] \/ owed[s])
         /\ (reapedBy[s] = "daemon" => asked[s] \/ cost[s])

\* 8. Every destroy follows a test of the labels that passed, or a decision by
\* the daemon. The run where both guards are dead satisfies it by doing nothing,
\* so the bill question belongs to QuietReaped.
TwoGuards ==
  \A s \in Nodes :
    reapedBy[s] \in {"daemon", "enforcer"}
      => leasePassed[s] \/ reapedBy[s] = "daemon"

\* 9. The labels carry the cap from creation, and no act moves it.
NoExtendPastCap ==
  \A s \in Nodes :
    capAt[s] = 0 \/ capAt[s] = created[s] + HARD_CAP

\* 10. The label decides, so the record can never shorten a live child's lease.
\* While the daemon runs, a live child's busy-until sits a lease ahead, whatever
\* the record's own copy says. A reconcile that copies the record into the label
\* pulls it back, and that is the harm the earlier-deadline rule would have done.
LabelDecides ==
  \A s \in Nodes : \A c \in Children :
    host[c] = s /\ daemonUp => busy[s] >= now + LEASE_BUDGET - RENEW_EVERY

\* 11. The two guards compute the same four conjuncts, so a delete happens only
\* after all four have passed. The conjuncts that matter sit in the future at the
\* moment of a premature delete, so a guard that drops one is visible here.
OnePredicate ==
  \A s \in Nodes :
    reapedBy[s] # "none"
      => \/ now >= capAt[s]
         \/ /\ now >= quietAfter[s]
            /\ now >= busy[s]
            /\ now >= EffectiveHold(s)

\* 12. Every machine that exists is one the enforcer can list. The label is the
\* filter, and a machine whose labels never matched has no handle at all unless
\* the enforcer also lists by slot name.
OrphanFound ==
  \A s \in Nodes :
    cloud[s] # "absent" => ~mislabelled[s] \/ EnforcerListsByName

====
