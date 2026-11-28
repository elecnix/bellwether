# Load, and the decisions that rest on it

A parent picks a machine for a child from a list of names. It learns whether herdr answers there, and the name of each saved machine. It learns nothing about how busy that machine is, or where its power comes from. So a parent that starts six children on one machine and none on another does so blind, and a parent that starts a long test suite on a laptop on battery doesn't know it is spending a charge.

This page defines a load band and says where a parent gets one without paying for it. It ends with the decisions that may rest on one.

## The fleet today

The measurements below come from 2026-11-28, and they shape every choice on this page.

- **No API reports a machine's load.** herdr's schema has 112 methods and events, and no field in any of them describes a resource. `herdr api snapshot` reports layout and agent status. `herdr machine status` reports `reachable`, and takes 3.0 s for five machines.
- **A load figure costs one ssh.** The survey timed one round trip per machine: 0.17 s to the NAS, 0.27 s to the container on it, 0.28 s to hawthorne, 0.30 s to the MacBook, 0.68 s to sable and 1.51 s to ci-master. Probes started at once slowed sable to 0.72 s and ci-master to 1.86 s, so a probe is neither free to repeat nor free to run in a crowd.
- **One thing on the fleet measures load already**, the `pi-load-aware-steer` extension. It samples load, memory, swap and I/O pressure at `before_agent_start` and `turn_end`. It sends at most one message per 300 s, and delivers that message into one session. It doesn't write a file, open a socket or make a network call, so nothing else can read what it knows.

Bellwether won't depend on that extension. Its audience is one session, and Bellwether needs a reading for a machine, from whichever side holds the link. A daemon that reads `/proc` itself doesn't need pi or the extension, and that sampler is smaller than the code it would take to negotiate with it.

## A reading and a band

A **reading** records what one machine reported at one moment. It holds the 1-minute load average and the logical processor count. It also holds the memory installed, the memory available and the swap in use, along with the share of wall time some task waited on I/O, and the power source. A reading states a time and a basis as well, since a number without either is a rumour.

A **band** labels a range of one signal, from quietest to noisiest: `normal`, `elevated`, `high`. A machine's band is the worst band among the signals that machine read.

A signal the machine can't read has no band, and the machine's band leaves it out rather than counting it as `normal`.

The band divides load by the machine's logical processors, because the fleet's machines don't have the same number of them. One machine has 12, another has 16, and the Pentium has 4.

A load of 4 on the Pentium means every core is busy. The same 4 on the 16-core machine means a quarter of them are. Dividing makes one band mean the same thing on both.

| Signal | Reading | `normal` | `elevated` | `high` |
| --- | --- | --- | --- | --- |
| Load | 1-minute load ÷ logical processors | below 1.00 | 1.00 to 1.49 | 1.50 and above |
| Memory | (total − available) ÷ total | below 80% | 80% to 94% | 95% and above |
| Swap | used ÷ total | below 50% | 50% to 74% | 75% and above |
| I/O | `/proc/pressure/io`, `some` over 10 s | below 20% | 20% to 39% | 40% and above |

In words, so that a person can check a reading by hand:

- **Load `normal`**: fewer runnable threads than processors, so a new child finds one free.
- **Load `elevated`**: one runnable thread per processor, so a new child shares with the work already there.
- **Load `high`**: half again as many runnable threads as processors, so a new child waits behind the others.
- **Memory `normal`**: at least a fifth of the memory is available for new work.
- **Memory `elevated`**: under a fifth is available.
- **Memory `high`**: under a twentieth is available, and the kernel is reclaiming to keep going.
- **Swap `elevated`**: half the swap is in use. Swap doesn't drain by itself once it fills.
- **Swap `high`**: three quarters are in use.
- **I/O `elevated`**: a fifth of the time, some task waited on the disk.
- **I/O `high`**: two fifths of the time.

Bellwether releases a band below its entry point, not at it. Load leaves `high` under 1.35 and `elevated` under 0.90. Memory leaves `high` under 90% and `elevated` under 75%. Swap leaves `high` under 70% and `elevated` under 45%. I/O leaves `high` under 35% and `elevated` under 15%. Without that gap, a machine sitting on a threshold changes band on every sample and produces a line per tick.

Bellwether sets the thresholds of each signal separately, and never scales them by one shared multiplier. The extension's single multiplier pair, 1 and 1.5, puts its memory `high` point at 0.8 × 1.5, which is 120% of installed memory. On this fleet a machine can read `elevated` for memory and never `high`, however little memory remains.

A band says what the machine is doing. It doesn't say whose work that is, whether the work matters, or whether the machine will still be busy in a minute. Load is a 1-minute average, so a machine that just finished a batch job still reads high for most of a minute.

## Memory size and power

Memory size is not load. A machine can be idle and still fail to host work that needs more memory than it has.

The band answers whether the machine has headroom now. Total and available memory in the reading answer whether the work fits at all. Both numbers come with every reading, and a placement order uses available memory as its last key, so that two machines in one band go in order of which has more room for a new child. An idle machine with 4 processors and 8 GiB sits in the same band as the idle MacBook with 18 processors and 128 GiB. That leaves a memory-hungry brief with no answer from the band. Available memory settles the order, largest first, so the MacBook comes first and a light brief there harms nothing.

Bellwether doesn't model how much memory a brief will need, so a parent with a memory-hungry job reads the two numbers itself.

Power isn't load either. A laptop on battery differs from the same laptop on mains, because a long job there spends a charge, and no other part of the fleet sees that cost. The reading has one more value, `ac`, `battery` or `unknown`, from `pmset -g batt` on macOS and from `/sys/class/power_supply/*/status` on Linux. A band stays a measurement and leaves power out of it.

Ordering uses power. A machine on mains goes before a machine on battery or with no reading of its power, whatever their bands.

When two machines have the same power, band comes first and available memory breaks the tie. Any machine whose power can't be read counts as battery, so an unreadable source costs it long jobs rather than spending a charge the fleet can't see. Naming a battery machine explicitly still starts a child there, because the order never prefers one. The reply says it runs on battery.

## The basis on each machine

One sampler runs on each machine, and the basis of that machine sets what it may report. Bases differ, so every reading states its own.

| Basis | What the sampler reads | Power | What the band covers |
| --- | --- | --- | --- |
| Host, Linux | `/proc/loadavg`, `MemAvailable` in `/proc/meminfo`, `/proc/pressure/io` | `/sys/class/power_supply/*/status`, absent on a desktop | The machine, all four signals. Kernel 3.10.108 on the NAS has no `MemAvailable` and no PSI, so it keeps two |
| Container | `/proc/loadavg` for the host's load, which the reading labels as the host's and leaves out of the band; `memory.usage_in_bytes` and `memory.limit_in_bytes` from its cgroup; `cpuacct.usage` as a delta | Its `/sys` may be read-only and answer neither, in which case `unknown` | Its own memory against the cap, and its own CPU use; no I/O band |
| Host, macOS | `os.loadavg()` | `pmset -g batt` | Load only; no memory band |
| None | Nothing | `unknown` | Nothing, and the reading says why |

Whatever takes a load reading takes the power source too, because one sampler on one machine does both. The routes below apply to power verbatim as well, and this page says it once.

**A container is not its host.** The survey measured what a container hides. Inside `anticosti-herdr`, `/proc/loadavg` and `/proc/meminfo` describe the NAS rather than the container, `/proc/pressure` doesn't exist on kernel 3.10.108, and `top` prints the NAS kernel's load beside the container's own 26 tasks.

A band from that `/proc` would move when the NAS is busy, and it would say nothing about the 2 GiB cap the child lives under. The survey reads the same two files this design reads, one cgroup pair for the container's memory and the host's load line labelled as the host's, from one ssh in 0.27 s.

So the container reads its memory against `memory.limit_in_bytes`, and it reads its own CPU use from `cpuacct.usage`. It reports the host's load with the word `host` beside it, outside the band. The sampler ignores `top`.

**No sysctl text on the MacBook.** `os.loadavg()` gives the load average without parsing, and the band divides it by the logical processor count. The sampler doesn't read memory at all.

Node's free-memory figure counts free pages, which leaves out inactive and purgeable pages that the kernel reclaims on demand. A MacBook with memory to spare would read near 95% used.

`sysctl` also prints under the machine's own locale: `sysctl -n vm.loadavg` answered `{ 2,64 2,98 2,99 }` and `vm.swapusage` answered `total = 0,00M` in the survey. A parser matching `[0-9.]+` reads that load as 2, and the swap figures fail outright, so the extension's live report there has no Swap line. `os.loadavg()` reads the same kernel value through a typed call, so the sampler takes the number without the locale.

A band that goes wrong on a machine with memory to spare is worse than a band that doesn't exist. So the MacBook's reading says `load only`, and a parent that reads a machine band from it reads a load band. The sampler skips swap for the same reason.

Power comes from `pmset -g batt`, which prints `Now drawing from 'AC Power'` or `'Battery Power'`. It looks for those two phrases and nothing else, and a line it can't classify yields `unknown`, which the order treats as battery.

This reading states the installed memory of that machine even though no band comes from it. The size tells a parent whether a brief fits, and the missing band means the parent doesn't know how much of that memory is free.

That machine's processor count includes efficiency cores, so the divisor overstates capacity. Its band is then a lower bound, since those performance cores feel more pressure than the divisor suggests. The sampler's docstring says so, and the reading keeps that divisor.

**A missing file is not a zero.** `/proc/pressure` is absent on the NAS and on its container, because kernel 3.10.108 predates PSI. A sampler that defaulted to 0 would report a machine free of I/O stalls when it cannot see them, so the I/O signal on that basis stays out of the reading.

The NAS also lacks `MemAvailable`, so `free` falls back to free plus cache and overstates what the kernel can reclaim. Its memory signal drops out the same way, and its reading says which two signals it kept.

**The gap.** A machine with no Bellwether command has no reading. A probe of it fails with `no bellwether command on this machine`, which is itself worth knowing. Every machine that can run a child of a parent does have the command, because starting a child on another machine runs `bellwether relay-register` there. sable and both anticosti machines have no extension, which doesn't matter here.

A machine that answers neither its `/proc` nor its `/sys`, as a read-only container may, still yields a reading: `unknown` power, no I/O band, and the memory of its cgroup. That is a thin reading, and it says so.

## Routes to a reading

Each route writes the same reading. They differ in what they cost and which machines they can reach.

The parent's own machine reads itself in microseconds, so a placement decision always has one fresh candidate.

- **A machine that runs a child of this parent** has a relay link already, one SSH connection kept open for reports. The parent asks over that link, and the bridge there samples on the spot. One round trip on a connection already open answers it, with no new ssh handshake and nothing asleep to wake, because a machine that runs a child is awake.
- **A machine that doesn't run a child of this parent** has no link. One ssh wakes it and takes 0.17 to 0.68 s, so it pays off only for a decision the parent is about to make.

A push isn't a fourth route. Pushing needs a link, so a push is the second route above. Such a machine pushes when the child has something to say, which for a quiet child can be hours. Nobody chose the age of a pushed band, so it works for a line in a conversation and not for a decision.

The survey finds one reading already written down. Where a pi child's session runs the extension, its last report is in that session's log, and Bellwether already reads a far child's transcript over the relay link. That entry serves only a pi child, so the design keeps its own sampler for Claude Code children and for machines with no child at all.

Here the guess that a rate-limited one-line notification is the primitive is half right. The line is right, and the rate limit is right. The reading is the primitive. A parent keeps a reading per machine, and it records when a probe took that reading. It refreshes that reading by whichever route is at hand, and it emits a line from it rarely.

Between samples the reading can be one second old, while the conversation hears about it once every five minutes.

So a push suits the line and not the decision. A decision needs the reading with its time and its basis, taken over a link the parent already has.

## The parent's answer for each band

A parent finds a reading in one of these states, and each has its own answer.

| State | What the parent may do |
| --- | --- |
| Fresh, `normal` | Place work here and say nothing. |
| Fresh, `elevated` | Place work here, and put one line in the reply. The spawn proceeds at once. |
| Fresh, `high` | Place work here, put the line in the reply, and name the candidates whose fresh readings are lower, when the caller named any. |
| Fresh, on battery | Place work here only when the caller named this machine, and put one line in the reply. A candidate list never chooses one. |
| Fresh, power `unknown` | The same as battery, because an unreadable source is not evidence of mains. |
| Older than the window | Show it with its time. Never order machines by it, and never quote its band as the machine's band now. |
| No reading | Say unknown, and sort it last. The daemon probes a candidate before it compares one, so no reading means the probe failed. An unreachable machine is not the better bet. When no candidate has a reading, the caller's order stands. |
| No band for one signal | The machine band covers the signals it read, and the line says which. A MacBook's `high` is a load band. |

A parent does five things differently from today, and each has its own answer.

**Warn a person.** Built. A spawn, a move or a teleport reply adds one line when the destination's fresh reading is above `normal`. `agent_list` gains a load column, `bellwether doctor` gains a line per machine, and the next event about a child may repeat a band that changed since the parent last heard one. None of this starts a turn, and none of it refuses anything.

**Prefer another machine.** Built, and narrowly. `agent_spawn` takes a list of candidate machines instead of one name. The daemon reads its own record and probes only the candidates with no fresh reading. It then orders them by three keys. Mains comes before battery or `unknown`, and machine band comes next. Available memory, largest first, breaks what remains, and the caller's order settles the rest.

A machine with no reading sorts last, and the reply gives the readings that set the order. A caller that names one machine skips the order entirely, so a short job can still choose an idle laptop on battery, with the line that says so. The next decision can reverse a preference, and a wrong one costs one spawn.

**Refuse to spawn above a band.** Not built, and deliberately. Load is a 1-minute average, so the reading trails the machine by up to a minute, and a cached reading trails it further.

The child is mostly idle besides: it waits on a model, and its heaviest work starts minutes after the spawn a band would have refused. A wrong refusal stops the parent's plan and forces a replan around a number that may already be false. One wrong spawn costs a child that runs a little slower on a machine the parent can move it from.

The one gate worth building is the one a caller asks for. `agent_spawn` may take `refuseAbove`. The daemon applies it only to a reading it took inside that same call, and never to a cached one. Then the gate reads a probe from that call, and the caller chose the refusal.

**Delay a move.** Bellwether hasn't built this one. A move's destination is usually a machine with no child of this parent, which is the machine with no reading. A delayed move also keeps the child's session lock and cuts its turn, so the wait costs the work rather than saving it. The move shows the destination's reading when it has one, and then proceeds.

**Automatic rebalancing**, a daemon that moves children off busy machines, has no build either. The reading has no per-process attribution, so Bellwether can't tell whose work creates the load. Moving a child is the operation that can leave a worktree behind. A fleet-wide average that trails by a minute would move children back and forth.

One refusal belongs to the daemon itself. It won't publish a band it didn't measure: never `normal` for a signal the basis can't read, and no machine band for a machine with no reading.

## Storage and the model

The parent record keeps one reading per machine under `machineLoad`, keyed by the host string a child record uses (`local` for the parent's machine). Each entry has `at`, `basis`, the processor count, the values and the band of each signal. A newer reading replaces the older one in place. Bellwether doesn't keep a history, because a band that is not current plays no part in a decision. Keeping three would invite reading the wrong one.

The reading belongs on the parent record rather than on a child record, because it describes a machine. Children on one machine share it, and a machine the parent has never spawned on can have one after a probe. A relay record keeps none, because the machine that has the reading can sample again at any time. A copy there would give a second answer to the same question.

Writing a reading on the parent record makes it a **mutation**, so `model/Load.tla` comes first, with the code that will follow. It checks four properties.

- **NoStaleDecision**: a decision compares only readings no older than the freshness window. It breaks when the comparison ignores the age, which is how a machine that was quiet ten minutes ago goes ahead of one that is busy now.
- **MeasuredOnly**: the record has no band for a signal the machine can't read, and no line claims one. It breaks when a sampler reports a value it didn't measure, which is how a container's `/proc` yields the NAS's load and a machine with no reading becomes `normal`.
- **PowerLast**: a decision never prefers a machine on battery over a machine on mains that it also compared. A machine whose power the parent couldn't read counts as a battery machine here. It breaks when the order ignores power and a battery machine at `normal` goes ahead of a desktop at `high`.
- **OneLinePerWindow**: two lines about one machine are at least a window apart. It breaks when a machine sitting on a threshold gets a line on every sample.

The freshness window is 60 s, and the line window is 300 s. Those two numbers differ on purpose. Sixty seconds is as long as a comparison may trust a reading of a 1-minute average. A parent may take an interruption once in five minutes. That interruption comes from a number that describes a machine, and not from the work that prompted it.

Power has no window of its own, because it belongs to the reading. It is as old as the reading, and a decision that re-reads for load re-reads the source too.

## The surfaces

- **Events.** A band that changed since the parent last heard one goes on the end of the next event about that child, as one sentence, and a machine that has moved off mains appears in the same sentence. It never creates an event of its own, so a load crossing can't start a turn or wake a parent with nothing else to do.
- **`agent_list`.** One column, `load`, with the machine band, the load per processor and the power source, or `unknown`.
- **`bellwether doctor`.** One line per machine the parent has a child on, or a reading for, with the basis and the time. A machine with no reading states why. Either herdr didn't answer there, or no Bellwether command exists there. A basis that can't read anything says that instead.
- **A new read-only tool, `machine_load`.** It takes machine labels and answers with the cached readings, including installed and available memory and the power source, plus the age of each. With `fresh`, it probes each machine the caller labels and refuses more than five in one call. It doesn't change anything.
- **`agent_spawn` with a candidate list.** The order above, once the reading and the tool have seen enough use to trust.

## Open questions

- **The MacBook's memory.** Load comes from there and memory doesn't. A native binding to `host_statistics64` would read it without parsing, and a native dependency in a published package costs every install.
- **The container's own saturation.** `cpuacct.usage` over an interval gives its own CPU use, and a container with a CPU quota can saturate while the host is quiet. Whether a quota-relative band belongs beside the memory band is open until a child runs under one.
- **Whether sable has a Bellwether command.** The survey didn't find an extension there, and that doesn't answer this. The first spawn there will, and `doctor` will say so.
- **A desktop's power source.** A machine with no battery has no `power_supply` entry, which differs from a laptop whose source the sampler couldn't read. Both read `unknown` today, and both count as battery. Calling a desktop on mains a battery machine costs it long jobs. Guessing mains spends a charge. The page takes the safe side until a desktop asks.

## The decision that belongs to the operator

Should a band, or a machine's power source, ever stop an action, or only order and inform one?

The recommendation is inform, and order. A band is a lagging label for one signal on one machine, and every action Bellwether takes on a machine is expensive or irreversible. Any refusal built on a reading a minute behind the machine costs more than it saves. Power is the signal whose error runs in one direction. A machine read on mains may sit on battery a second later, and that error is the expensive one.

So the order counts an unreadable source as battery, and never the reverse. Ordering a candidate list by power is safe, because a caller can still choose a machine. Any caller that wants a gate can still request one, and that gate reads a probe from the same call.

The other answer, an authoritative band that refuses a spawn above `high` by default, is buildable, and the model above says what the check must refuse. It would need the band to be a promise about the next minute, which a 1-minute average can't make.
