---
prs: [747]
---
A parent now hears when a live child can no longer report. After a daemon restart, a child whose adapter predates the daemon, or whose Bellwether server never connects again, has no `parent_report` in its session. Its parent saw only silence. Now the parent gets one `mute` event about the child, with the tools it lost, and `agent_list` shows `cannot report since` in the child's row. `bellwether doctor` prints a `mute:` line for the child. The child reads, in the refusal of its hello, that its adapter predates the daemon and that a restart of its harness restores the channel ([#552](https://github.com/elecnix/bellwether/issues/552)).
