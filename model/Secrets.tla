---- MODULE Secrets ----
\* One child's secret ledger across two adapter processes of its session: the
\* request, the grant its parent seals, the plaintext the adapter writes, and
\* the refusal a parent sends. Written with the change that closes issues #319
\* and #320, at origin/main 0bbca8e.
\*
\* Two facts are what this spec asks about. A sealed grant belongs to the one
\* adapter process whose key opens it: that process is the only one that can
\* write the plaintext and the only one that deletes it at the ceiling. And a
\* refusal made while no adapter was connected has nowhere to go the moment it
\* is made, so the record must keep it for the next connection.
\*
\* Turning EndingOnHello off is the code before #320: a new process says hello,
\* and the record keeps a grant nothing can open. Turning DropRefusal on is the
\* code before #319: the daemon writes the refusal and pushes it once.
EXTENDS Naturals

CONSTANTS EndingOnHello,    \* the record ends what the earlier process held when a new one says hello (#320)
          SweepOnStart,     \* a new process deletes the plaintext the earlier one wrote (#320)
          DropRefusal,      \* the old path: a refusal pushed once and dropped when no adapter is connected (#319)
          RepushAfterTold   \* the old path: a refusal handed over again after the session heard it (#319)

Procs == {"a1", "a2"}

VARIABLES
  live,        \* the adapter process connected now, or "none"
  newest,      \* the process the record last heard say hello, or "none"
  reqState,    \* "open", "granted", "declined", "ended"
  reqHolder,   \* the process that made the request's key
  grant,       \* "none", "sealed", "delivered", "opened", "ended"
  grantHolder, \* the process the value was sealed to, which alone can open it
  file,        \* a plaintext file exists on the child's machine
  refusal,     \* "none", "kept", "handed", "told"
  told         \* times the child's session was told the refusal

vars == <<live, newest, reqState, reqHolder, grant, grantHolder, file, refusal, told>>

Init == /\ live = "none" /\ newest = "none"
        /\ reqState = "open" /\ reqHolder = "a1"
        /\ grant = "none" /\ grantHolder = "none"
        /\ file = FALSE
        /\ refusal = "none" /\ told = 0

\* A process says hello. A process the record has not heard from before ends
\* what the earlier one held: its key went with it, so no request it made can
\* be answered, no value it was handed can open, and the file it wrote is
\* deleted here as the new process starts.
Hello(a) ==
  LET ends == EndingOnHello /\ newest /= "none" /\ newest /= a
      endsRequest == ends /\ reqState = "open" /\ reqHolder /= a
      endsGrant == ends /\ grant \in {"delivered", "opened"} /\ grantHolder /= a IN
  /\ live /= a
  /\ live' = a
  /\ newest' = a
  /\ reqState' = IF endsRequest THEN "ended" ELSE reqState
  /\ refusal' = IF endsRequest /\ refusal = "none" THEN "kept" ELSE refusal
  /\ grant' = IF endsGrant THEN "ended" ELSE grant
  /\ file' = IF endsGrant /\ SweepOnStart THEN FALSE ELSE file
  /\ UNCHANGED <<reqHolder, grantHolder, told>>

\* The child's process stops cleanly, as a session does at shutdown: the values
\* it wrote go with it, because the timer that would have deleted them did.
Stop(a) ==
  /\ live = a
  /\ live' = "none"
  /\ file' = FALSE
  /\ UNCHANGED <<newest, reqState, reqHolder, grant, grantHolder, refusal, told>>

\* The process dies without a chance to clean up. Its connection closes and its
\* file stays until a new process starts.
Crash(a) ==
  /\ live = a
  /\ live' = "none"
  /\ UNCHANGED <<newest, reqState, reqHolder, grant, grantHolder, file, refusal, told>>

\* The parent seals a value to the key the request's process made.
Seal ==
  /\ reqState = "open" /\ grant = "none"
  /\ grant' = "sealed" /\ grantHolder' = reqHolder
  /\ reqState' = "granted"
  /\ UNCHANGED <<live, newest, reqHolder, file, refusal, told>>

\* The daemon hands the ciphertext to the one process that can open it.
Deliver ==
  /\ grant = "sealed" /\ live = grantHolder
  /\ grant' = "delivered"
  /\ UNCHANGED <<live, newest, reqState, reqHolder, grantHolder, file, refusal, told>>

\* That process opens it and writes the plaintext.
Open ==
  /\ grant = "delivered" /\ live = grantHolder
  /\ grant' = "opened" /\ file' = TRUE
  /\ UNCHANGED <<live, newest, reqState, reqHolder, grantHolder, refusal, told>>

\* The ceiling passes while the process that wrote the file is still there.
Ceiling ==
  /\ grant = "opened"
  /\ grant' = "ended" /\ file' = FALSE
  /\ UNCHANGED <<live, newest, reqState, reqHolder, grantHolder, refusal, told>>

\* The parent declines the request. The refusal is written where it happened.
Decline ==
  /\ reqState = "open"
  /\ reqState' = "declined" /\ refusal' = "kept"
  /\ UNCHANGED <<live, newest, reqHolder, grant, grantHolder, file, told>>

\* The old path: the daemon pushes the refusal once, and an adapter that is not
\* connected takes it nowhere, so the record drops it (#319).
DropTheRefusal ==
  /\ DropRefusal /\ refusal = "kept" /\ live = "none"
  /\ refusal' = "none"
  /\ UNCHANGED <<live, newest, reqState, reqHolder, grant, grantHolder, file, told>>

\* The record hands the refusal to a connected adapter, or to the machine that
\* runs a far child, which holds it for the child's next connection.
HandOver ==
  /\ refusal = "kept" /\ live /= "none"
  /\ refusal' = "handed"
  /\ UNCHANGED <<live, newest, reqState, reqHolder, grant, grantHolder, file, told>>

\* An adapter puts the refusal in front of its session and reports that it did.
Tell ==
  /\ refusal = "handed" /\ live /= "none"
  /\ refusal' = "told" /\ told' = told + 1
  /\ UNCHANGED <<live, newest, reqState, reqHolder, grant, grantHolder, file>>

\* The old path: the record hands a refusal over again after the session heard
\* it, so a reconnect repeats it (#319).
Repush ==
  /\ RepushAfterTold /\ refusal = "told" /\ live /= "none"
  /\ refusal' = "handed"
  /\ UNCHANGED <<live, newest, reqState, reqHolder, grant, grantHolder, file, told>>

Next == \/ \E a \in Procs : Hello(a) \/ Stop(a) \/ Crash(a)
        \/ Seal \/ Deliver \/ Open \/ Ceiling
        \/ Decline \/ DropTheRefusal \/ HandOver \/ Tell \/ Repush
Spec == Init /\ [][Next]_vars

\* The record keeps a grant only under the process whose key opens it, or
\* while no process has said hello since. A record that names an opened grant
\* after a different process took over names a value nothing can open and no
\* timer deletes.
NoLiveGrantWithoutHolder == grant = "opened" => newest \in {"none", grantHolder}

\* A plaintext file never outlives the grant it belongs to: the process that
\* wrote it, or the one that starts in its place, deletes it.
FileNeverOlderThanGrant == file => grant # "ended"

\* A refused request's refusal stays with the record or the child's machine
\* until the child's session is told, so a session that was away hears why
\* rather than waiting out its expiry.
RefusalNotForgotten == reqState \in {"declined", "ended"} => refusal # "none"

\* A refusal reaches a session once.
ToldOnce == told <= 1

====
