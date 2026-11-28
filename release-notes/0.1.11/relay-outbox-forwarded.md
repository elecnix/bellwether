---
prs: [314]
---
A report whose parent's daemon never dials in no longer waits in a machine's relay outbox forever. A parent marks a child exited when its session quits, and the resumed session keeps reporting, yet that daemon watches no live child there and never opens a link to collect them. The report now rides a link the machine already has to the parent's machine, and its receipt keeps a second copy harmless. `bellwether doctor` names each parent whose reports still wait.
