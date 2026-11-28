---- MODULE Load ----
\* What a parent knows about how busy a machine is, and what it may rest on
\* that. Written with docs/load.md before any code that stores a reading.
\* Invariants 25 to 28 of the fleet brief.
\*
\* A reading belongs to a machine, not to a child: two children on one machine
\* share it, and the parent keeps one per machine on its own record. It holds
\* the band of each signal the machine read, the memory it has and has
\* available, and its power source. The machine produces it by sampling itself,
\* and it reaches the parent by one of three routes, which this spec does not
\* distinguish because they fill the same record and differ only in what they
\* cost:
\*   - the parent's own machine reads itself, for nothing;
\*   - a machine that runs a child of this parent is asked over the relay link
\*     it already holds, and its bridge samples on the spot;
\*   - a machine with no link is woken by one ssh, which is the only route to a
\*     machine a placement decision is about.
\*
\* The state is deliberately poor: the parent's record, when it last told the
\* parent a band, and the readings one decision compared. Four ways to get it
\* wrong are constants, so a configuration can turn each on alone:
\*   IgnoresAge           a decision compares readings without checking their age
\*   SamplesUnread        a sampler reports a value for a signal it cannot read,
\*                        as a container's /proc reports the NAS's load
\*   IgnoresPower         a decision orders machines by band alone, so a laptop on
\*                        battery outranks a desktop on mains
\*   RepeatsWithinWindow  the parent is told again inside the window, so a
\*                        machine at a band boundary produces a line per tick
EXTENDS Naturals, FiniteSets

CONSTANTS Hosts,      \* the machines a parent may put a child on
          Signals,    \* the quantities a band summarises, such as "load"
          Bands,      \* "normal", "elevated", "high"
          PowerValues,\* "ac", "battery", "unknown": unknown is treated as battery
          NoRecord,   \* the parent holds no reading for this machine
          NoValue,    \* the machine has no value for this signal
          NoChoice,   \* no decision has run
          NoAnnounce, \* the parent has never been told a band for this machine
          NoGap,      \* only one line has gone out, so there is no gap to check
          MaxTime,
          Freshness,  \* the oldest reading a decision may compare
          Window,     \* the shortest gap between two lines about one machine
          Blind,      \* the machines that cannot read the signals of this run, such as
                      \* a container whose /proc describes its host, or a MacBook whose
                      \* free pages are not available memory
          IgnoresAge,
          SamplesUnread,
          IgnoresPower,
          RepeatsWithinWindow

Values == Bands \cup {NoValue}
Reading == [at : Nat, value : [Signals -> Values], power : PowerValues]
Records == {NoRecord} \cup Reading
Told == [at : Nat, gap : Nat]

VARIABLES
  now,       \* the parent's clock, in ticks
  record,    \* record[h]: the reading the parent holds, with the time it was taken
  told,      \* told[h]: when the parent was last told a band for h, and the gap
             \* before that line, so a window can be checked without a history
  consulted, \* the machines one decision compared
  ages,      \* ages[h]: how old h's reading was when that decision compared it
  chosen,    \* the machine that decision preferred, or NoChoice
  chosenPower,\* that machine's power source when the decision compared it
  mainsSeen  \* whether any machine the decision compared was on mains

vars == <<now, record, told, consulted, ages, chosen, chosenPower, mainsSeen>>

\* Ordered from quietest to noisiest. In a band, absence is nothing: a signal the
\* machine did not read neither lifts nor lowers the machine's own band.
Rank(v) == IF v = NoValue THEN 0
          ELSE IF v = "normal" THEN 1
          ELSE IF v = "elevated" THEN 2
          ELSE 3

\* For ordering machines, a machine with no band is worse than any band. A
\* parent that probes its candidates has a reading for each, so no band means
\* the probe failed, and an unreachable machine is never the better bet.
Order(v) == IF v = NoValue THEN 4 ELSE Rank(v)

Ranks(h) == {Rank(record[h].value[s]) : s \in Signals}

\* The worst band of the signals this machine read, or NoValue when it read none.
\* A machine with no reading is never "normal": it has no band at all.
BandOf(h) ==
  LET r == Ranks(h) IN
  IF 3 \in r THEN "high"
  ELSE IF 2 \in r THEN "elevated"
  ELSE IF 1 \in r THEN "normal"
  ELSE NoValue

IsMains(h) == record[h].power = "ac"

\* Whether c is at least as good a place as o. A machine on mains beats one on
\* battery or with no reading of its power, whatever their bands, because a long
\* job on battery spends a charge the fleet cannot see. Two machines of the same
\* power are ordered by band.
AtLeastAsGood(c, o) ==
  IF ~IgnoresPower /\ IsMains(c) /\ ~IsMains(o) THEN TRUE
  ELSE IF ~IgnoresPower /\ ~IsMains(c) /\ IsMains(o) THEN FALSE
  ELSE Order(BandOf(c)) <= Order(BandOf(o))

Init == /\ now = 0
        /\ record = [h \in Hosts |-> NoRecord]
        /\ told = [h \in Hosts |-> [at |-> NoAnnounce, gap |-> NoGap]]
        /\ consulted = {}
        /\ ages = [h \in Hosts |-> 0]
        /\ chosen = NoChoice
        /\ chosenPower = "unknown"
        /\ mainsSeen = FALSE

\* Time passes on the parent. Nothing is read, and no line goes out.
Tick == /\ now < MaxTime
        /\ now' = now + 1
        /\ UNCHANGED <<record, told, consulted, ages, chosen, chosenPower, mainsSeen>>

\* A machine samples itself and the reading reaches the parent: its own machine
\* for nothing, a linked machine in one round trip, an unlinked one for one ssh.
\* A signal it cannot read comes back NoValue, unless the sampler reports one
\* anyway, which is the container reading its host's /proc. Power is sampled the
\* same way and may come back unknown, which the ordering treats as battery.
Read(h) ==
  \E v \in [Signals -> Values], p \in PowerValues :
    /\ SamplesUnread \/ (h \in Blind => \A s \in Signals : v[s] = NoValue)
    /\ record' = [record EXCEPT ![h] = [at |-> now, value |-> v, power |-> p]]
    /\ UNCHANGED <<now, told, consulted, ages, chosen, chosenPower, mainsSeen>>

\* The parent decides where to put a child, comparing the machines it holds a
\* reading for. It records which machines it compared, how old each reading was
\* at that moment, and which one it preferred. The choice is the best under
\* AtLeastAsGood, so a comparison that ignores either age or power is visible in
\* the state rather than hidden in the code.
Decide ==
  \E cs \in SUBSET Hosts :
    /\ cs # {}
    /\ \A h \in cs : record[h] # NoRecord
    /\ \/ IgnoresAge
       \/ \A h \in cs : now - record[h].at <= Freshness
    /\ \E c \in cs :
         /\ \A o \in cs : AtLeastAsGood(c, o)
         /\ chosen' = c
         /\ chosenPower' = record[c].power
    /\ consulted' = cs
    /\ ages' = [h \in Hosts |-> IF h \in cs THEN now - record[h].at ELSE ages[h]]
    /\ mainsSeen' = \E h \in cs : IsMains(h)
    /\ UNCHANGED <<now, record, told>>

\* The parent is told one band for one machine. A line goes at most once per
\* window, so a machine sitting on a threshold does not produce a line per tick.
\* Silence means nothing: a machine with no band is never announced as normal.
Announce(h) ==
  /\ record[h] # NoRecord
  /\ BandOf(h) # NoValue
  /\ LET old == told[h] IN
       /\ IF old.at = NoAnnounce \/ RepeatsWithinWindow THEN TRUE
          ELSE now - old.at >= Window
       /\ told' = [told EXCEPT ![h] = [at |-> now,
                     gap |-> IF old.at = NoAnnounce THEN NoGap ELSE now - old.at]]
  /\ UNCHANGED <<now, record, consulted, ages, chosen, chosenPower, mainsSeen>>

Next == \/ Tick
        \/ \E h \in Hosts : Read(h)
        \/ Decide
        \/ \E h \in Hosts : Announce(h)

Spec == Init /\ [][Next]_vars

\* A decision that compares readings compares only readings no older than
\* Freshness. Without the age check, a machine that was quiet ten minutes ago
\* outranks one that is busy now, and the parent prefers the wrong machine.
NoStaleDecision == \A h \in consulted : ages[h] <= Freshness

\* The parent's record holds no band, and no announcement carries one, for a
\* machine that cannot read what it reported. A container's /proc and a
\* MacBook's free pages leave a gap that is never filled with "normal".
MeasuredOnly ==
  \A h \in Blind :
    record[h] # NoRecord => \A s \in Signals : record[h].value[s] = NoValue

\* A machine on battery, or one whose power the parent could not read, is never
\* preferred over a machine on mains that the same decision compared. A caller
\* that names a battery machine still gets it; the order never chooses one.
PowerLast ==
  chosen # NoChoice /\ chosenPower # "ac" => ~mainsSeen

\* Two lines about one machine are at least Window apart.
OneLinePerWindow == \A h \in Hosts : told[h].gap = NoGap \/ told[h].gap >= Window

====
