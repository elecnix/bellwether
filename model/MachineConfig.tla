---- MODULE MachineConfig ----
\* The herdr session a machine's daemon watches, in `machine.json` (issue
\* #504). Two processes write the file: `bellwether machine herdr`, which a
\* person runs, and a seeding process, which is a starting daemon or a client
\* that hands a daemon over. Each starter may come with a different
\* environment, and so with a different session to seed. Both writers read a
\* copy under the lock `channel-config.ts` keeps, then write the whole file
\* through a rename. A seed writes only when its copy has no `herdr` key.
\*
\* The questions are whether a seed can replace a person's choice, and whether
\* two starters with different environments can leave the daemon watching two
\* different sessions in turn. Each is a bug one flag below turns on:
\*
\*   Unlocked        a seed that does not take the lock
\*   SeedOverwrites  a seed that writes whatever its copy says
EXTENDS Naturals

CONSTANTS Sessions,   \* the herdr sessions on the machine, such as "default" and "hosttest"
          Starters,   \* the starters, each with a session in its environment
          Unlocked, SeedOverwrites

ASSUME Starters \subseteq Sessions

None == "none"
Nobody == "nobody"
Writers == Starters \cup {"command"}

VARIABLES
  file,      \* [by |-> "none" | "seed" | "person", s |-> the session, or None]
  person,    \* the session a person last wrote, or None once they removed the file
  firstSeed, \* the session the first seed after an empty file wrote, or None
  holder,    \* who holds the lock, or Nobody
  view,      \* Writers -> the copy of file each writer read
  phase,     \* Writers -> "idle" or "read"
  watch      \* the session the daemon reads from the file at its last call, or None

vars == <<file, person, firstSeed, holder, view, phase, watch>>

Empty == [by |-> "none", s |-> None]

Init ==
  /\ file = Empty
  /\ person = None
  /\ firstSeed = None
  /\ holder = Nobody
  /\ view = [w \in Writers |-> Empty]
  /\ phase = [w \in Writers |-> "idle"]
  /\ watch = None

\* A writer reads the file. A seed with Unlocked on reads without the lock.
Take(w) ==
  /\ phase[w] = "idle"
  /\ IF w \in Starters /\ Unlocked THEN UNCHANGED holder ELSE (holder = Nobody /\ holder' = w)
  /\ view' = [view EXCEPT ![w] = file]
  /\ phase' = [phase EXCEPT ![w] = "read"]
  /\ UNCHANGED <<file, person, firstSeed, watch>>

Release(w) == IF holder = w THEN holder' = Nobody ELSE UNCHANGED holder

\* A starter seeds the session its environment names, when its copy has none.
Seed(w) ==
  /\ w \in Starters
  /\ phase[w] = "read"
  /\ IF SeedOverwrites \/ view[w].by = "none"
       THEN /\ file' = [by |-> "seed", s |-> w]
            /\ firstSeed' = IF file.by = "none" THEN w ELSE firstSeed
       ELSE UNCHANGED <<file, firstSeed>>
  /\ Release(w)
  /\ phase' = [phase EXCEPT ![w] = "idle"]
  /\ UNCHANGED <<person, view, watch>>

\* `bellwether machine herdr --session s`.
Command(s) ==
  /\ phase["command"] = "read"
  /\ file' = [by |-> "person", s |-> s]
  /\ person' = s
  /\ Release("command")
  /\ phase' = [phase EXCEPT !["command"] = "idle"]
  /\ UNCHANGED <<firstSeed, view, watch>>

\* A person removes the file, and the next start may seed it again.
Remove ==
  /\ holder = Nobody
  /\ file' = Empty
  /\ person' = None
  /\ firstSeed' = None
  /\ UNCHANGED <<holder, view, phase, watch>>

\* The daemon reads the file at each call that needs herdr, and keeps what it
\* watched when the file names nothing.
Call ==
  /\ watch' = IF file.by = "none" THEN watch ELSE file.s
  /\ UNCHANGED <<file, person, firstSeed, holder, view, phase>>

Next ==
  \/ \E w \in Writers : Take(w)
  \/ \E w \in Starters : Seed(w)
  \/ \E s \in Sessions : Command(s)
  \/ Remove
  \/ Call

Spec == Init /\ [][Next]_vars

\* A person's choice stays until a person changes or removes it.
PersonWins == person /= None => file = [by |-> "person", s |-> person]

\* Every seed after the first leaves the first one's session: two starters with
\* different environments give the daemon one session.
OneSeed == file.by = "seed" => file.s = firstSeed
====
