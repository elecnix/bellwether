---
prs: [603]
---
The package now includes `slack-channel`, a watch plugin. It reads the Slack channels a preset lists at an interval, and it sends one event for each rule a new message matches. Both the rules and the token come from the preset, so channel ids and patterns stay on the machine that runs the watch. Each channel gets one cursor, and `since` takes a read-back. The plugin sends nothing to Slack. See [watches](../../docs/watches.md#slack-channel).
