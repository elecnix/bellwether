---- MODULE MissedClose ----
\* A pane herdr closed with no event reaching the watcher. The subscription can
\* stay open after its far end stopped sending, as an SSH connection that went
\* quiet does, so the pane_closed event never arrives. The record kept reading
\* as working, and the stuck and inactivity backstops raised alerts about a
\* pane that no longer existed. Before such an alert goes out, the watcher now
\* asks herdr once for the pane, and a pane herdr no longer lists ends the
\* record as an exit.
\*
\* The question is whether an alert can go out about a pane herdr no longer
\* has, and whether the record ends once the watcher looks.
EXTENDS Naturals

\* NoConfirm: the code before this change, which sends the alert without
\* asking herdr whether the pane is still there.
CONSTANTS NoConfirm

VARIABLES
  paneLive,  \* herdr still lists the pane
  heard,     \* the watcher heard the close as an event
  quiet,     \* the child has been quiet past its stuck threshold
  checked,   \* ghost: the watcher asked herdr for the pane
  ended,     \* the record is marked exited
  alerted    \* a stuck or inactivity alert went out

vars == <<paneLive, heard, quiet, checked, ended, alerted>>

Init ==
  /\ paneLive = TRUE /\ heard = FALSE /\ quiet = FALSE
  /\ checked = FALSE /\ ended = FALSE /\ alerted = FALSE

\* A pane herdr closes, with the event lost on a subscription that stayed open.
CloseSilently == paneLive /\ ~alerted /\ paneLive' = FALSE
                 /\ UNCHANGED <<heard, quiet, checked, ended, alerted>>

\* A pane herdr closes, and the event arrives: the record ends as it always has.
CloseHeard == paneLive /\ ~alerted /\ paneLive' = FALSE /\ heard' = TRUE
              /\ UNCHANGED <<quiet, checked, ended, alerted>>

\* The event path: a pane the watcher heard close ends the record.
Settle == heard /\ ~paneLive /\ ~ended /\ ended' = TRUE
          /\ UNCHANGED <<paneLive, heard, quiet, checked, alerted>>

\* The child goes quiet past the stuck threshold, which is when a backstop fires.
Quiet == ~quiet /\ quiet' = TRUE
         /\ UNCHANGED <<paneLive, heard, checked, ended, alerted>>

\* The change: before an alert, ask herdr once. A pane it no longer lists ends
\* the record, and the alert for a live pane goes out with that check behind it.
Confirm == ~NoConfirm /\ quiet /\ ~ended /\ ~checked
           /\ checked' = TRUE
           /\ ended' = ~paneLive
           /\ alerted' = paneLive
           /\ UNCHANGED <<paneLive, heard, quiet>>

\* The code before the change: the alert goes out about whatever the quiet is.
AlertOld == NoConfirm /\ quiet /\ ~ended
            /\ alerted' = TRUE
            /\ UNCHANGED <<paneLive, heard, quiet, checked, ended>>

Next == CloseSilently \/
        CloseHeard \/
        Settle \/
        Quiet \/
        Confirm \/
        AlertOld

Spec == Init /\ [][Next]_vars

\* No alert goes out about a pane herdr no longer lists.
NoAlertForMissingPane == alerted => paneLive

\* An alert follows a check of the pane, so the watcher never alerts on a guess.
AlertAfterCheck == alerted => checked

\* A check that found the pane gone ended the record.
CheckEndsGone == checked /\ ~paneLive => ended

TypeOK == /\ paneLive \in BOOLEAN /\ heard \in BOOLEAN /\ quiet \in BOOLEAN
          /\ checked \in BOOLEAN /\ ended \in BOOLEAN /\ alerted \in BOOLEAN
====
