# The inbox spawner

Sometimes a person answers a card after the session that posted it has stopped. Your-attention stores the answer and sends a start request to the spawner on the session's machine, then delivers the answer once the session connects again. It never starts a process itself. [The inbox's design](https://github.com/elecnix/your-attention/blob/main/docs/spawners.md) gives the whole exchange.

Bellwether's packaged plugin `inbox-spawner` is that spawner for one machine. It holds a WebSocket open to the inbox, and each start request it receives goes to this machine's daemon as a [resume request](plugins.md#resume-on-request). Every guard of a resume still applies, since the daemon runs it. Neither a card nor an answer passes through the plugin, and it never runs a command from a request.

The connection runs the other way from an attached plugin's. An attached plugin connects to the daemon's socket, which a hosted inbox can't open on a machine behind a router. The spawner connects out from the machine, so the same plugin serves an inbox on this computer and the hosted one. The inbox's card tools stay an attached plugin, as [the plugins page](plugins.md#attached-plugins) describes.

## Turning it on

A person adds one preset to `~/.config/bellwether/watches.json`:

```json
{
  "presets": {
    "inbox-spawner": { "plugin": "inbox-spawner", "owner": "daemon", "mayResume": true }
  }
}
```

- `owner: "daemon"` makes it a daemon watch. A watch usually belongs to a session, and the retirement of that session removes it. This one serves the machine, so the daemon starts it each time the daemon starts, and keeps it across a hand-over to a newer release. `watch_add` refuses this preset to every session.
- `mayResume: true` grants the plugin resume requests. Only a preset grants it, and an edit to the preset takes it back at the next request.

When the daemon can't run the preset, it writes the reason to its log. Removing the preset, or its `owner`, removes the watch at the next daemon start. Each machine runs at most one `inbox-spawner` watch.

A running watch keeps the daemon from its idle exit, so on a machine with this preset the daemon stays up. After a reboot, the daemon starts with the first session, or with a service unit, as [the watches page](watches.md#the-daemon-stays-up) shows.

## Which inbox it serves

The plugin serves the inbox that this machine's sessions post to, found in your-attention's order:

1. `YOUR_ATTENTION_URL`, from the daemon's environment.
2. The address in `client.json`, the agent pairing.
3. The address in `server.json`, the inbox that this machine runs.

Both files are in `~/.your-attention`, or in the directory from `YOUR_ATTENTION_HOME`. With none of these, the watch waits and checks again every minute.

## Pairing

The spawner pairs once. Its token is its own, with the role `spawner`, because an agent token must never start a session. A pairing request gives `Bellwether on <host>`, the hosts it serves, and each machine's key id beside its host. That id is the fingerprint of the ed25519 key at `machine-key` in this machine's your-attention home, which the agent's client makes and keeps at mode 0600. A pairing card then shows a six-digit code, each host and each id. Until the person answers, the watch's state shows that code, in `bellwether doctor` and in the daemon log.

`pairing.json`, in the watch's state directory with mode 0600, keeps the token, the inbox's address, the inbox's own id, the spawner id, and the approved hosts and machine ids. A token that the person revoked pairs again, and so does a denied or expired pairing after an hour.

One address change keeps the pairing: the inbox answers `GET /v1/info` with the same id, as when a serve restart moves `server.json` between a loopback name and the LAN one. A pairing file with no id pairs once more, and records it.

When the spawner can't read or make a key, such as a `machine-key` that is a directory or unreadable, the plugin keeps running. It then pairs and says hello without an id, so it serves its hosts by name. The daemon log gives the reason. Each later pairing reads the key again.

An inbox from before machine ids ignored them at pairing. A pairing made with that inbox approved no ids. Once the inbox learns ids, it refuses that hello with 4403. The spawner then pairs again once, and a new pairing card waits for the person to approve the id. If the inbox refuses the id on that second pairing too, the spawner drops the ids from `pairing.json` and serves its hosts by name, so the person doesn't get a card every minute.

## The hosts it declares

The hello lists this machine by its name up to the first dot, and beside it goes this machine's key id, which the pairing approved. macOS renames a host when a Bonjour name collides, appending a number, so a pairing can keep one name while the machine answers to another.

The hello then lists this machine under the label its pairing approved, with the same key id, and names that label as its own. A start matches by the id in the inbox, so the label decides nothing but which approved host holds the machine. Each saved herdr machine where this daemon holds child records goes in the list too. When the plugin starts, the daemon sends that list, and again whenever it changes. A new socket then carries the plugin's hello again.

A hello never lists a host that the pairing didn't approve. To serve a machine added later, delete `pairing.json` and approve the new pairing card. Each machine's daemon resumes its own sessions, so here a start for a session that ran on another machine gets `no such agent`, and the inbox sends the request on to the next spawner.

## A start request

Each `start` frame becomes one resume request:

| Field | Value |
| --- | --- |
| `key` | `inbox:` and the start's key, so two answers to one card resume one session |
| `to` | `session:<harness>-<session>`, the registry id, where `claude` is `claude-code` |
| `text` | Empty, because the inbox delivers the answer itself once the session connects, and an empty text lets the daemon start a session without a record |
| `host` | Host named by the start, which the spawner sends only after checking that it serves that host or machine id |
| `card` | The card id |
| `by` | `person` |

The plugin refuses these starts itself, before the daemon hears of them:

- a `by` other than `person`, as `not allowed`;
- a host outside the last hello, as `not allowed`;
- a harness other than `claude` or `pi`, as `harness missing`;
- a session id with a character other than a letter, a digit, a dash or an underscore, as `not allowed`.

Each step goes back to the inbox as one frame:

| The daemon's answer | The plugin's frame |
| --- | --- |
| none yet | `start-accepted`, once the plugin's own checks pass |
| `queued` | `start-queued`, with the place in line and the reason |
| `resumed` | `start-started`, with this machine and the pane, or the session when the answer has no pane |
| `refused` | `start-refused`, with the first words of the daemon's answer as the reason |
| `refused`, with the reason `cut off` or `not started` | `start-failed`, whose text the card shows as the daemon wrote it |

A refusal keeps the daemon's reasons: `no such agent`, `already live`, `consulted now`, `worktree unrecoverable`, `machine busy`, `not allowed`, and `no parent record` as given. When the daemon reports that the session file has gone, the plugin sends `transcript gone`.

A session that ran on another machine gets `no such agent`, so the inbox passes the request on to the spawner of that machine, while `not allowed` stays for a refusal on authority.

Each hour the prune removes the record of a session that never had a child, so an answer saved a day later may arrive once that record has gone. Such a start, with `by: 'person'`, an empty `text` and a `host` that gives this machine, then starts the session as a root from its transcript. Bellwether looks the session up among this machine's harness transcript roots, and resumes it in the folder that the transcript records, when that folder exists here.

This adds authority: a compromised inbox can start any session whose transcript is on a machine the person approved, through that machine's spawner. Empty text means the inbox says nothing to the session of its own, and the answer arrives through the inbox once the session connects. Bellwether refuses a transcript found on a machine outside the person's approval. Its search covers this machine's transcript roots alone. A transcript whose folder is missing here gets a refusal, and a `host` for another machine keeps `no such agent`. Other guards of a resume, the load band, the cap, one live copy and the consultation check, still hold for this path.

`starts.json` keeps the steps of the last 500 keys. A key seen before gets the same steps again, under the new request's id, and nothing starts. After each hello, the plugin sends `start-state` with the state of each key it keeps.

The plugin also keeps the request of an unfinished start there, until its outcome comes. After each hello, the plugin sends that request to its daemon again under the same key, so a start that waited in line runs under the next daemon. A request older than 24 hours isn't sent, and the card says that the spawner dropped it. The last step of a start also goes out again after each hello, until the inbox acknowledges it or 24 hours pass. All of this needs a daemon from 0.1.49, because an older one leaves nothing on disk that shows a start it was running.

When a daemon stops while it starts a session, the next one asks herdr whether a pane shows that session. If one does, the start counts as done. A child that runs again in another pane since gets `already live`. In any other case nothing starts, and the card says that the start may or may not run, and where to look. That holds for a closed pane too, because it doesn't prove that the session ended. Another card's request for a session that isn't a child gets the same answer, unless the person made that request after the first card said so.

To free a child that doesn't run, a person first looks for its tab, which has another pane id if somebody moved it. They close the child's own pane if it is still open, run `bellwether list` in a terminal on that machine and ask again. As that command disconnects, the daemon records the end of each child whose pane herdr no longer lists. `bellwether restart` refuses a child whose pane has closed.

## Doctor and the log

`bellwether doctor` prints the watch with the owner `daemon`, its state and its reason, such as the pairing code or a closed socket. The plugin's standard error goes to the watch's `stderr.log`, with one line for each connection and each pairing.
