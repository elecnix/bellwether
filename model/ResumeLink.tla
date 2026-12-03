---- MODULE ResumeLink ----
\* Where a resume on request lands (issue #596). A plugin asks the daemon to
\* bring a session back, and the session comes back as a child of whatever
\* holds it now: its parent, the adopter that parent's retirement named, a
\* freed session at its peer address, or a root. It never becomes a child of
\* the plugin. A request whose `by` is `person` may bring back a freed session
\* or one whose adopter is gone; any other plugin's request is refused there.
\* A session that runs as a consultation is never resumed beside it.
\*
\* The interleaving that matters is a retirement between the read of the link
\* and the act: the service reads the record's link, rebuilds a worktree, and
\* only then starts the session. Meanwhile the parent can retire and hand its
\* children on. The service reads the link again with nothing left to await
\* before the act, which is the read `Act` does here. `StaleLink` acts on the
\* link the request first read, and `IgnoreBy` treats every request as a
\* person's. `NoConsultCheck` skips the consultation check.
EXTENDS Naturals

CONSTANTS HadParent, StaleLink, IgnoreBy, NoConsultCheck

\* parent: live, or retired with its children handed to the adopter or freed.
\* adopter: whether the adopter's record is still on this machine.
\* request: none, or a request in flight from a person or a plugin, with the
\*   link it read when it arrived.
\* holder: where the session runs now: off, parent, adopter, freed, root.
\* by: who asked for the resume that put it there.
\* landed: where that resume put it, which a later retirement does not change.
\* copies: harness copies of the session that run now: a resume and a consultation each start one.
VARIABLES parent, adopter, request, seen, holder, by, landed, copies

vars == <<parent, adopter, request, seen, holder, by, landed, copies>>

Links == {"parent", "adopter", "adopterGone", "freed", "none"}

\* What the record says now.
LinkNow ==
  IF ~HadParent THEN "none"
  ELSE IF parent = "live" THEN "parent"
  ELSE IF parent = "freed" THEN "freed"
  ELSE IF adopter THEN "adopter" ELSE "adopterGone"

\* resumeLanding in src/core/authority.ts.
Landing(link, asker) ==
  LET person == asker = "person" \/ IgnoreBy IN
  CASE link = "parent" -> "parent"
    [] link = "adopter" -> "adopter"
    [] link = "adopterGone" -> IF person THEN "root" ELSE "refused"
    [] link = "freed" -> IF person THEN "freed" ELSE "refused"
    [] link = "none" -> "root"

Init ==
  /\ parent = "live" /\ adopter = TRUE
  /\ request = "none" /\ seen = "none"
  /\ holder = "off" /\ by = "none" /\ landed = "off" /\ copies = 0

\* A plugin asks, and the service reads the link as the request arrives.
Ask(asker) ==
  /\ request = "none" /\ holder = "off"
  /\ request' = asker /\ seen' = LinkNow
  /\ UNCHANGED <<parent, adopter, holder, by, landed, copies>>

\* The parent retires and names what becomes of its children. A child it
\* holds now moves with them: to the adopter, or out as a freed session.
Retire(how) ==
  /\ HadParent /\ parent = "live"
  /\ parent' = how
  /\ holder' = IF holder = "parent" THEN (IF how = "adopted" THEN "adopter" ELSE "freed") ELSE holder
  /\ UNCHANGED <<adopter, request, seen, by, landed, copies>>

\* The adopter's record goes, which happens only once it holds no live child of this session.
DropAdopter ==
  /\ parent = "adopted" /\ adopter /\ holder # "adopter"
  /\ adopter' = FALSE
  /\ UNCHANGED <<parent, request, seen, holder, by, landed, copies>>

\* A person consults the session, which starts a harness copy that reports to nobody.
Consult ==
  /\ copies = 0
  /\ copies' = 1
  /\ UNCHANGED <<parent, adopter, request, seen, holder, by, landed>>

EndConsult ==
  /\ copies = 1 /\ holder = "off"
  /\ copies' = 0
  /\ UNCHANGED <<parent, adopter, request, seen, holder, by, landed>>

\* The service acts: it refuses beside a running copy, or lands where the link says.
Act ==
  /\ request # "none"
  /\ LET link == IF StaleLink THEN seen ELSE LinkNow
         where == Landing(link, request) IN
       IF (copies > 0 /\ ~NoConsultCheck) \/ where = "refused"
       THEN /\ request' = "none" /\ seen' = "none"
            /\ UNCHANGED <<parent, adopter, holder, by, landed, copies>>
       ELSE /\ holder' = where /\ landed' = where /\ by' = request /\ copies' = copies + 1
            /\ request' = "none" /\ seen' = "none"
            /\ UNCHANGED <<parent, adopter>>

\* The resumed session exits again.
Exit ==
  /\ holder # "off"
  /\ holder' = "off" /\ by' = "none" /\ landed' = "off" /\ copies' = copies - 1
  /\ UNCHANGED <<parent, adopter, request, seen>>

Next ==
  \/ Ask("person") \/ Ask("plugin")
  \/ Retire("adopted") \/ Retire("freed")
  \/ DropAdopter \/ Consult \/ EndConsult \/ Act \/ Exit

Spec == Init /\ [][Next]_vars

\* The session never comes back under a parent that has retired.
NoRetiredHolder == holder = "parent" => parent = "live"

\* A resume put a session out as a freed session, or as a root when it had a
\* parent, only on a person's request. A retirement that frees a child some
\* other resume brought back is the retirement's act, not the resume's.
LooseOnlyForPerson == (landed = "freed" \/ (landed = "root" /\ HadParent)) => by = "person"

\* One transcript runs in at most one harness: never a resume beside a consultation.
OneCopy == copies <= 1

\* Never a child of the plugin: a holder is always a session or none.
NeverThePlugin == holder \in {"off", "parent", "adopter", "freed", "root"}

====
