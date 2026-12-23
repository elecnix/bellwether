---- MODULE RestartHello ----
\* When a restart counts as done. The daemon's act starts a new harness on the
\* session and waits for that session's adapter to say hello, which may come
\* while the act still runs, or after its bound has passed, as when the harness
\* stops on a question nobody answers for a while. restartedAt is written only
\* after the hello. A session that connects also arms the requests on its record,
\* which ends one a stopped daemon left acted, and must leave alone an act this
\* daemon still runs. The daemon may stop at any step, which ends its acts.
\*
\* What the spec judges:
\*   AnsweredHeard   restartedAt is written only after the new session's hello
\*   LiveNeverLost   an act is recorded as lost only after its daemon stopped
\*   HelloCounts     a hello that came while the act ran is never ignored
\*
\* Three ways to get it wrong are constants, so a configuration turns each on
\* alone:
\*   AnswerOnStart   the record says restarted once the harness has started
\*   LiveIsLost      arming records any acted request as lost
\*   WaitAfterStart  the wait for the hello begins after the harness started

CONSTANTS AnswerOnStart,
          LiveIsLost,
          WaitAfterStart

VARIABLES
  rec,      \* the request: "waiting", "acted", "answered", "unconnected" or "lost"
  harness,  \* "old", "new" once the act has started it
  hello,    \* the new session has said hello
  waiter,   \* "none", "waiting" for the hello, or "heard"
  live,     \* the daemon that took the act still runs it
  died      \* that daemon stopped mid-act

vars == <<rec, harness, hello, waiter, live, died>>

Init == /\ rec = "waiting"
        /\ harness = "old"
        /\ hello = FALSE
        /\ waiter = "none"
        /\ live = FALSE
        /\ died = FALSE

Take == /\ rec = "waiting"
        /\ rec' = "acted"
        /\ live' = TRUE
        /\ waiter' = IF WaitAfterStart THEN "none" ELSE "waiting"
        /\ UNCHANGED <<harness, hello, died>>

Start == /\ live
         /\ harness = "old"
         /\ harness' = "new"
         /\ rec' = IF AnswerOnStart THEN "answered" ELSE rec
         /\ UNCHANGED <<hello, waiter, live, died>>

\* The new session's adapter says hello, at any time once its harness runs. A
\* waiting act hears it, and a request that gave up on it is done now.
Hello == /\ harness = "new"
         /\ ~hello
         /\ hello' = TRUE
         /\ waiter' = IF waiter = "waiting" THEN "heard" ELSE waiter
         /\ rec' = IF rec = "unconnected" THEN "answered" ELSE rec
         /\ UNCHANGED <<harness, live, died>>

\* The wait that starts late misses a hello that already came.
LateWait == /\ WaitAfterStart
            /\ live
            /\ harness = "new"
            /\ waiter = "none"
            /\ waiter' = "waiting"
            /\ UNCHANGED <<rec, harness, hello, live, died>>

ActAnswers == /\ live
              /\ waiter = "heard"
              /\ rec' = "answered"
              /\ live' = FALSE
              /\ UNCHANGED <<harness, hello, waiter, died>>

\* The bound passes with no hello heard.
ActGivesUp == /\ live
              /\ harness = "new"
              /\ waiter = "waiting"
              /\ rec' = IF AnswerOnStart THEN rec ELSE "unconnected"
              /\ live' = FALSE
              /\ UNCHANGED <<harness, hello, waiter, died>>

\* A session connects and arms what its record holds.
Arm == /\ rec = "acted"
       /\ (~live \/ LiveIsLost)
       /\ rec' = "lost"
       /\ UNCHANGED <<harness, hello, waiter, live, died>>

DaemonStops == /\ live
               /\ live' = FALSE
               /\ died' = TRUE
               /\ waiter' = "none"
               /\ UNCHANGED <<rec, harness, hello>>

Next == Take \/ Start \/ Hello \/ LateWait \/ ActAnswers \/ ActGivesUp \/ Arm \/ DaemonStops
Spec == Init /\ [][Next]_vars

AnsweredHeard == rec = "answered" => hello
LiveNeverLost == rec = "lost" => died
\* A hello that came while this daemon's act ran ends with the restart done.
HelloCounts == (rec = "unconnected") => ~hello
====
