# Messages to a child

A parent sends a message to a child through its session, and a brief takes the same path. [tools.md](tools.md) gives the tools a session has.


`agent_send` with `text` puts the message into the child's session when the child's harness offers a way in. When it offers none, Bellwether types the message into the child's pane. A spawn with `resume` that finds its child alive takes the same path, and so does a depth grant. Bellwether writes the grant to the child's record before the child hears of it. So the delivery path changes how the child learns of a grant, not what the grant means.

A name that belongs to a peer rather than a child takes the message to that peer's session, and Bellwether types nothing. The reply opens with `is a peer, not your child`, the freeing and the address, and it reports only a read that the peer's adapter sent. Keys go nowhere for a peer. [liberation.md](liberation.md#messages-between-peers) gives the pair's token and the refusals.

| Kind | How the message arrives |
| -- | -- |
| `claude` | in the session, as a channel notification from the child's own Bellwether server |
| `pi`, `omp` | in the session, through the Bellwether pi extension's `pi.sendMessage` |
| `pest` | in the session's inbox, through `pest deliver`, and read once `pest received` says the conversation holds it. herdr types nothing, because a pest session has no pane |
| `codex`, `cline`, `kilo`, `opencode` | typed into the pane through herdr's `agent.prompt`, because each loads Bellwether as an ordinary MCP server, and its MCP client takes no message from a server into the session |

Even a `claude`, `pi` or `omp` child can receive a message in its pane. That happens in four cases:

- The child is `blocked`. The dialog comes back in the reply, and no text goes into the pane.
- No Bellwether session of the child holds a connection to this daemon.
- The child is an adopted session whose adapter takes no message, and the reason names that adapter.
- The child's Bellwether channel drops its messages. A start finds that when the adapter received two copies of the brief and the model left both unread, while a copy typed into the pane started a turn. The record keeps the finding until a restart starts a new run, and `agent_list` and `bellwether doctor` name it ([#837](https://github.com/elecnix/bellwether/issues/837)).

A child on another machine takes the same paths. When no session there holds the message, the daemon on that machine types it into the child's pane after the gate below. The parent's daemon types nothing for that message. When that machine cannot gate, the message remains undelivered and the reply gives the machine. [remote-machines.md](remote-machines.md#messages-to-a-child-there) gives the cases.

The reply gives the reason for the pane fallback. Each message takes exactly one of the two paths.

Before it types a message into a pane, Bellwether reads the pane through herdr. herdr reports the child `idle` or `done`, a dialog doesn't sit on the screen, and the input box reads EMPTY or GHOST. A suggestion the harness drew faint reads GHOST, so it doesn't block a message, and a pane where herdr cannot read the screen or the box refuses the message.

Every message and brief that herdr types starts with a header, such as `[bellwether] Message m-1a2b3c4d from your parent, claude-code session 5e4d, sent at 2026-12-24T01:00:00.000Z:`. The sender's text follows on the same line, unchanged. The header keeps the text from running as a command. Without it, Claude Code runs a line that starts with `!` in its shell and a line that starts with `/name` as that command, even when the line arrives as a paste ([#927](https://github.com/elecnix/bellwether/issues/927)). A long message goes in whole.

When a dialog is up, the reply gives the dialog and the keys that answer it, as the tool description promises, and Bellwether types nothing, so the choice stays the operator's. Bellwether refuses a message and records it undelivered when the child isn't `idle` or `done`, when the input box holds a draft, or when herdr cannot read the screen or the box. A message beside a draft would join that person's text, and Bellwether never types into a pane it cannot read. The gate applies to an adopted session with no adapter, whose fallback is the only path it has. A dialog decides before the child's status does, because herdr can report a child working while a dialog waits in its pane.

A session that holds the message but doesn't answer within 5 seconds keeps it, and herdr types nothing, because a late answer would leave the child a second copy. The reply says so, and a session that reconnects receives the message again.

A closed connection works the same way: herdr types nothing when the session's connection to the daemon closes between the push and its answer.

A busy child takes a session message after the tool calls in flight and before its next model call. Claude Code queues a channel message the way it queues a typed prompt. The pi extension steers it with `deliverAs: 'steer'`. An idle child starts a turn on the message. Typed input waits for the turn instead: a `working` child takes no typed message, so send it once the turn ends.

The child record keeps the newest 20 messages. Each entry records its id, its path and, for a typed message, the reason. `agent_list` prints the newest three per child.

A session message counts as read once the child's model has it. Claude Code reports that when the transcript records the channel message, and pi reports it at `message_end`. Bellwether can't tell when a model reads typed input, and `agent_list` says so. Until then, the message shows as unread.

An `agent_send` error always matches the child record (issue #234). When herdr's `agent.prompt` fails after herdr received the request, as on a timeout, herdr may have typed the text already. The record then keeps the message as in doubt, and the error gives its id: read the pane with `agent_read` before you send it again. When the connection to herdr's socket fails, herdr never received the request, so the record marks the message undelivered, and the error says that sending it again types it once. When herdr answers `agent_not_found`, it doesn't detect an agent in the child's pane and typed nothing, whether a program or the shell runs in front. The record then marks the message undelivered with herdr's words, and the error gives the pane (issue [#735](https://github.com/elecnix/bellwether/issues/735)). A run still starting is the exception. During the child's start, the same answer means herdr hasn't listed the harness yet, so the line waits for herdr to list it and goes then. Only past the start's bound does the send refuse, and the error says the harness never appeared in the pane. Bellwether never types into such a pane by another route, because herdr can't tell which program runs there.

A child session that reconnects takes its unread message again, after a daemon hand-over or a restart of its server. Before it resends, the adapter checks the session's history, so the model never sees the same message twice.

If a child exits before it reads a message, Bellwether raises an exit event identifying the message, and the record marks the message undelivered.

## What happened to a message

`agent_list` gives each message one of seven words. Each word means the same thing for every path and every machine, so a parent learns seven words rather than the record's field names.

| Word | Means |
| -- | -- |
| sending | Bellwether recorded the message before the push, and nobody has answered yet. |
| held | Bellwether never types the message, and its session didn't take it. The session's next connection receives it. A teleport's notice, and a brief whose session was still starting, can end up here. |
| pushed | An adapter took the message into the session, and its model hasn't read it yet. |
| in doubt | The message may have arrived. The session didn't answer the push within 5 seconds, the relay to its machine lost the answer, or herdr's `agent.prompt` failed after the request left. The line gives the cause and what to do. |
| typed | herdr typed the message into the pane. Bellwether can't tell when the model read it. |
| read | The adapter reported that the message entered the model's conversation. |
| undelivered | The model never received the message, and Bellwether won't send it again. The line gives the reason. |

A read counts even after another mark. A brief's first copy marked undelivered when the brief went again still counts as read when its read receipt arrives late (issue #246).

A brief has its own line in `agent_list`, with one of these words: `pushed`, `in doubt`, `read`, or `taken` once the model has read it and begun a turn on it. A read of the brief's message that arrives after the start counts. A brief typed into the pane counts as `taken` once herdr reports a turn after the typing, which shows the harness submitted the line, though Bellwether can't tell what its model made of it.

## The brief

A `claude`, `pi` or `omp` child starts without a brief on its launch line. After the harness starts, Bellwether waits for herdr to detect it. Startup questions come first: a session that waits on one can't read a message, so the spawn answers them before anything else. Bellwether then sends the brief through the child's own Bellwether server or extension, the same path `agent_send` takes. It waits up to 30 seconds for that session to connect, then up to 5 seconds for the adapter to receive the brief. That receipt shows only that the message arrived at the adapter. The adapter connects while its harness is still starting, before the model can take a turn, so a brief can arrive at the adapter and never get through to the model. The Bellwether server for Claude Code waits to send a message until Claude Code has finished connecting to it, because Claude Code drops a message that comes earlier. Bellwether then waits up to 20 more seconds for two signs on the same copy: the adapter reports that the model read the message, and herdr reports the harness `working`. Either sign alone can mislead. A read shows only that the message entered the session, and a redraw or a hook while the brief is in flight reports the same status as a turn on it. Without a read, Bellwether sends the brief once more and says so in the reply. A second copy still unread after another 20 seconds fails the spawn with `BriefNotTaken`, which removes its pane and record. Once the model has read a copy, Bellwether does not send that copy again, even when herdr never reports a turn, because herdr can miss a turn shorter than its status cycle and a second copy would enter the session twice. The reply then says the model read the brief, and herdr never reported a turn. Its pane shows the task itself, not a path to a file.

A brief belongs to the child's session whenever its harness offers a way in. When no session has connected by the end of the 30-second wait, Bellwether holds the brief for it instead of typing it into the pane. The parent's record keeps the message on this machine, and the child's relay record keeps it on that machine. Each daemon offers the message when the session connects. A pane still drawing its startup screen takes keystrokes for an update banner or a first-run question, which is how a brief once vanished while the spawn reported success (issue [#459](https://github.com/elecnix/bellwether/issues/459)). The start then waits up to 20 seconds, the bound it gives a pushed copy, for the session to take the held copy. A session that never connects fails the spawn with `BriefNotTaken`, and the error gives the wait and what Bellwether saw.

Bellwether types the brief into the pane only for a harness with no way in, such as `codex`, and for a child whose machine runs a Bellwether that predates `hold`. The reason on the record says which. When the brief goes into the pane, the spawn waits up to the same 20 seconds for herdr to report a turn after the typing, which is the one sign that the harness submitted it. A turn that doesn't come fails the spawn with `BriefNotTaken`, and the failed spawn closes its pane. The spawn fails as well when the harness exits first, quoting the line it printed. A failed spawn doesn't keep a record, so nothing claims that the brief arrived. Bellwether never types a brief at the shell a harness left behind. When the brief goes untaken, Bellwether reads the child's pane once and quotes the last lines on its screen, so a harness stopped on a question the start does not answer names that question instead of only the wait that ran out.

`codex`, `cline`, `kilo` and `opencode` keep a one-line pointer to the brief file as the first prompt on their launch line. Those harnesses don't take a message in their sessions. Each one's store shows the session with that prompt, which proves the brief arrived.

A brief for a child that opens a pull request points at [the rules for a child's pull request](child-briefs.md), which set out the work between a green pull request and a merged one, so a brief can point at one page instead of repeating it.

The child record keeps each brief's delivery on the brief, at `children[].briefs[].delivery`, and not on the child. Each resume that brings a prompt adds a brief, and each brief can take its own path. `agent_list` prints each child's newest brief and how it arrived, under a heading that gives that record path.

Each entry under `briefs` records how the brief arrived as `delivery`: `session` with the adapter that received it as `via`, `keystrokes` with the reason, or `launch` with the reason. In a `session` entry, `receivedAt` records when the adapter received the brief, `readAt` records when the model read it, and `takenAt` records when both the read and the turn had arrived, with `takenBy` set to `turn`. A brief whose session had not connected carries `held` with the reason and no `receivedAt`. When the session takes it, `readAt` and `takenAt` record its read and its turn. A `keystrokes` entry carries `takenAt` and `takenBy` set to `turn` when herdr reported a turn after the typing. Before 0.1.10, either sign alone settled a brief, so an older delivery can say `read` with no turn. If the brief went twice, `resentFrom` names the first message. The reply keeps the two facts in their own words: the adapter *received* the brief, and the model *read it and began a turn on it*. A brief sent as a message also appears under `messages`, marked with its number, so `agent_list` shows when the model read it. The spawn's reply says which path carried the brief. The brief file stays on disk, so a parent can read it again.

A resume that brings a brief delivers it the same way, once. When the new brief includes an earlier one the child never read, the session isn't offered that earlier message again. A restart doesn't send a brief. That session already has the one it took, and a session that reconnects before its model reads the brief receives it once more, like any unread message.
