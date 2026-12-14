---- MODULE ChildList ----
\* The child list of a child that crosses to another machine (issue #817).
\*
\* The carry starts the child's session at the destination, then hands its own
\* registry over: the source writes relay records and releases its record, and
\* the destination takes it. ParentCrossing.tla states what the release and the
\* take do for each child on the list. This spec states how the hand-over sits
\* inside a carry that can fail, and inside a daemon that stops at any step.
\*
\* Three ways to get it wrong are constants, so a configuration turns each on
\* alone:
\*   TakeFirst          the destination takes the list before the source releases
\*   RecoverForgets     the next daemon finishes the crossing and leaves the list
\*   UndoKeepsReleased  an undone crossing leaves the source's record released

CONSTANTS TakeFirst, RecoverForgets, UndoKeepsReleased

VARIABLES
  src,      \* the source's record of the list: "live" or "released"
  dst,      \* the destination's record of it: "none" or "live"
  session,  \* the machine that runs the child: "src" or "dst"
  step,     \* how far the carry got, which its mark on the child record keeps
  daemon,   \* "up" or "down"
  old       \* the mark belongs to a daemon that stopped

vars == <<src, dst, session, step, daemon, old>>

Init == /\ src = "live" /\ dst = "none" /\ session = "src"
        /\ step = "begun" /\ daemon = "up" /\ old = FALSE

Mine == daemon = "up" /\ ~old

\* The child's session starts at the destination.
Launch == /\ Mine /\ step = "begun"
          /\ session' = "dst" /\ step' = "started"
          /\ UNCHANGED <<src, dst, daemon, old>>

Release == /\ Mine /\ step = "started" /\ src = "live"
           /\ src' = "released"
           /\ UNCHANGED <<dst, session, step, daemon, old>>

Take == /\ Mine /\ step = "started" /\ dst = "none"
        /\ (src = "released" \/ TakeFirst)
        /\ dst' = "live"
        /\ UNCHANGED <<src, session, step, daemon, old>>

Commit == /\ Mine /\ step = "started" /\ src = "released" /\ dst = "live"
          /\ step' = "done"
          /\ UNCHANGED <<src, dst, session, daemon, old>>

\* A step of the hand-over fails: the destination drops the list, the source
\* takes it back, and the child starts on the source again.
Fail == /\ Mine /\ step = "started"
        /\ dst' = "none" /\ src' = "live" /\ session' = "src" /\ step' = "done"
        /\ UNCHANGED <<daemon, old>>

Stop == /\ daemon = "up" /\ step # "done"
        /\ daemon' = "down" /\ old' = TRUE
        /\ UNCHANGED <<src, dst, session, step>>

Restart == /\ daemon = "down" /\ daemon' = "up"
           /\ UNCHANGED <<src, dst, session, step, old>>

\* The next daemon reads the mark. The session at the destination finishes the
\* crossing, and hands the list over again, which repeats nothing that was done.
Finish == /\ daemon = "up" /\ old /\ step # "done" /\ session = "dst"
          /\ IF RecoverForgets THEN UNCHANGED <<src, dst>>
             ELSE src' = "released" /\ dst' = "live"
          /\ step' = "done"
          /\ UNCHANGED <<session, daemon, old>>

\* The session is not at the destination: the crossing is undone, and the list
\* goes back with it.
Undo == /\ daemon = "up" /\ old /\ step # "done"
        /\ session' = "src" /\ step' = "done"
        /\ IF UndoKeepsReleased THEN UNCHANGED <<src, dst>>
           ELSE src' = "live" /\ dst' = "none"
        /\ UNCHANGED <<daemon, old>>

Next == Launch \/ Release \/ Take \/ Commit \/ Fail \/ Stop \/ Restart \/ Finish \/ Undo

Spec == Init /\ [][Next]_vars

\* One machine serves the list at a time.
NoTwoOwners == ~(src = "live" /\ dst = "live")

\* With the carry over, the machine that runs the child serves its list.
ServedWhereItRuns ==
  step = "done" =>
    /\ (session = "dst") = (dst = "live")
    /\ (session = "src") = (src = "live")
====
