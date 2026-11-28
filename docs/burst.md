# Burst nodes

The fleet's compute is a fixed list of machines. When a parent needs more of it, for an hour, the work has nowhere to go, and it waits. A burst node removes that wait: a machine the fleet rents by the hour, and has to give back.

Safety here rests on two facts, and neither one is a shell script around a cloud API. One is a deadline that goes into the node's own cloud metadata at the moment of creation, where any observer can read it and act on it without trusting a process on the operator's machine.

A reaper on a machine that is not the node reads that deadline and nothing else. Every choice below follows from those two.

## The fleet as measured

The operator's machine and the account it administers gave these answers on 2026-11-28.

| Question | Finding |
| --- | --- |
| What the existing cluster runs | One control-plane node on k3s v1.36.2+k3s1, and two worker nodes on v1.37.2+k3s1, all x86 in the 4 vCPU / 8 GB class. The operator cordoned one worker, and the other is three hours old. |
| Whether a controller already creates compute on demand | Yes. A runner controller scales runner pods from zero, and a cluster autoscaler creates cloud servers to hold them, from zero to ten per pool with a total ceiling of twenty nodes. It deletes an unused server after forty-five idle minutes. A controller that creates compute on demand already runs in production, and nobody here proposes it. |
| Whether a pod can host a herdr server | It can run one, though getting to it is the hard part. herdr's saved machine runs `ssh <target>` and expects the remote shell to answer with `herdr --session <name> remote-api-bridge`. A pod has no address that answers ssh, so it needs a NodePort, or an ssh alias whose command is a `kubectl exec`. Either way that adds an indirection to debug, on a machine that exists for an hour. |
| How the operator's machine connects to the account today | Public IPv4 over ssh. The workstation has no overlay network. Nobody installed WireGuard or Tailscale there. The account's firewall admits ssh from any address. |
| What herdr needs to join the fleet | A long-lived server process, a writable home, and an ssh target whose remote shell can bridge the socket API. `herdr machine add` refuses a target it cannot connect to, so a profile exists only after the node is up. |
| How Bellwether registers a machine | herdr keeps a saved ssh machine, with an id, a label, a target and a session. On the target, Bellwether writes a relay record when it first starts a child there, and the parent's daemon dials the target over ssh. |
| Whether a machine that disappears breaks the daemon | No. The daemon derives a relay link from the child records that mention a host, and closes it with `no child there needs it` once none does. A record that points at a gone node retries with backoff up to five minutes, and `doctor` reports it as a failure. The daemon's state is the child records and the links between them. |
| How much the smallest useful node costs an hour | The provider charges 0.0160 EUR for four vCPU and 8 GB on x86, and the CI fleet already runs that size. Two vCPU and 4 GB come to 0.0104 EUR, and eight GB of ARM comes to 0.0200 EUR. |
| Whether the account caps spending | No. The provider's API has no budget object. The autoscaler's node total is the only ceiling today, and it covers autoscaler servers alone, so everything else runs uncapped. |
| What a reaper already looks like here | A cron job on the control plane runs every five minutes and deletes the cloud *server*, not the cluster's node object, because deleting the object alone leaves the machine billing. It is 99 days old and last ran three minutes before this survey. |

The last row gives the design its footing. A working reaper already runs on an always-on machine, with a credential that can delete a server, and it has been on duty for three months. Burst nodes borrow that position rather than inventing one.

## A node, a driver and a lease

The design needs only three nouns from a provider, and any provider that can supply them works the same.

**Node** names a rented machine the fleet may put children on. Its slot name, such as `burst-1`, keeps its meaning across machines. That name is what a herdr profile records, what an ssh alias resolves, and what the operator keeps in their head, so replacing the machine leaves all three in place.

A **driver** is everything provider-specific, and it offers three verbs:

| Verb | Contract |
| --- | --- |
| `create(shape, name, labels)` | Return an id and the labels now on the machine, at once. The request that creates the machine also sets the name and the labels. |
| `describe(id)` | Return whether the machine exists, and its address. |
| `destroy(id)` | Delete the machine. Idempotent: a second call on a gone machine succeeds. |

The driver covers the provider specifics:

- One driver talks to a cloud provider over a few lines of HTTP.
- Another drives a machine in a rack with a wake-on-LAN packet and a note in a file.
- The reaper never calls `create`, so a new provider leaves the deleting code untouched.

A **lease** is the deadline, and it lives in the machine's own metadata as a set of labels:

| Label | Meaning |
| --- | --- |
| `burst` | `1`. This machine is a burst node. The reaper's only filter. |
| `burst-slot` | The slot, such as `burst-1`. What the ledger and the herdr profile reference. |
| `burst-owner` | The Bellwether home that asked for it. Who hears about it. |
| `burst-created` | Epoch seconds. Immovable. |
| `burst-quiet-after` | Epoch seconds. When the node last saw activity, plus `QUIET_AFTER`. A child starting, stopping or reporting moves it. |
| `burst-busy-until` | Epoch seconds. When the daemon last expected a live child to still need the machine. Only a daemon holding a live child moves it. |
| `burst-hold` | Epoch seconds. The daemon sets it to `now + HOLD_GRACE` when it refuses a reap for unsaved work. The enforcer honours it only up to `burst-created + HARD_CAP`. |

Writing the labels into the create request means a machine that exists is a machine whose lease exists. Even a lost reply leaves a labelled server behind, and no anonymous one can appear.

That property is what makes an unaccounted node detectable at all, and it explains why the lease belongs in the labels rather than in a file on the operator's laptop.

A successful create does not finish the job. The provisioner describes the machine and compares the labels it reads against the ones it sent, then deletes the machine at once on a mismatch. A machine whose labels the enforcer cannot match is a machine the enforcer will never see, and a typo is how that happens.

The name is the second handle on the same machine, and the enforcer uses both. It lists the servers labelled `burst=1` and it also lists every server whose name starts with a burst slot, so a machine whose label never matched still appears in a list, under its name. That covers the case no label can: the typo that made the machine invisible to the filter in the first place.

### The server stays outside the cluster

The rented machine does not join the cluster.

- Joining needs a cloud-init that fetches a node token, and it spends sixty seconds before the machine can schedule anything. That is a sixth of the machine's useful life.
- The cluster's own reaper would then apply to it, and that reaper rotates a node that lasts a day and deletes a node that stops answering for ten minutes. Running both reapers over one machine means the machine goes away for the wrong reason.
- An agent needs a writable home and a long-lived process, and a virtual machine gives both directly. Without a volume, a pod gives neither.
- The operator's machine already connects to the account by public address over ssh, and a server needs exactly that. A pod needs a port forwarding rule or an exec-through-ssh alias, and that is the part that breaks at three in the morning.

So the cluster's job here is to host the enforcer, the one task a cluster does better than a laptop. The cluster runs all the time, and nobody reaps it.

### One alias per slot

`herdr machine add` refuses an unreachable target, so a profile cannot exist for a node that is not up yet. A profile also pins the target string, and a node that comes back at a new address has a new address. One indirection removes both problems, and each slot gets a stanza in the operator's ssh configuration:

```text
Host burst-1
  HostName 203.0.113.10
  User root
```

The provisioner rewrites `HostName` when it creates the machine. The herdr profile, `burst-1`, goes in once and nobody touches it again. Bellwether's `machine` argument points at `burst-1`, and a spawn two months later still finds whatever machine the slot has, because the alias resolves it.

A provider without a public address would use the same indirection, with the alias's command reading as a tunnel or a jump host or a `kubectl exec`. Everything above the alias works unchanged.

## Numbers that decide every termination

Every termination follows from a small set of numbers, and they belong in one place, printed by `bellwether node list` and by `doctor`. A person must be able to read the boundary between "nothing has run for fourteen minutes and fifty-nine seconds" and "a child started one second ago" without reading code.

| Constant | Value | What it decides |
| --- | --- | --- |
| `QUIET_AFTER` | 15 min | How long a node may have run nothing before the reaper deletes it. The operator's number. |
| `RENEW_EVERY` | 60 s | How often the daemon refreshes `burst-busy-until` while a child there is live. |
| `LEASE_BUDGET` | 45 min | How far ahead a refresh sets `burst-busy-until`. |
| `HARD_CAP` | 8 h | From `burst-created`, and nothing extends it. |
| `HOLD_GRACE` | 2 h | How long a refusal for unsaved work postpones the deletion of a node. Clamped by `HARD_CAP`. |
| `ENFORCER_EVERY` | 60 s | The independent reaper's period. |

The reaper deletes a node when all four of these hold:

```text
now >= burst-quiet-after      has anything run here lately
now >= burst-busy-until       is something still running
now >= burst-hold             does a person still need to rescue work
now >= burst-created + HARD_CAP
```

Four conjuncts, and not the earliest of the same four numbers. Taking the minimum would delete a node whose child has gone fifteen minutes without reporting. That child is the exact one `LEASE_BUDGET` exists to protect: a long build, or a model deep in thought. Each conjunct checks a different thing, and the node goes when every one of them permits it.

An idle node leaves `busy-until` in the past and `quiet-after` fifteen minutes behind, so the two clocks agree at fifteen minutes.

`LEASE_BUDGET` covers the opposite case, and what it costs belongs on this page rather than in a footnote. A child may work for a long time without reporting anything. A fifteen-minute clock measures *idleness of the record* rather than idleness of the machine, and that clock would end such a child early. So the daemon holds `busy-until` forty-five minutes ahead for as long as any child is live.

That is also the price of a dead daemon, and the price is not fifteen minutes. If the laptop sleeps while a child is still live, the enforcer reads `busy-until` up to forty-five minutes in the future and cannot delete the machine before then.

A laptop that sleeps with nothing live costs fifteen minutes, because `quiet-after` is the only term still ahead and it is at most fifteen minutes ahead. Mid-burst sleep runs to three quarters of an hour, once, and the owner hears about it when the daemon comes back.

Renewal is monotone. Any daemon with a live child on the node may push `busy-until` forward, and none may push it back or shorten a deadline. When two daemons both have children there, the node keeps running and the bill keeps growing, and neither daemon can end the other's work. That choice is deliberate: a mistake toward cost is recoverable, and a mistake toward deletion is not.

## Foolproof means both guards must fail

Foolproof here means something specific: two independent guards must both fail before a node keeps running past its usefulness, and their failures must not depend on each other.

**The daemon's reaper.** It runs in the Bellwether daemon on the operator's machine, every minute. It reads the child records, the only place that knows what is running where.

When a node has seen no activity for `QUIET_AFTER`, it drains (it refuses new children there and waits for the live ones), tells the owner, and deletes. This guard is prompt, and it is the only one that can give a reason.

**The enforcer.** It runs on the always-on control plane, every minute, as a scheduled job. It lists the provider's servers tagged `burst=1`, and destroys each one for which the four conjuncts above hold. Its only input is the server list and the labels on each server, and it never consults the daemon. This guard is unconditional.

They fail differently. The daemon stops when the laptop sleeps, when the operator quits it, and when its disk fills. The enforcer stops when the control plane goes down. Either failure can happen without the other, and that independence is what makes counting to two worth anything.

Each guard alone is sufficient:

| Situation | Who deletes the node |
| --- | --- |
| Healthy | The daemon, at fifteen minutes, after telling the owner. |
| Laptop asleep since the node's creation | The enforcer, at fifteen minutes if nothing was live, or at the busy lease if a child was. |
| Control plane down for an hour | The daemon, at fifteen minutes. |
| Both down | Nobody, until one guard returns. The loss has a boundary, because the deadline is a *label on the server*, and any observer can act on it. |

The last row is the honest one, and it answers "what happens when both are down". The machine remains, and nobody deletes it. Its record of when it should have gone still sits on the machine itself, where a person who is not the daemon can read it. That person reads the deadline out of the labels with `bellwether node list`. A provider console shows the same labels, and so does a one-line call to the provider's API.

### No credential on the node

The obvious third guard is a timer on the node that deletes itself, and the design rejects it. Provider tokens are project-wide, so no token can delete one server and no other.

A token on a machine that runs agents hands a prompt-injected agent, or a compromised dependency in a build, the credential that can delete every server in the project, the control plane included. A third guard that widens the damage from one rented hour to the whole account is not a guard.

There is a safe version of that guard. Put a second independent observer on a different always-on machine, and give it its own token. That observer widens no exposure, so it is a deployment choice rather than a design one. The lease in the labels makes such an observer a loop and a delete, and the design works without it.

## The ledger

A provider's server list filtered by `burst=1` is the ledger of what exists. Bellwether's own copy is one record per slot, kept in its home. Neither is authoritative alone, and a disagreement between them is a signal rather than an error:

| Disagreement | Meaning | What happens |
| --- | --- | --- |
| A server with the label and no record | A create whose reply never arrived, or a record that someone deleted. | The enforcer deletes it at its lease. The daemon reports an orphan, because an unowned machine still bills. |
| A record with no server | Someone deleted the machine by hand, or a reap happened and nobody wrote its outcome down. | The daemon closes the record as `gone` on its next run and the owner hears once. Until then the row reads `gone?`, and the enforcer's log records the delete line. |
| A record and a server that disagree on a deadline | The record's own writes failed, or a renewal updated one and missed the other. | Deletion follows the **label**, because the deleting guard cannot read any other copy. The daemon reports the disagreement and repairs the record from the label. It never lowers a label to match a record: a record whose writes keep failing is the stale one, and trusting it would end a node with a live child on it. |

Reconciliation runs before any deletion, every time, so that the daemon checks `every node is accounted for` rather than assuming it. A node that exists with no record behind it is itself the failure this invariant names, and the provisioner writes that label at creation, which is what makes such a failure visible. The name-prefix list is what makes the same failure visible when the label itself is the thing that went wrong.

The intent goes first. Before it calls the provider, the daemon records a `creating` row with a client token. When the reply never comes back the row stays, and the daemon finds the machine later by listing the provider's servers for the token.

Trusting the label alone does not cover this case: the label arrives in the same request that creates the machine, and the row does not. Without that row, a create whose reply never arrives leaves a machine that nothing reconciles until its lease runs out.

## The owner hears before and after

The owner hears twice, and the first message is a question that still has an answer.

**Before.** When a node has seen no activity for half of `QUIET_AFTER`, the owner gets one line. That line gives the slot, the last thing that ran there, when the node goes, and the command that keeps it. Silence counts as consent. Its price comes in the provider's own billing unit, so the answer becomes a decision about money rather than about a feeling.

**After.** When the node goes, the owner hears which slot it was, how long it lasted, what ran there, and what the provider will charge, which counts whole hours of life and not minutes of work. That message comes from the daemon.

If the daemon stopped between the delete and the message, the enforcer's log has the delete line, and `bellwether node list` shows the row as `gone?` until the daemon next runs. A message is never the only copy of what happened.

`keep` pushes `burst-quiet-after` and `burst-hold` forward and never touches `HARD_CAP`. The node record notes the extension with who asked and for how long.

An extension that could pass the hard cap would be a way to forget a machine.

## Billing counts whole hours

The provider bills whole hours.

A machine created at 10:50 and deleted at 11:20 draws a bill for two hours rather than for thirty minutes. Whether the reap comes at fifteen idle minutes or at forty-five, it lands inside the hour that the provider has already billed. The saving falls on the next hour, and on the re-burst. Keep a machine past the top of the hour and it begins a new hour, and a machine deleted before then never begins one.

So a fleet that reaps at fifteen minutes guarantees that an idle machine never starts an hour of its own, and it pays a fresh minimum hour for every burst that arrives more than fifteen minutes after the last one ended.

That trade belongs to the operator. `QUIET_AFTER` is one constant, and forty-five would reuse a warm node across a lunch break for the same money as deleting it. Fifteen is the default because the failure that matters here is a forgotten machine. A wasted minute is the cheaper mistake.

## Agent needs on a rented node

A burst node differs from a machine in the fleet in a few ways that matter to the agent on it.

- **Nothing that lasts past the hour.** A provider key, a git credential, a model token: all of them arrive through the launch, and the launch must scope each one to what a rented hour needs. A key written into the node's disk leaves with a machine that someone else may later rent.
- **A fresh clone.** There is no home directory from last time. A child here starts work, and it does not continue a conversation that ran elsewhere, unless `agent_teleport` copies the session, which is what that tool is for.
- **A push before the reap.** The retire proofs already refuse to remove a worktree with uncommitted changes, an unpushed commit or a stash. The reaper runs the same proofs before it deletes a node, and it refuses a node that fails them: it reports the node, and the owner hears what is uncommitted. Losing an hour of agent work to save two cents is not a trade the design makes.
- **A route, or a bare harness.** Routes live in `~/.config/bellwether/routes.json` on this machine, and `agent_move` refuses a child on a route because the other machine has no such file. The burst node brings its own routes file, so a child there may take a route, and a child that moves onto the node leaves its route behind first.

A node that fails the retire proofs keeps running, and the daemon says why. The enforcer reads only labels, so a refusal has to become one. The daemon writes `burst-hold` on the machine and tells the owner what is uncommitted.

The enforcer lets a hold stand only until the hard cap. Beyond that point no extension exists, so unsaved work buys eight hours at most, which is one evening's rent, and the owner hears twice inside it. An unbounded hold would rebuild the forgotten machine that this page exists to prevent.

## Decisions left open

- **Whether anyone builds any of it.** The provider-side facts come from reading the account. Nobody created anything, nobody deleted anything, and no cluster setting changed.
- **Which provider shapes anyone allows.** The useful provider sizes differ by a fifth of a cent an hour. Whoever watches the bill makes that choice.
- **Whether the ssh port remains open to every address**, which matches the account's posture today and which nothing here changes.
- **Whether a third observer exists**, which the lease in the labels makes cheap, and which the design leaves optional.

## Corrections the model forced

The first version of this page produced `model/Burst.tla`, and the model corrected it. Each change below came from a configuration that reached a state the page claimed was impossible.

- **The delete rule is four conjuncts, not one minimum.** The minimum kills a node whose child has gone `QUIET_AFTER` without reporting, which is the case `LEASE_BUDGET` exists for.
- **The daemon writes the record before the create, with a client token**, because the label is atomic with existence and the record is not.
- **No process lowers a label to match a record.** The earlier-deadline rule looked conservative, and it destroys work: a record whose writes keep failing is the stale copy, and obeying it ends a node with a live child on it.
- **The enforcer's repeated delete is not a hazard**, so the design keeps `destroy` idempotent and asks nothing more of it. What closes a row is the provider's state, not the enforcer's answer.
- **A row closes when the daemon runs, and not before.** The enforcer does not write records, so the row reads `gone?` between a delete and the daemon's next pass.
- **A hold needs a length.** `HOLD_GRACE` is that number, and the cap clamps it.

The verdict table, with the configuration behind each row, is in [`model/Burst.md`](../model/Burst.md).
