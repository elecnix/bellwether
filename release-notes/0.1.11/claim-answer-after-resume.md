---
prs: [311]
---
The watcher asked a child's machine whether the child still held its pane, then acted on the record it read before the question. A child that resumed during that round trip could end as `claim-lost`, with a reason that had stopped being true. The watcher now reads the record again after the answer, and drops any answer about a run that is over.

`bellwether doctor` prints each child whose claim nobody confirmed, and the next tick asks again about the run its record describes.
