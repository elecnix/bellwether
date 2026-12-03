---
prs: [621]
---
Adds `inbox-spawner`, a packaged plugin that serves the person's inbox as this machine's spawner. After one pairing for a spawner token, it holds a socket to the inbox. Each start request becomes a resume request to its daemon, so an answer to a card whose session stopped starts that session again. A preset with `"owner": "daemon"` makes a daemon watch, which serves the whole machine. Its `init` and a `machines` frame list the other machines with child records. See [the inbox spawner](../../docs/inbox-spawner.md).
