---
prs: [762]
---
The daemon on a far child's machine now also reports when the child waits on a dialog and when its pane ends, so the parent's daemon no longer subscribes to that machine's herdr. A dialog arrives as a `blocked` event with its text. A startup question that Bellwether answers for a child it started goes back as a request, and the daemon on the child's machine types the answer into its own pane. An exit arrives once, even across a restart on either side, and starts the child's retirement and the cleanup of its files there. Machines whose Bellwether predates this release keep the subscription they had.
