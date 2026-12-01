---
prs: [581]
---
`bellwether doctor` now quotes the error that made it warn about a machine that ssh cannot connect to. It used to print the relay record of the last error, read again after the judgement. A retry during the run could put a newer attempt's wording on the line, or what herdr says when it cannot resolve the name. The warning now shows the error from the attempt that doctor judged, and the last-seen time still comes from the relay record.
