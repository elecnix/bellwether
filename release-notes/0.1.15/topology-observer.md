A person can now watch the fleet change, without the power to change it. Use `bellwether observer add <name>` to make a credential. The daemon shows the token once and stores only its hash under `~/.bellwether/observers/<name>.json` with mode 0600.

Run `bellwether observe --observer <name> --token-file <file>` to open a connection. It receives the topology as it stands and each change after it. The daemon reports a child spawned or adopted, exited, moved or left stranded by a failed crossing, a pane claimed or lost, a child freed into a peer, a session connected or gone, and a relay link that came up or dropped. Each event specifies the parent session, the child, the machine, the pane and the time from the record.

Use `--machines` to keep only the events from the machines you name. The connection observes and nothing else. The daemon refuses every other request on it, before any dispatch. An observer cannot spawn, adopt, send, stop, restart, move, teleport, free, read a transcript, grant or revoke a secret, report, resume, or take part in the relay. Tests walk every request type and every tool to prove each one is refused.

Observing must be the first request on its connection. A bad token is refused. Removing the record ends the stream before the next change arrives. `bellwether doctor` lists each observer record and whether it watches now.

The relay carries nothing for an observer. Watch a daemon on another machine by running the command there. A daemon from before this release answers `unknown_type` and names the release that brings the request.
