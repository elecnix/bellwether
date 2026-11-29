# Burst nodes in a model

`model/Burst.tla` models [docs/burst.md](../docs/burst.md) at `eda2378`. A burst node is a rented
machine that children run on. Its bill ends from the daemon on the operator's laptop, which holds
the child records, or from a cron job on the control plane that reads the machine's labels and its
name. The spec comes before the code, as `model/Load.tla` did,
because a server is a mutation on a record and a charge on a card.

## The numbers

Tick and minute are not the same length. The check compresses the design's numbers so that a run
finishes in seconds, and each row takes as much compression as its invariant needs. `QUIET_AFTER` and
`LEASE_BUDGET` keep their ratio of one to three, and `RENEW_EVERY` is shorter than the quiet window.
`HARD_CAP` and `HOLD_GRACE` take the most, because a horizon of 120 ticks or 480 would never finish.

| Constant | The design | The model | What it decides |
| --- | --- | --- | --- |
| `QUIET_AFTER` | 15 min | 2 ticks | How long a node may run nothing before it goes |
| `ASK_AFTER` | half of `QUIET_AFTER` | 1 tick | When the daemon asks, and runs the retire proofs |
| `RENEW_EVERY` | 60 s | 1 tick | How often the owner holds `burst-busy-until` forward |
| `LEASE_BUDGET` | 45 min | 6 ticks | How far ahead a renewal sets `burst-busy-until` |
| `HARD_CAP` | 8 h | 8 ticks | The life of the node from `burst-created` |
| `HOLD_GRACE` | 2 h | 3 ticks | The epoch `burst-hold` buys, clamped by the cap |
| `ENFORCER_EVERY` | 60 s | 1 tick | The enforcer's period |

`Margin` belongs to the model: one tick of slack for the sequence a delete needs.

For a delete, both guards evaluate one expression:

```text
now >= min( max(burst-quiet-after, burst-busy-until, burst-hold),
            burst-created + HARD_CAP )
```

Together, `burst-quiet-after`, `burst-busy-until` and `burst-hold` take a `max`, because a silent
live child must outlast the quiet clock. The cap bounds that `max` from outside. A `burst-hold`
that is unset reads as the past. `BurstCapAsConjunct` is the run where the cap is a fourth conjunct
instead, and then nothing goes before eight hours.

One more rule completes the design, about who writes the lease. The **owner** writes
`burst-busy-until` back to `lastActivity + QUIET_AFTER` once it has no live child on the node. A
daemon with a live child may extend it, and the owner alone may write it back. On its side the
**enforcer** destroys only a machine it already judged deletable on its previous pass.

## The invariants

The trace column lists the actions of the shortest path to a breach. A row that holds gives the
number of distinct states the checker visited.

| Invariant | What it says | Verdict at `eda2378` | Trace, or states |
| --- | --- | --- | --- |
| `QuietReaped` | A node with nothing running for `QUIET_AFTER`, and no live child, stops within `QUIET_AFTER` plus two enforcement ticks. | **Breaks.** The owner can stop with a child live, and then the lease is the only deadline still ahead. | `ProvisionIntent`, `Create`, `DaemonDies`, `Tick` ×5 (944) |
| `QuietReapedWhileDaemon` | The same, while the owner runs. | **Holds**, 30,524. This is the operator's fifteen minutes. | |
| `QuietReapedAfterDaemonDies` | With the owner gone, the labels keep a node no longer than the lease. | Holds, 21,644 | |
| `HoldBounded` | A node held for unsaved work stops at its cap. | Holds, 18,616 | |
| `BusyNotReaped` | A child on a node keeps it alive, the cap included. | **Breaks on purpose.** The cap destroys a working child at eight hours. | `ProvisionIntent`, `Create`, `Tick`, `ChildStarts`, `Tick` ×7 (5,572) |
| `Accounted` | A machine that exists has a row that says so. | Holds, 7,589. Intent before create is what makes it hold. | |
| `OrphanFound` | Every machine that exists is one the enforcer can list, by label or by name. | Holds, 7,589 | |
| `LedgerAccurate` | A row that says the machine is there does not outlast it by more than a tick. | **Breaks.** The daemon writes `destroying` and stops before its next listing writes `gone?`. | `ProvisionIntent`, `Create`, `Tick` ×4, `DaemonDies`, `Tick` ×2 (701) |
| `Notified` | Every destroy leaves the owner told or owed, and a daemon reap was a question first. | **Breaks.** The enforcer writes nothing to the record, and the daemon that owed the message is the machine that stopped. | `ProvisionIntent`, `Create`, `Tick`, `DaemonDies`, `Tick` ×2 (175) |
| `TwoGuards` | Every destroy follows a label test that passed, or a decision by the daemon. | Holds, 7,589. The run where both guards stop satisfies it by doing nothing. | |
| `NoExtendPastCap` | The cap stays where creation put it, and no act moves it. | Holds, 3,239 | |
| `LabelDecides` | The label decides, so a live child's lease is never shorter than a renewal. | Holds, 15,897 | |
| `OnePredicate` | A delete happens only when the expression allows it. | Holds, 30,524. The enforcer's second pass closes the last tick. | |

## The configurations

| Configuration | Exit | Invariant | Distinct |
| --- | --- | --- | --- |
| `Burst-QuietReaped` | 12 | `QuietReaped` | 944 |
| `Burst-QuietReapedWhileDaemon` | 0 | `QuietReapedWhileDaemon` | 30,524 |
| `Burst-QuietReapedAfterDaemonDies` | 0 | `QuietReapedAfterDaemonDies` | 21,644 |
| `Burst-HoldBounded` | 0 | `HoldBounded` | 18,616 |
| `Burst-BusyNotReaped` | 12 | `BusyNotReaped` | 5,572 |
| `Burst-Accounted` | 0 | `Accounted` | 7,589 |
| `Burst-OrphanFound` | 0 | `OrphanFound` | 7,589 |
| `Burst-LedgerAccurate` | 12 | `LedgerAccurate` | 701 |
| `Burst-Notified` | 12 | `Notified` | 175 |
| `Burst-TwoGuards` | 0 | `TwoGuards` | 7,589 |
| `Burst-NoExtendPastCap` | 0 | `NoExtendPastCap` | 3,239 |
| `Burst-LabelDecides` | 0 | `LabelDecides` | 15,897 |
| `Burst-OnePredicate` | 0 | `OnePredicate` | 30,524 |
| `BurstNoWithdraw-QuietReaped` | 12 | `QuietReaped` | 352 |
| `BurstNoWithdraw-QuietReapedWhileDaemon` | 12 | `QuietReapedWhileDaemon` | 352 |
| `BurstDaemonAlive-QuietReaped` | 0 | `QuietReaped` | 6,236 |
| `BurstDaemonAlive-QuietReapedWhileDaemon` | 0 | `QuietReapedWhileDaemon` | 6,236 |
| `BurstCapAsConjunct-QuietReaped` | 12 | `QuietReaped` | 352 |
| `BurstOnePass-OnePredicate` | 12 | `OnePredicate` | 75 |
| `BurstHoldAtReap-OnePredicate` | 12 | `OnePredicate` | 73 |
| `BurstIgnoreHold-OnePredicate` | 12 | `OnePredicate` | 75 |
| `BurstBothDead-QuietReaped` | 12 | `QuietReaped` | 822 |
| `BurstUnreachableCloud-QuietReaped` | 12 | `QuietReaped` | 1,466 |
| `BurstOutageRenews-QuietReaped` | 12 | `QuietReaped` | 1,466 |
| `BurstDaemonOnly-TwoGuards` | 0 | `TwoGuards` | 1,550 |
| `BurstDaemonDies-TwoGuards` | 0 | `TwoGuards` | 7,589 |
| `BurstNoLeaseTest-TwoGuards` | 12 | `TwoGuards` | 162 |
| `BurstNoLeaseTest-OnePredicate` | 12 | `OnePredicate` | 330 |
| `BurstLateRenew-BusyNotReaped` | 12 | `BusyNotReaped` | 151 |
| `BurstHardCap-BusyNotReaped` | 12 | `BusyNotReaped` | 2,284 |
| `BurstLostReply-Accounted` | 0 | `Accounted` | 7,589 |
| `BurstLabelsWrong-OrphanFound` | 12 | `OrphanFound` | 63 |
| `BurstNamesBySlot-OrphanFound` | 0 | `OrphanFound` | 237,936 |
| `BurstNoReconcile-LedgerAccurate` | 12 | `LedgerAccurate` | 328 |
| `BurstStaleRecord-LabelDecides` | 0 | `LabelDecides` | 28,161 |
| `BurstStaleRecordLowers-LabelDecides` | 12 | `LabelDecides` | 154 |
| `BurstKeepExtendsCap-NoExtendPastCap` | 12 | `NoExtendPastCap` | 34 |
| `BurstUnboundedHold-QuietReaped` | 12 | `QuietReaped` | 1,547 |
| `BurstUnboundedHold-HoldBounded` | 12 | `HoldBounded` | 1,547 |

## The operator's fifteen minutes, and the one case that costs more

`QuietReapedWhileDaemon` **holds**. A node with nothing running for `QUIET_AFTER` and no live child
stops within `QUIET_AFTER` plus two enforcement ticks. At 30,524 states the checker confirms it.
The withdrawal makes it true. Without the withdrawal,
`BurstNoWithdraw-QuietReapedWhileDaemon` breaks in 352 states, because the lease written while the
last child was live stays ahead of the quiet clock.

The cap is what makes the other half work. `BurstCapAsConjunct-QuietReaped` writes
`now >= created + HARD_CAP` beside the other three instead of around them, and a conjunct can only
delay a delete: every node then lives its full eight hours whatever its activity, and the operator
gets none of the fifteen minutes.

`QuietReaped` on its own still breaks, and the trace shows the case: `ProvisionIntent`, `Create`,
`DaemonDies`, `Tick` ×5. The owner stopped with a child live, so nothing wrote the lease back, and
the only deadline still ahead is the one that child asked for. `QuietReapedAfterDaemonDies` states
that bound, and it holds at `LEASE_BUDGET` plus two ticks. That is the price of a dead daemon, and
the design page prices it at three quarters of an hour.

## The second pass, and what it costs

`OnePredicate` **holds**. The enforcer destroys only a machine it judged deletable on its previous
pass, so a hold written on the tick when the lease lapses appears in the labels before the enforcer
acts. `BurstOnePass-OnePredicate` drops the second pass and breaks in 75 states, which is the race
as it stood.

Safety gains nothing new to worry about. The second pass adds one enforcement tick to every delete
the enforcer makes, and the invariants that bound a reap count two ticks for exactly that reason.
Liveness pays for it. When the labels allow on one pass and not on the next, the enforcer skips the
node until they allow twice running. Nothing but the cap ends that wait.
`BurstLateRenew-BusyNotReaped` breaks this way, with the lease dipping between two renewals.

## Why only the owner may write the lease back

`BurstStaleRecordLowers-LabelDecides` breaks, and it is the run to read for this rule. There, the
record's own copy of the lease lags, and a reconcile that copies it into the label pulls a live
child's lease back to a value that has already passed. The checker finds it in 154 states.

Anyone who may write `burst-busy-until` downward can do that to another daemon's child, and two
homes can share one node. The owner is the only actor whose write cannot end work it does not hold,
and it writes back to the quiet clock and never lower.

## The hold, and when it appears

Run the retire proofs at the reap, as the page did, and `BurstHoldAtReap-OnePredicate` breaks in 73
states. On the tick when the lease conjunct passes, the hold appears, and by then the enforcer has
read the labels. Run the proofs when the daemon asks, at half of `QUIET_AFTER`, and the hold
arrives ticks early. The model uses that timing everywhere else.

A hold also stops barring once a person resolves the work. On the tick when the daemon sees the
work gone it clears the label, before either guard reads it, and `EffectiveHold` in the spec is
that rule. Left in place over nothing to rescue, a hold would cost a lease it no longer needs.

With the clamp dropped, `BurstUnboundedHold-HoldBounded` breaks, because the hold runs past the cap
and the node runs past its own deadline. The cap bounds the whole expression from outside, so the
clamp adds a second guard, and that is what catches an `EnforcerChecksHold` reading the raw label.

## Intent before create, and the two handles

`Burst-Accounted` holds, and so does `BurstLostReply-Accounted`. `ProvisionIntent` writes the row
and its token before the call, so a reply that never arrives leaves `creating` rather than nothing.

The token listing finds the machine by token when the reply never arrives. The enforcer's name list
does what the page says: `BurstNamesBySlot-OrphanFound` holds at 237,936 states, and a machine whose
labels never matched still appears under its name. Turn the list off and `BurstLabelsWrong-OrphanFound`
breaks in four actions, `ProvisionIntent`, `Create`, `CloudGoesDown`, `CreateLabelsWrong`, with the
machine running on a label the filter cannot match.

## The residual

Both guards unreachable together. In that state no actor can delete anything, because the
provider's API is the only authority that stops a bill. The machine keeps billing until one guard
returns, and its own labels record the deadline for a person to read.

`BurstBothDead-QuietReaped` is that state: `ProvisionIntent`, `Create`, `Tick`, `DaemonDies`,
`Tick` ×4, with the enforcer's cron off. `TwoGuards` holds there by doing nothing.

## The limits of the model

With one node, one child and a clock of eight ticks, every breach above appears. A larger fleet
multiplies the states for no further breach. `MaxTick` is the horizon, so an invariant about a reap
is a bounded safety predicate, checking that every state at or before the horizon has seen the node
go. Outages longer than the horizon, and a laptop that wakes, lie outside the model.

For a second daemon on one node the owner-scoped write exists, and the model runs one daemon. Free
to lower the lease, a second writer does the harm that `BurstStaleRecordLowers-LabelDecides` shows.

The provider answers `create`, `describe` and `destroy`, and each reduces to a state change; the
model requires `destroy` to be idempotent and tests no key for it. It also sets the labels with the
create by construction rather than by a test. A conformance run against a real account needs a
trace of steps, and the daemon does not write one yet.

Each breach here says something about the model. Turning one into a statement about code takes a
test that replays the trace, and that test cannot exist before the code does.
