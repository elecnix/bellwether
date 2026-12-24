# Adopted sessions

An agent that a person or a script started has no child id, but its session can still run Bellwether. pi loads the extension when pi's settings list Bellwether's package. Claude Code loads the server from Bellwether's plugin, or from an entry under `mcpServers` in the user settings.

That adapter connects to the daemon on its own machine. It says which herdr pane it runs in and which harness session it is. Until something adopts it, it offers the parent tools only.

Once adoption takes that pane, the daemon on the pane's machine sends the adapter a new tool list, and the list now has `parent_report`. The daemon sends it over the adapter's open connection. Claude Code hears `notifications/tools/list_changed`, and pi registers the new tool. A report from that session goes to the parent that adopted it.

A message from `agent_send` enters that session over the same connection when its adapter takes messages. The pi extension takes them in any session from 0.1.8 on. Claude Code puts a server's message in a session only when the session started with that server as a channel. The server reads Claude Code's command line, and takes messages from 0.1.9 on when `--channels` or `--dangerously-load-development-channels` names `plugin:bellwether@…` or `server:bellwether`. Without that flag, `agent_send` types into its pane, and the reply says why.

Claude Code starts its servers before an interactive `--resume` picks a session, and keeps them across a `/resume`. So from 0.1.9 on, the server reads the session Claude Code shows now from `sessions/<pid>.json` in Claude Code's config directory, and says hello again when it changes. A session resumed into the adopted one keeps `parent_report` and its messages.

An adopted session can call `parent_report` only if it loaded a Bellwether adapter at its start. The operator's own configuration loaded an adapter into the session of a pi, Claude Code or omp child. In that case the child reports at once. Without an adapter, the record keeps `noAdapter` with the reason. A hello from the pane or a report clears it, and `agent_list` prints `no adapter`. A hello from an adapter in its pane, or a report from the child, removes it. A harness that reads its Bellwether server from a file a spawn writes for one child cannot gain one while it runs, so `agent_adopt` refuses its pane before it writes anything.

On the same machine, the daemon finds the parent by the pane. On another machine, the daemon there finds the claim that the parent left at the adoption. It keeps the report in its relay outbox for the parent's daemon to collect.

The adoption compares the harness session in the pane with the one the adapter names. herdr reuses a pane id once its agent ends, so a later session in the same pane doesn't get a parent.

An adopted child stands for the session herdr reported when the parent adopted it. When herdr reports another session in that pane, after a `/clear`, a `/resume` or a reused pane id, the child exits and keeps the adopted session on its record. The exit event gives the new session, and `agent_list` shows `pane <id> went to session <id>`. To watch the new session, adopt the pane again. When the first session comes back to the pane later, adopting the pane gives back the first child id. A session resumed by hand in another pane gets its child id back too, from `agent_adopt` on that pane. Its record moves there, and the reply gives the pane that ran the session before. A worktree claim from its spawn ends when the session comes back outside that worktree ([recovery.md](recovery.md#retiring-a-child)).

An adopted child that quits in its open pane waits there for its session, and it comes back as the same child when that session runs there again. herdr reports the agent before its harness reports the session, so the hello from the resumed session's adapter is what brings the child back. `agent_send` then puts the message in that session, with no second adoption.

A resume changes how the parent holds an adopted child. `agent_spawn` with `resume` starts the harness in a tab Bellwether opens, so from then on the child counts as one Bellwether started. A `/clear` there keeps the same child under the new session, retirement may remove its worktree, and `agent_restart` and `agent_teleport` accept it.

Adopting a session that this parent already has as a child brings the same child back, with its id and its history. That holds for a child Bellwether spawned too, when a person runs its session by hand in another pane. The child then counts as adopted.

The record of an adopted child keeps `origin: adopt`. When the session comes back under an adoption, by hand or through `agent_adopt`, the child counts as adopted again. A child that another parent adopts belongs to that parent by the same rule.

A pane's record can keep a parent session that no longer runs, because that session ended without retiring. Bellwether calls such a holder dead when the session doesn't connect to this machine's daemon and herdr doesn't list a pane that runs it. An adoption then takes the pane. The child moves to the adopting session under the same child id, so the reports its adapter already sends reach its new parent. Its files stay where they are. The reply gives the session that held it, with the evidence for that verdict. A holder that shows any sign of life keeps today's refusal. That covers a session connected to this machine's daemon, herdr still showing it in a pane, a restart the session asked for, and a crossing under way. On another machine, that machine's daemon decides, and it reaches the same answer for a parent of its own. A parent here that adopted a pane there keeps holding it after it ends, because that machine cannot learn that the session went, so Bellwether still refuses that pane. Bellwether also refuses a pane held by a parent on a third machine while this machine cannot reach that one.

The `agent_adopt` reply says which case applies:

| The adopted session | What the parent gets |
| -- | -- |
| has the pi extension from 0.1.8 on | its status changes, its `parent_report`, and each `agent_send` message in its session |
| has the pi extension from 0.1.7, or a Claude Code server | its status changes and its `parent_report`, while `agent_send` types into its pane |
| has an older adapter | its status changes, and its `parent_report` after its next connection to the daemon, such as the one after an upgrade that transfers the daemon to a new process |
| doesn't have a Bellwether adapter | its status changes, and `agent_send` types into its pane. It reports from its shell, and gains an adapter at its next start |

A session with no adapter stays that way while it runs. Neither Claude Code nor pi loads a new MCP server or extension into a running session, and Bellwether never types into a pane to install one. [Issue #149](https://github.com/elecnix/bellwether/issues/149) records the upstream change each harness would need.

The reply says what the parent can do meanwhile, and the record keeps it:

- The child reports from its shell, because the tool is what it lacks: `bellwether report --child <child id> --status done --text "<what it did>"`. The event reads `sent from the shell`, so a reader knows that a shell sent it in place of the tool.
- The child's next start gives it an adapter. Once the person quits its harness, `agent_spawn` with `resume` starts the same session in a tab Bellwether opens, under the same child id. Or the person starts it again in its own pane with the recorded line, as `claude --resume <session> --mcp-config=<file> --dangerously-load-development-channels=server:bellwether` or `pi --session <file> -e <extension>`. A session answers for the pane it runs in and the harness session it names, so Bellwether treats a session started with that line as this child, with `parent_report` and its messages. Bellwether writes the Claude Code configuration the line names: the channel entry alone, because a session Bellwether did not start answers for its pane.

`agent_list` lists both under `Adopted without a Bellwether adapter`, so a later turn still reads them. When its record has no line, as when herdr never reported a harness session in the pane, the reply and the list say why.

## A session with no adapter that starts its own children

A session holds the tools it loaded at its start, so one that began before its settings loaded Bellwether's adapter never gains `agent_adopt`. Its own shell can still adopt a pane. `bellwether adopt <pane> --child <child id>` takes the session's own child id. That id proves which session asked, as it does for `bellwether report`, and a command that gives another session's id goes no further. A session's own children belong in its own registry, not in its parent's, so the tree keeps the parents it had, and the parent reads the new child beneath it in `agent_list`, under `Children of your children`. `bellwether list --parent <registry id>` shows that registry from any shell.

No watcher covers the new child until the session's own adapter connects, because a watcher belongs to a session connected to the daemon. Its record stands either way. The reply says so rather than promise events that never arrive.

The verb works where the session runs, because its own registry is there. A session that runs on another machine has its registry there too, and the command refuses it by name: run the adopt on that machine.
