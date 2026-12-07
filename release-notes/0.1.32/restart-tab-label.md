---
prs: [669]
---
A restarted session keeps its tab label, so a session called `First Mate` comes back as `First Mate` rather than as `claude-code`. When a restart could not keep its pane, the label came from herdr's pane object. If that and the record both lacked one, the harness kind supplied it. The record kept the harness kind, and every later restart read it back. The label now comes from the pane, else the tab herdr reports for it, else the record, else the agent name on the record, else a name made from the session's folder and the end of its id. Bellwether skips a harness name wherever it appears, so a harness name never labels a tab again. Bellwether now keeps the new tab's label on the record, and the reply identifies the session by it.
