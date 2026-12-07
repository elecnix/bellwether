---
prs: [671]
---
A restart refuses before any key when the session's folder does not exist on this machine. A record adopted from another machine may point at a folder this one lacks. The start quit the harness, then typed `cd` into a folder that was not there. The pane stayed at its shell with no harness until someone resumed it by hand. The restart now checks the record's folder and the pane's before it sends anything. It refuses, and the refusal gives the folder and how to fix the record. `bellwether resume` takes `--cwd DIR` and writes the session's real folder onto the record.
