---
prs: [441]
---
An empty relay child list now means that none of that parent's children run on the machine, and the far machine acts on it: the record goes at the next subscribe rather than at the 30-day bound. A parent speaks for a machine only through a child record its registry keeps there. A daemon that never saw the machine sends none, and its records wait for the age. A daemon from before the field sends none either, and that absence is no proof. After the fix, Hawthorne has three records left: the live child, and the two freed pairs whose parent still runs (issue #439).
