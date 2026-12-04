---
prs: [604, 618]
---
Adds `slack-bot`, a macOS watch plugin for a Slack app. It forwards direct messages, mentions and joined-thread replies from an allow list. Each delivered message gets a Slack reaction. On connect, it reads direct-message history, so a message sent while down arrives once. It connects only through the claim, waiting while another client holds it, unless the preset sets `takeOver`. Tools: `slack-bot__reply` and `slack-bot__react`. Supervised plugins get the owner's registry id, `owner`, in `init`. See [watches](../../docs/watches.md#slack-bot).
