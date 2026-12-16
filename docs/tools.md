# Tools and events

Every session with Bellwether gets these tools, in Pi and in Claude Code alike.

| Tool | Who gets it | What it does |
| -- | -- | -- |
| `agent_spawn` | any session | starts a child in a new tab, on this machine or on a saved herdr machine named by `machine`, in your workspace or the one `workspace` names. `owns_worktree` says the directory it starts in is the child's worktree, which retirement may remove. With `resume`, it messages an earlier child instead, and reopens its session when herdr no longer has it, in the workspace `workspace` names when the caller names one. A `resume` set to a knowledge entry key brings that session back as a consulting child, on the machine where the session ran, as [knowledge.md](knowledge.md#a-consultation-from-a-session) describes. |
| `agent_adopt` | any session | makes a running agent this session didn't start into its child, on this machine or another one. A peer this session freed comes back under its own id, with its history and its launch files, when the pane runs that freeing's harness session, and the adoption ends the pair's peer link. It refuses a pane a session that still runs watches, or a harness whose session cannot hold a Bellwether adapter. [remote-machines.md](remote-machines.md#adopting-an-agent-on-another-machine) covers another machine. It takes `stuck_minutes` and `inactive_minutes`, which the `watch` field of [`agent_patch`](#watching-a-child-closely) can change later |
| `agent_list` | any session | lists this session's children with status, age, workspace and unread events, how an exited child's last pane ended, and each child this session freed, with who asked and when |
| `search_agent` | any session | finds a live agent by keywords on this machine and every saved herdr machine, and says whether it is a child or a peer this session can contact. [Finding an agent](#finding-an-agent) gives the fields it ranks and what each result says |
| `agent_patch` | any session | patches an agent's metadata in one call. It sets a child's depth ceiling and watch thresholds, and writes the knowledge paragraph of a child or of the caller itself. An omitted field keeps its value, and `null` clears `knowledge`, `watch` or one threshold. [Patching an agent](#patching-an-agent) gives the fields and who may write each |
| `agent_read` | any session | returns a child's last assistant message, or its screen when you pass `lines` |
| `agent_send` | any session | sends a child a message, or keys for a dialog. Bellwether sends keys only to a child that is not working, and only into the pane its record names, whose session herdr must still report there. A child mid-turn draws a refusal with the measurements, and a pane herdr reused for another session draws one naming that session. A peer this session holds, one of the two freed the other, takes `text` the same way, and the reply says it is a peer. [Messages to a child](#messages-to-a-child) gives the path a message takes |
| `agent_move` | any session | moves a live claude or pi child to another machine, under the same id and with its session. [moving.md](moving.md) lists the refusals. |
| `agent_teleport` | any session | carries a live or stopped claude or pi child to another machine under the same id, and the child reads a notice before its first turn. `model_map` names the pi pair the child runs on at a destination that does not offer the pair its session used. A child that is working or blocked moves once its turn ends, and `cancel=true` withdraws that request while it waits. With no child, it moves the calling session itself, and its registry follows it. [parent-teleport.md](parent-teleport.md) gives that order, and [teleporting.md](teleporting.md) gives the waits and the refusals. |
| `agent_free` | any session | frees a child, which leaves this session's registry and becomes a peer at its child id. Its events, briefs and reports stop being this session's. A child calls it with its parent's address or its own id to end the supervision itself. [liberation.md](liberation.md) gives the refusals and the token |
| `agent_peer` | any session | links this session with another running agent as peers, on this machine or another one, and leaves neither side's parent, children or registry changed. The target is a root session or any session's child, and it can also be a parent or this session's own parent or child. It hears once who linked with it. [liberation.md](liberation.md#linking-two-running-agents) gives the refusals |
| `peer_send` | any session | sends a message to an address this session's record holds, because one of the two freed the other or `agent_peer` linked them, in either direction and across machines. `agent_send` reaches a freed peer with `text` |
| `agent_give` | any session | hands a child to another session in one call: one of this session's children, or a peer whose registry is on this machine. The child keeps its id, and its record moves with its briefs, its unread events and its watch thresholds, so a report always has a parent to take it. Nobody has to act for the child to arrive. [liberation.md](liberation.md#handing-a-child-to-another-session) gives the refusals and the order. |
| `agent_return` | any session | hands a child back to the session that gave it, with a reason. A return is rare and discouraged, only the giver may receive the child, and a child that came back cannot bounce again. |
| `agent_stop` | any session | closes a child's tab and retires it, removing the worktree its spawn claimed once the work provably merged, and refuses a working child unless you pass `force`. A child that spawned children of its own needs `children`, and one with a running workflow needs `workflows`. A child that still waits on a card it posted is refused unless you pass `orphan_cards` |
| `agent_restart` | any session | reopens the same session in the pane it already has, or in a new tab when it can't keep that pane, or restarts the caller when it omits both `child` and `target`. A `child` names a child of this session and nothing else, and a call whose arguments don't match an agent doesn't restart anything. It also restarts a live agent outside every registry, in that agent's pane, and leaves this session's children as they were |
| `parent_report` | a child Bellwether started or resumed, and an adopted session that loaded Bellwether at its start | sends `done`, `needs-input` or `progress` to its parent. [Adopted sessions](#adopted-sessions) gives which adopted sessions get it |
| `request_retirement` | a child Bellwether started | asks the daemon to remove the child's worktree and branch once herdr reports its pane gone, and the child leaves the worktree in place. `worktree` names a worktree the child made itself, for a child whose spawn claimed none. A session that spawned children of its own needs `children`, one with a running workflow needs `workflows`, and one that still waits on a card it posted is refused unless it passes `orphan_cards`. The daemon records a directory retirement keeps, such as a main worktree, as a kept request, so the parent reads that the child finished |
| `agent_request_depth` | a child Bellwether started or resumed | asks its parent for a deeper ceiling, and returns at once with a request id |
| `secret_request` | a child Bellwether started, whose adapter loaded at its start | asks its parent for a named secret, with a purpose and a key its adapter made for that request. The value arrives in a file, and [secrets.md](secrets.md) says where |
| `secret_grant` | any session | seals a value to a child's request key. The value comes from this session's environment, or from a ciphertext the caller already has. It can decline the request instead |
| `secret_recipient` | any session | returns the public key of a child's request, so another program, such as a card, can seal a value to it |
| `secret_revoke` | any session | revokes a granted value: the record loses the ciphertext and the child's adapter deletes its file |
| `workflow_start` | any session apart from a workflow's step | starts a script that the daemon runs, which starts each step as an ordinary child, and returns the workflow's id. [Workflows](#workflows) gives the script and the caps |
| `workflow_list` | any session | lists this session's workflows with each one's state, phase, steps started against the budget and running steps, or one workflow's journal |
| `workflow_stop` | any session | stops one of this session's workflows and each step it started, and the end arrives as one event |
| `cron_add` | any session | schedules a job whose agents are this session's children. At each due time the job's running agent gets a message, or a new agent starts in place of one that ended. It takes `agent_spawn`'s arguments and refusals, and `replace` replaces a job of the same name. `target: "self"` or a child's name ticks a running agent instead, and `respawn: true` starts one replacement once it has ended. [scheduled-spawns.md](scheduled-spawns.md) gives the refusals and each tick |
| `cron_list` | any session | lists this session's jobs with their schedule, state, current agent and last tick, and why a paused job paused |
| `cron_remove` | any session | ends one of this session's jobs at once. Its running agent gets one last message, and `stop_agent` stops it as well |

A parent sends input only to the panes it started, resumed or adopted.

[harnesses.md](harnesses.md) lists what a child of each kind can do, and why `agent_spawn` starts each `cline` child in Cline's sandbox mode. An `opencode` child needs OpenCode 2 and a `cwd`. [opencode.md](opencode.md) gives its launch, its session check and what it can report. A `codex` child needs a `cwd`, and [codex.md](codex.md) gives its launch, its session lookup and the three tools it can call.

A pi child runs on its parent's provider and model, so a spawn never bills another account by accident. pi needs both values, so Bellwether passes `--provider` and `--model` together.

A caller who names both, in `provider` and `model` or in `args`, wins. Naming one without the other fails the spawn, and the error gives this session's pair. A Claude Code parent has no pi pair to pass. Its pi child on this machine then starts on pi's saved default, `defaultProvider` and `defaultModel` from pi's settings, and Bellwether passes that pair as flags. Left to itself, pi would take the first entry of `enabledModels` whenever that list leaves the saved default out, and nobody chose that entry for the child. The reply mentions the first entry only when it differs from the saved default. When pi's settings don't save a default, or the child runs on another machine, pi picks the pair itself.

Either way, the spawn reply states the provider account and model the child runs on, since the account is what pays. When pi picks, Bellwether reads the pair from the child's session file once pi writes it, and `agent_list` shows it beside the kind. Before that, the reply gives the pair that pi's settings point to, along with the setting and its file. It marks that pair unverified.

A spawn reports a child that failed to start as a failure, not as a start the parent has to disprove later. Until herdr detects the harness, the spawn checks the pane's foreground process every half second. When the shell regains the foreground from the harness, the harness has exited. At once, the spawn fails and shows the harness's printed lines.

A pi child can also stay up after an error it cannot recover from, such as a provider it has no key for. It prints `Error: No API key found for <provider>.` and waits at its prompt. So once herdr detects a pi child, the spawn waits up to 20 s for its first status. `working` confirms the start. `idle` or `done` with an `Error:` line on screen fails the spawn, and the error quotes that line.

A child that doesn't show a status within 20 s is slow, not dead. The spawn succeeds and its reply says the start is unconfirmed. The watcher reports the child's exit if one follows.

With `via`, a spawn starts the child behind a route. A route is a launcher wrapper from the routes file of the machine that runs the child, so a spawn with `machine` sends only the route's name to that machine. `model` then names one of the route's tiers. `key_file` runs that launcher under the key in a file, and the record keeps only the path that machine resolved.

`agent_restart` and `agent_spawn` with `resume` also take `via`, which moves a child onto a route or off it on the same session. A child on another machine resolves the route there, against its own file. A parent session takes the same `via` and `model` when it restarts itself, or when another session restarts it by id, and its record keeps both. Without `via`, a relaunch starts the session on the route its record names, and a saved model that is one of a route's tiers never selects that route ([routes.md](routes.md#a-relaunch-keeps-the-account)). A knowledge entry resumed as a consultation follows the route its card records, and `via` overrides it. A peer on another machine changes its own launch there with `agent_restart`, and the caller asks it to with `peer_send`. A Claude Code session also comes back with every channel entry its command line loaded, so a restart never drops a channel the session had. `agent_list` shows the launcher route in its `via` column, or `bare`. Its `route` column says which gateway the child's requests go through, and `Routes by machine` counts them ([routes.md](routes.md#which-gateway-a-session-uses)). The list also shows under `Channels` what the last launch added, removed or took from the list, as the machine that ran each child resolved it.

`agent_spawn` and `agent_restart` take `add_channels`, and `agent_restart` takes `remove_channels` too. `bellwether restart TARGET --add-channel E` or `--remove-channel E` reaches the same act from a shell. The record keeps the result, so every later restart loads the same entries, and the reply prints the launch line it built. `bellwether channels add`, `list` and `remove` edit the machine's channel config in `~/.config/bellwether/config.json`, one list per harness. A channel resolves on the machine that runs the child, so a child on another machine loads the list of the machine it runs on, and that machine resolves the names a caller adds (issues [#561](https://github.com/elecnix/bellwether/issues/561), [#572](https://github.com/elecnix/bellwether/issues/572), [#574](https://github.com/elecnix/bellwether/issues/574)). [channels.md](channels.md) gives the entry forms for both harnesses, and what pi cannot do.

[routes.md](routes.md) describes the routes file, the launch and the refusals.

A child record keeps the session file that herdr reports for a pi child, including after the child exits and the daemon retires it. `agent_read` reads the child's last message from that file. When pi gives the child a name of its own, the record keeps it as `agentName`, beside the parent's chosen name. `agent_list` shows both names. The other tools accept either one, unless two children answer to the same name.

## Workflows

A workflow is a script that the daemon runs for the session that started it, its owner. The script is the body of an async function. Each call to `agent(prompt, options)` starts a step and resolves to that step's report. A failed step, or one a cap refused, gives null. `parallel`, `pipeline` and `phase` arrange those calls, and `log` adds a line to the daemon's log. Inside its own process, the script can reach only these calls, its `args` and its `budget`. That makes it deterministic: a replay gives each call the same answer.

Every step is a child of the workflow's own record, not of the owner. `agent_list` leaves the steps out, and `workflow_list` names each running step with its id, which `agent_read` reads. A step can't start a workflow of its own.

The daemon keeps a journal of every call. After a crash of the runner, or a restart of the daemon, it starts the script again and answers each call that already settled from the journal, so a finished step never runs twice.

A step runs on this machine unless its `agent` call names one with `machine`, and that name goes through the same lookup and checks `agent_spawn` uses, so a saved machine works and a typo settles the call as null with the reason. A step on another machine opens there, under the workflow's own record here, and its report crosses the relay as any far child's does.

A step that also passes `isolation: 'worktree'` gets a worktree of its own, built on its machine from the commit recorded at the workflow's start, in a `.bellwether-worktrees` directory beside the repository. That machine must already have the repository at that commit, and Bellwether clones nothing. The step's record claims the worktree, retirement removes it under the usual proofs, and the workflow's end event names each worktree it kept, once, with the reason.

The caps come from `workflows.json` beside the machine's `config.json`, in `~/.config/bellwether` unless `BELLWETHER_CONFIG` names another document: `maxSteps`, `maxConcurrent` and `wallMinutes`, 20, 4 and 240 when the file leaves one out. A start can lower each one with `max_steps`, `max_concurrent` and `wall_minutes`, and never raise it. A call past a cap settles as null, with the reason in the journal.

A `label` names one running workflow of its owner, so `workflow_start` refuses a label that one of the caller's running workflows already has, and names that workflow. Once that workflow ends, a new one can take the label, and `workflow_list` and `workflow_stop` then read the label as the running one.

The owner hears of the end once, as a `workflow` event with the script's return value or its error. That holds after a return, a throw and a `workflow_stop` alike.

When the owner leaves, its running workflows need a decision. `agent_stop` and `request_retirement` take `workflows: "stop"`, and the daemon then stops each one with its steps before it writes the retirement. Without that argument, the daemon refuses the call and lists each workflow, and it doesn't write anything. `agent_move` and `agent_teleport` refuse to carry a child while one of its workflows runs, because a workflow stays on its owner's machine.

A workflow runs on the machine of the session that started it, so a child on another machine has its workflows in that machine's daemon. `agent_stop` asks that daemon first. Unless you pass `workflows: "stop"`, the daemon refuses and names each workflow. With it, the daemon marks the owner and stops nothing yet. It gives that mark a bound: one relay read, plus the stop's own window after the answer.

After every local check passes, the far daemon lists its workflows again and stops them. The mark ends with the retirement's write, or with a stop that fails. Only then does the tab close, and a machine that doesn't answer stops nothing. A machine older than the release that brought this check has no workflows, so the stop goes on.

A session that retires or stops can't start a workflow meanwhile. Its daemon holds it from the check that lists its workflows until it records the retirement or refuses it. On a far machine, the hold ends at the bound its parent sends.

`workflow_start` refuses `name` and `schema`. A saved script and a result's schema come with [#718](https://github.com/elecnix/bellwether/issues/718). [design/workflows.md](design/workflows.md) gives the design.

## Finding an agent

Give `search_agent` keywords in `query`, and it returns the live agents that match, best first. It asks the herdr server on this machine and on every saved herdr machine for their agents, tabs and workspaces, so a caller never reads herdr's JSON. `machine` limits the search to one machine. `limit` sets how many results appear: 5 by default, at most 50.

For each pane herdr lists, Bellwether adds what it knows about that pane. On this machine, the child records supply its child ids and names. Its session's knowledge entry adds the agent's own paragraph, with its repository and branch. Each session's signing handle comes from the identity line its harness injects at the start of the transcript. The caller's peer book records whether the caller has the agent's address.

A session started by hand has no record, so Bellwether reads its handle from the transcript of the session herdr reports, on the machine that runs the session. Each saved machine's daemon sends back the handle alone over the relay connection. The reply ends by naming each machine that did not answer, and each whose daemon could not read handles. Those machines' agents still match on every other field.

Only Claude Code and pi inject that line. Bellwether leaves the handle out when the transcript is missing, unreadable or lacks the line, and never infers one from a name, a tab label or the environment.

The ranking is BM25 over these fields, with a weight for each:

| Field | Weight | What it holds |
| -- | -- | -- |
| tab | 3 | the herdr tab label |
| name | 3 | the name that herdr reports for the agent, each name a child record or the knowledge entry gives it, and the signing handle |
| id | 3 | each child id, the signing handle, the harness session, the pane, the tab and the knowledge entry key |
| place | 1.5 | the folder, the repository, the branch and the workspace label |
| knowledge | 1 | the paragraph from the `knowledge` field of `agent_patch` |
| machine | 1 | `local`, or the saved machine's label |
| kind | 0.5 | the harness, and the terminal title |

A name or an id says who an agent is, so it weighs more than a word in a paragraph, which only mentions things. Bellwether splits each value into its words and also adds each whole value as a further token. When a query word matches a whole value, such as a child id, a session id or a signing handle, only that agent matches, and its parts do not also match other agents that share them. Any query word with a dash, a dot or an underscore that matches no whole value matches only an agent that has every one of its parts, so an unmatched handle doesn't match every agent whose name shares its `cc` prefix. Equal scores sort this machine first, then by machine and pane.

Each result lists the agent's name, harness, status, machine, pane, tab label, signing handle, score and the fields that matched. Its `reach:` line says how the caller can contact the agent:

- `this is you`, for the calling session;
- `your child`, with its child id, which `agent_send` and `agent_read` take;
- `your peer`, with the address `peer_send` takes;
- neither, naming the session whose registry holds it as a child, with the `agent_peer` call that asks the agent to link. `peer_send` reaches the agent once it accepts;
- neither, with no session holding it, with that same `agent_peer` call, and the target `agent_adopt` takes to make it the caller's child.

[liberation.md](liberation.md#asking-to-link) gives the request, the answer and the limits on asking again.

`search_agent` skips an agent that has exited, because no pane remains to message. `bellwether knowledge search` still finds its entry, and `agent_spawn` with `resume` set to the entry key brings it back, as [knowledge.md](knowledge.md#a-consultation-from-a-session) describes. The listing and the handle read of each machine share one 8 s deadline, so Bellwether names each machine that does not answer within it at the end of the reply and keeps searching the other machines. Knowledge entries live on this machine, so an agent on another machine matches by its paragraph only when this machine has its entry.

## Adopted sessions

An agent that a person or a script started has no child id, but its session can still run Bellwether. pi loads the extension when pi's settings list Bellwether's package. Claude Code loads the server from Bellwether's plugin, or from an entry under `mcpServers` in the user settings.

That adapter connects to the daemon on its own machine. It says which herdr pane it runs in and which harness session it is. Until something adopts it, it offers the parent tools only.

Once adoption takes that pane, the daemon on the pane's machine sends the adapter a new tool list, and the list now has `parent_report`. The daemon sends it over the adapter's open connection. Claude Code hears `notifications/tools/list_changed`, and pi registers the new tool. A report from that session goes to the parent that adopted it.

A message from `agent_send` enters that session over the same connection when its adapter takes messages. The pi extension takes them in any session from 0.1.8 on. Claude Code puts a server's message in a session only when the session started with that server as a channel. The server reads Claude Code's command line, and takes messages from 0.1.9 on when `--channels` or `--dangerously-load-development-channels` names `plugin:bellwether@…` or `server:bellwether`. Without that flag, `agent_send` types into its pane, and the reply says why.

Claude Code starts its servers before an interactive `--resume` picks a session, and keeps them across a `/resume`. So from 0.1.9 on, the server reads the session Claude Code shows now from `sessions/<pid>.json` in Claude Code's config directory, and says hello again when it changes. A session resumed into the adopted one keeps `parent_report` and its messages.

An adopted session can call `parent_report` only if it loaded a Bellwether adapter at its start. The operator's own configuration loaded an adapter into the session of a pi, Claude Code or omp child. In that case the child reports at once. Without an adapter, the record keeps `noAdapter` with the reason. A hello from the pane or a report clears it, and `agent_list` prints `no adapter`. A hello from an adapter in its pane, or a report from the child, removes it. A harness that reads its Bellwether server from a file a spawn writes for one child cannot gain one while it runs, so `agent_adopt` refuses its pane before it writes anything.

On the same machine, the daemon finds the parent by the pane. On another machine, the daemon there finds the claim that the parent left at the adoption. It keeps the report in its relay outbox for the parent's daemon to collect.

The adoption compares the harness session in the pane with the one the adapter names. herdr reuses a pane id once its agent ends, so a later session in the same pane doesn't get a parent.

An adopted child stands for the session herdr reported when the parent adopted it. When herdr reports another session in that pane, after a `/clear`, a `/resume` or a reused pane id, the child exits and keeps the adopted session on its record. The exit event gives the new session, and `agent_list` shows `pane <id> went to session <id>`. To watch the new session, adopt the pane again. When the first session comes back to the pane later, adopting the pane gives back the first child id. A session resumed by hand in another pane gets its child id back too, from `agent_adopt` on that pane. Its record moves there, and the reply gives the pane that ran the session before.

An adopted child that quits in its open pane waits there for its session, and it comes back as the same child when that session runs there again. herdr reports the agent before its harness reports the session, so the hello from the resumed session's adapter is what brings the child back. `agent_send` then puts the message in that session, with no second adoption.

A resume changes how the parent holds an adopted child. `agent_spawn` with `resume` starts the harness in a tab Bellwether opens, so from then on the child counts as one Bellwether started. A `/clear` there keeps the same child under the new session, retirement may remove its worktree, and `agent_restart` and `agent_teleport` accept it.

The record keeps `origin: adopt`. When the session comes back under an adoption, by hand or through `agent_adopt`, the child counts as adopted again. A child that another parent adopts belongs to that parent by the same rule.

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

### A session with no adapter that starts its own children

A session holds the tools it loaded at its start, so one that began before its settings loaded Bellwether's adapter never gains `agent_adopt`. Its own shell can still adopt a pane. `bellwether adopt <pane> --child <child id>` takes the session's own child id. That id proves which session asked, as it does for `bellwether report`, and a command that gives another session's id goes no further. A session's own children belong in its own registry, not in its parent's, so the tree keeps the parents it had, and the parent reads the new child beneath it in `agent_list`, under `Children of your children`. `bellwether list --parent <registry id>` shows that registry from any shell.

No watcher covers the new child until the session's own adapter connects, because a watcher belongs to a session connected to the daemon. Its record stands either way. The reply says so rather than promise events that never arrive.

The verb works where the session runs, because its own registry is there. A session that runs on another machine has its registry there too, and the command refuses it by name: run the adopt on that machine.

## Messages to a child

`agent_send` with `text` puts the message into the child's session when the child's harness offers a way in. When it offers none, Bellwether types the message into the child's pane. A spawn with `resume` that finds its child alive takes the same path, and so does a depth grant. Bellwether writes the grant to the child's record before the child hears of it. So the delivery path changes how the child learns of a grant, not what the grant means.

A name that belongs to a peer rather than a child takes the message to that peer's session, and Bellwether types nothing. The reply opens with `is a peer, not your child`, the freeing and the address, and it reports only a read that the peer's adapter sent. Keys go nowhere for a peer. [liberation.md](liberation.md#messages-between-peers) gives the pair's token and the refusals.

| Kind | How the message arrives |
| -- | -- |
| `claude` | in the session, as a channel notification from the child's own Bellwether server |
| `pi`, `omp` | in the session, through the Bellwether pi extension's `pi.sendMessage` |
| `codex`, `cline`, `kilo`, `opencode` | typed into the pane through herdr's `agent.prompt`, because each loads Bellwether as an ordinary MCP server, and its MCP client takes no message from a server into the session |

Even a `claude`, `pi` or `omp` child can receive a message in its pane. That happens in four cases:

- The child is `blocked`. The dialog comes back in the reply, and no text goes into the pane.
- No Bellwether session of the child holds a connection to this daemon.
- The child is an adopted session whose adapter takes no message, and the reason names that adapter.
- The child's Bellwether channel drops its messages. A start finds that when the adapter received two copies of the brief and the model left both unread, while a copy typed into the pane started a turn. The record keeps the finding until a restart starts a new run, and `agent_list` and `bellwether doctor` name it ([#837](https://github.com/elecnix/bellwether/issues/837)).

A child on another machine takes the same paths. When no session there holds the message, the daemon on that machine types it into the child's pane after the gate below. The parent's daemon types nothing for that message. When that machine cannot gate, the message remains undelivered and the reply gives the machine. [remote-machines.md](remote-machines.md#messages-to-a-child-there) gives the cases.

The reply gives the reason for the pane fallback. Each message takes exactly one of the two paths.

Before it types a message into a pane, Bellwether reads the pane through herdr. herdr reports the child `idle` or `done`, a dialog doesn't sit on the screen, and the input box reads EMPTY or GHOST. A suggestion the harness drew faint reads GHOST, so it doesn't block a message, and a pane where herdr cannot read the screen or the box refuses the message.

When a dialog is up, the reply gives the dialog and the keys that answer it, as the tool description promises, and Bellwether types nothing, so the choice stays the operator's. Bellwether refuses a message and records it undelivered when the child isn't `idle` or `done`, when the input box holds a draft, or when herdr cannot read the screen or the box. A message beside a draft would join that person's text, and Bellwether never types into a pane it cannot read. The gate applies to an adopted session with no adapter, whose fallback is the only path it has. A dialog decides before the child's status does, because herdr can report a child working while a dialog waits in its pane.

A session that holds the message but doesn't answer within 5 seconds keeps it, and herdr types nothing, because a late answer would leave the child a second copy. The reply says so, and a session that reconnects receives the message again.

A closed connection works the same way: herdr types nothing when the session's connection to the daemon closes between the push and its answer.

A busy child takes a session message after the tool calls in flight and before its next model call. Claude Code queues a channel message the way it queues a typed prompt. The pi extension steers it with `deliverAs: 'steer'`. An idle child starts a turn on the message. Typed input waits for the turn instead: a `working` child takes no typed message, so send it once the turn ends.

The child record keeps the newest 20 messages. Each entry records its id, its path and, for a typed message, the reason. `agent_list` prints the newest three per child.

A session message counts as read once the child's model has it. Claude Code reports that when the transcript records the channel message, and pi reports it at `message_end`. Bellwether can't tell when a model reads typed input, and `agent_list` says so. Until then, the message shows as unread.

An `agent_send` error always matches the child record (issue #234). When herdr's `agent.prompt` fails after herdr received the request, as on a timeout, herdr may have typed the text already. The record then keeps the message as in doubt, and the error gives its id: read the pane with `agent_read` before you send it again. When the connection to herdr's socket fails, herdr never received the request, so the record marks the message undelivered, and the error says that sending it again types it once. When herdr answers `agent_not_found`, it doesn't detect an agent in the child's pane and typed nothing, whether a program or the shell runs in front. The record then marks the message undelivered with herdr's words, and the error gives the pane (issue [#735](https://github.com/elecnix/bellwether/issues/735)). A run still starting is the exception. During the child's start, the same answer means herdr hasn't listed the harness yet, so the line waits for herdr to list it and goes then. Only past the start's bound does the send refuse, and the error says the harness never appeared in the pane. Bellwether never types into such a pane by another route, because herdr can't tell which program runs there.

A child session that reconnects takes its unread message again, after a daemon hand-over or a restart of its server. Before it resends, the adapter checks the session's history, so the model never sees the same message twice.

If a child exits before it reads a message, Bellwether raises an exit event identifying the message, and the record marks the message undelivered.

### What happened to a message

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

### The brief

A `claude`, `pi` or `omp` child starts without a brief on its launch line. After the harness starts, Bellwether waits for herdr to detect it. Startup questions come first: a session that waits on one can't read a message, so the spawn answers them before anything else. Bellwether then sends the brief through the child's own Bellwether server or extension, the same path `agent_send` takes. It waits up to 30 seconds for that session to connect, then up to 5 seconds for the adapter to receive the brief. That receipt shows only that the message arrived at the adapter. The adapter connects while its harness is still starting, before the model can take a turn, so a brief can arrive at the adapter and never get through to the model. The Bellwether server for Claude Code waits to send a message until Claude Code has finished connecting to it, because Claude Code drops a message that comes earlier. Bellwether then waits up to 20 more seconds for two signs on the same copy: the adapter reports that the model read the message, and herdr reports the harness `working`. Either sign alone can mislead. A read shows only that the message entered the session, and a redraw or a hook while the brief is in flight reports the same status as a turn on it. Without a read, Bellwether sends the brief once more and says so in the reply. A second copy still unread after another 20 seconds fails the spawn with `BriefNotTaken`, which removes its pane and record. Once the model has read a copy, Bellwether does not send that copy again, even when herdr never reports a turn, because herdr can miss a turn shorter than its status cycle and a second copy would enter the session twice. The reply then says the model read the brief, and herdr never reported a turn. Its pane shows the task itself, not a path to a file.

A brief belongs to the child's session whenever its harness offers a way in. When no session has connected by the end of the 30-second wait, Bellwether holds the brief for it instead of typing it into the pane. The parent's record keeps the message on this machine, and the child's relay record keeps it on that machine. Each daemon offers the message when the session connects. A pane still drawing its startup screen takes keystrokes for an update banner or a first-run question, which is how a brief once vanished while the spawn reported success (issue [#459](https://github.com/elecnix/bellwether/issues/459)). The start then waits up to 20 seconds, the bound it gives a pushed copy, for the session to take the held copy. A session that never connects fails the spawn with `BriefNotTaken`, and the error gives the wait and what Bellwether saw.

Bellwether types the brief into the pane only for a harness with no way in, such as `codex`, and for a child whose machine runs a Bellwether that predates `hold`. The reason on the record says which. When the brief goes into the pane, the spawn waits up to the same 20 seconds for herdr to report a turn after the typing, which is the one sign that the harness submitted it. A turn that doesn't come fails the spawn with `BriefNotTaken`, and the failed spawn closes its pane. The spawn fails as well when the harness exits first, quoting the line it printed. A failed spawn doesn't keep a record, so nothing claims that the brief arrived. Bellwether never types a brief at the shell a harness left behind. When the brief goes untaken, Bellwether reads the child's pane once and quotes the last lines on its screen, so a harness stopped on a question the start does not answer names that question instead of only the wait that ran out.

`codex`, `cline`, `kilo` and `opencode` keep a one-line pointer to the brief file as the first prompt on their launch line. Those harnesses don't take a message in their sessions. Each one's store shows the session with that prompt, which proves the brief arrived.

A brief for a child that opens a pull request points at [the rules for a child's pull request](child-briefs.md), which set out the work between a green pull request and a merged one, so a brief can point at one page instead of repeating it.

The child record keeps each brief's delivery on the brief, at `children[].briefs[].delivery`, and not on the child. Each resume that brings a prompt adds a brief, and each brief can take its own path. `agent_list` prints each child's newest brief and how it arrived, under a heading that gives that record path.

Each entry under `briefs` records how the brief arrived as `delivery`: `session` with the adapter that received it as `via`, `keystrokes` with the reason, or `launch` with the reason. In a `session` entry, `receivedAt` records when the adapter received the brief, `readAt` records when the model read it, and `takenAt` records when both the read and the turn had arrived, with `takenBy` set to `turn`. A brief whose session had not connected carries `held` with the reason and no `receivedAt`. When the session takes it, `readAt` and `takenAt` record its read and its turn. A `keystrokes` entry carries `takenAt` and `takenBy` set to `turn` when herdr reported a turn after the typing. Before 0.1.10, either sign alone settled a brief, so an older delivery can say `read` with no turn. If the brief went twice, `resentFrom` names the first message. The reply keeps the two facts in their own words: the adapter *received* the brief, and the model *read it and began a turn on it*. A brief sent as a message also appears under `messages`, marked with its number, so `agent_list` shows when the model read it. The spawn's reply says which path carried the brief. The brief file stays on disk, so a parent can read it again.

A resume that brings a brief delivers it the same way, once. When the new brief includes an earlier one the child never read, the session isn't offered that earlier message again. A restart doesn't send a brief. That session already has the one it took, and a session that reconnects before its model reads the brief receives it once more, like any unread message.

## Workspaces

A child opens in your own herdr workspace unless the spawn sets `workspace` to another one. The value `"new"` asks herdr for a workspace of the child's own, labelled with the child's name, or with `workspace_label` when you pass one. The child runs in that workspace's first tab, so no empty shell sits beside it.

Its own children open in that workspace too. Each session's children default to its own workspace, so a whole subtree stays out of yours.

Any other value identifies an existing workspace, by id and then by label. A name that doesn't match any workspace fails the spawn before Bellwether writes anything, and the error lists the workspaces there. A label that two workspaces share fails the same way. `"new"` always means a new workspace, even where an existing workspace has the label `new`. A child on another machine gets its workspace on that machine, because `"new"` creates it through that machine's herdr. A workspace id from this machine means nothing there. Passing one fails the spawn. The error identifies the workspace on this machine and lists the ones on the child's machine.

A resume with `workspace` opens the returned child's tab in that workspace on the child's machine. The name resolves as a spawn's does. When no workspace there answers to it, the resume fails before Bellwether writes anything. The record and herdr stay as they were. Bellwether refuses the same value for a child herdr still shows alive, because the prompt would only be a message, and a message cannot move a child out of the workspace it runs in.

`max_depth` counts the same in a new workspace as anywhere else.

Bellwether closes only a workspace it created, and only once no tab remains in it. herdr closes a workspace with its last tab, so the close covers a herdr that leaves an empty one. A workspace that still has another tab remains open, and so does any workspace a person made, even an empty one. Bellwether never makes a workspace under the label of a workspace it did not create. On this machine, a child that ran in a person's workspace and finds it gone opens in its parent's workspace, or, when herdr has closed that one too, in a new workspace under the child's name. When a restart, or a resume with no workspace named, brings back a child in a workspace Bellwether made for it, that child gets a new one under the same label once herdr has closed it. A resume whose caller names a workspace goes by neither rule: when herdr closes that workspace before the tab opens, the resume fails rather than create a second workspace with the same label (issue [#450](https://github.com/elecnix/bellwether/issues/450)).

`agent_list` has a `workspace` column, and `bellwether doctor` names the workspace of each live child. Both mark a workspace Bellwether made for the child with `[made for it]`.

## Depth

Depth limits how far a tree of children can grow. Each child has a ceiling: the deepest generation its own descendants may be at. Picture a child at depth 2 with a ceiling of 2. It can't spawn, because the spawn would put its child at depth 3. The depth-0 session sets the tree's ceiling through `max_depth` on its spawns, which defaults to 2. Sessions below depth 0 hand their own ceiling to their spawns, and that ceiling caps any higher `max_depth` they pass along.

A child that needs more depth calls `agent_request_depth` with the number of levels and one sentence describing the work. Calling it returns a request id at once, and the child continues at its current depth. Parents receive the request as a `needs-input` report and answer with `agent_patch`, naming the child as `agent` and the levels in its `depth` field, or `levels: 0` to refuse. Either answer reaches the child as a message.

- Granting a request raises the child's ceiling to its depth plus the levels granted.
- Beyond the parent's own ceiling, a grant becomes a new request to the grandparent. That request identifies the child that asked and gives its reason. An ancestor with room can grant it, and that answer passes down to every child on the chain.
- Over the whole tree, the depth-0 session's ceiling is the limit. Anything above it gets an immediate refusal, which states the ceiling and says that only the person can raise it.
- A refusal doesn't need a reason. Refused children get two options: do the work with fewer children, or ask the person.

The child record stores each grant, recording the granter, the time, the number of levels and the reason. `agent_list` shows each child's depth and ceiling, along with its open requests and grants. Requests and grants both cross machines. From a child whose parent runs elsewhere, a request waits in its own machine's relay outbox, the way a report does, so the parent reads it as a report. Grants to a far child go over the relay link, saved on the parent's record before they leave. On the child's machine, its daemon keeps whichever is larger, the ceiling it stored or the one it gets. Only once that answer arrives does the parent's side record the grant. If it never comes back, the reply calls the grant pending, and the link sends it again each time it comes up, so the child hears of it once its machine holds it. A machine that runs a release before 0.1.36 can't take a grant, and the refusal says so by name.

A forward crosses machines too (issue [#843](https://github.com/elecnix/bellwether/issues/843)). Say a child's own child asks for more than that child's ceiling, and the child's parent runs on another machine. The request then waits in the child's relay outbox, and the parent reads it as a `needs-input` report that identifies the child that asked. Its grant or refusal crosses back and settles the request on the child's machine once. A grant there never passes the child's current ceiling, so the depth-0 session's ceiling still bounds it. The parent saves a refusal before it sends it, as it saves a grant, so a lost one goes again when the link comes up. A parent machine that runs a release before 0.1.39 can't take a forward, and the child's own machine refuses it by name.

### A freed agent's ceiling

A freed agent sets its own depth ceiling, because its former parent stops answering `agent_request_depth`. The freeing copies the ceiling from the child record onto the agent's own record, so the agent can still spawn as deep as before. To go deeper, the agent calls `agent_patch` with `depth: {"levels": n}`, or `depth: n` alone, and no `agent`, and its ceiling becomes its depth plus `n`. Its freeing notice gives that call, and so do its own `agent_list` and the description of `agent_patch`. The tree it left keeps its own ceiling, which the agent's raise ignores. Raises only go up, so one to a depth within the current ceiling leaves the record as it was. Bellwether refuses `levels: 0`, which answers an open request, and an agent's own record holds none. Each raise stays on the agent's own record, and `agent_patch` with no field shows the last one. Spawning past the ceiling fails with the call that raises it. Only freed agents raise their own. Bellwether refuses the raise to any session whose parent still holds it, and that session calls `agent_request_depth` instead, which puts the request in its parent's events as a `needs-input` report. That refusal gives the parent's name and registry id, and when it spawned or adopted the session. An adoption of a freed agent makes it a child again, while its peer book still records the old freeing, so the refusal also gives the time of that freeing (issue [#796](https://github.com/elecnix/bellwether/issues/796)).

## Patching an agent

`agent_patch` changes an agent's metadata in one call. Name the fields you change, and an omitted field keeps its value. A field sent as `null` loses its value, where the schema allows it. The design is [agent-metadata.md](design/agent-metadata.md).

| Field | What it holds | `null` |
| -- | -- | -- |
| `depth` | a parent's answer to its child's depth request, or a freed agent's raise of its own ceiling: `levels`, with `request` and `reason` when you need them. A bare number is `levels` alone. [Depth](#depth) gives the rule | refused, because a ceiling never comes down. `levels: 0` refuses an open request |
| `knowledge` | the four parts of the paragraph a reader finds later. [knowledge.md](knowledge.md#writing-the-paragraph) gives the rules | clears the paragraph and keeps the entry |
| `watch` | `stuck_minutes` and `inactive_minutes`. [Watching a child closely](#watching-a-child-closely) gives what each means | restores both defaults. A threshold sent as `null` restores its own |

`agent` names the target, by the name you gave a child, its id or its pane. Leave it out, or give this session's own name, to patch this session itself.

| Field | This session, about itself | A parent, about its child | A parent, about a child on another machine |
| -- | -- | -- | -- |
| `depth` | refused: ask with `agent_request_depth`. A freed agent raises its own ceiling, as [A freed agent's ceiling](#a-freed-agents-ceiling) gives | allowed | allowed, over the relay link to that machine |
| `knowledge` | allowed | allowed, and the entry says the parent wrote it | refused: that machine's daemon stores the entry |
| `watch` | refused: the thresholds are your parent's record of you | allowed | allowed, because the thresholds are on the parent's record |

`agent_patch` has no `name` field yet, and it refuses `name` and any other field by name. It checks every field before it writes any, so a refused call doesn't change the record, and the refusals of one call arrive together. It then applies depth, knowledge and watch in that order. The reply opens with one line that gives the target and what each field did. A call with no field reports the target's depth, knowledge and watch, and doesn't change them.

`agent_patch` took over `agent_grant_depth`, `agent_watch` and `knowledge_write` in 0.1.36, and none of the three is in the tool list from that release. An adapter older than 0.1.36 still calls them. The daemon translates each such call into the patch and keeps the old meaning, so a threshold that an old `agent_watch` sent as `null` keeps its value. An adapter from 0.1.36 on that sends one of the three names gets a refusal that gives the field to use.

## Events a parent receives

Each event below starts a new turn for the parent. herdr reports the state, and Bellwether then waits out the settle time.

| Event | Signal | Settle |
| -- | -- | -- |
| report | The child calls `parent_report`. | none |
| idle | herdr reports `idle` or `done` for a new turn, no `done` or `needs-input` report covered that turn, and no dialog is open. The text is the last message of the turn, or the error that ended it (see [A turn that failed](#a-turn-that-failed)). | 5 s |
| blocked | The child waits on a dialog. herdr reports `blocked`, or a pi child says a dialog is open. When herdr reports `idle` or `done`, the screen can also show one. Claude Code's startup questions don't count, nor its read and dangerous-rm questions in a child Bellwether started, because Bellwether answers them. | 3 s |
| stuck | The child's harness shows one tool call open past the threshold, whatever herdr reports, and the event gives the tool, the call's command and how long it has run. Or herdr has no status for the child and its turn has been quiet past the threshold, and the event gives herdr's status, the transcript's size and growth since the last look, and how long the child has been quiet. A working child outside any call is mid-turn and never stuck. The `inactive` event carries that news. | 10 min |
| inactive | No status change, output, new turn or report for the child's inactivity threshold, which the `watch` field of `agent_patch` changes on a live child. | none |
| exited | The pane exits or closes, or the harness ends and leaves its pane open. | none |
| resumed | A plugin a person trusted brought the child back without this parent asking, such as for an answer on a card ([authority](authority.md#the-landing-of-a-resume-on-request)). The text gives the plugin, the card and the pane. A parent that runs nowhere then reads it once it comes back. | none |
| schedule | A scheduled job of this session held because it cannot tell whether its agent still runs, or paused after three spawns in a row ended without a report ([scheduled spawns](design/scheduled-spawns.md)). It gives the job rather than a child. | none |
| mute | A live child on this machine doesn't have a connection that offers `parent_report`, a minute after the daemon started, refused the child's hello, or saw its last such connection close. See [A child that cannot report](#a-child-that-cannot-report). | 1 min |
| unreachable | The daemon on the machine of a far child stopped answering its ping, while ssh still forwards and its socket accepts connections. The event specifies the machine and every far child left unobserved there, and gives when it last answered and why it is silent. A timeout never brings the parent's own subscription back. See [remote machines](remote-machines.md#dialogs-and-the-end-of-a-pane). | none |
| reachable | That machine answers again. The event names it and its far children, and tells the parent that verdicts waiting there now arrive. | none |

A harness can end and leave its pane open on the shell that ran it, as pi does when it can't read its brief. herdr then releases the agent, and the parent gets `exited` at once. When the harness ends before herdr ever detects it, herdr keeps it as pending. Twenty seconds after the start, Bellwether checks such a child once. If the shell is the pane's foreground process again, the parent gets `exited`. A child that ended before it reported anything gets an `exited` event that says it never started, so a dead child and a child still thinking don't look the same. Bellwether leaves its tab open on what the harness printed: `agent_read` shows that screen, and `agent_stop` closes the tab.

An unread `blocked` or `stuck` event drops out once the child moves on, so a dialog someone already answered never reaches the parent's next turn.

### A child that cannot report

After a restart, a daemon refuses the hello of a live child whose adapter is older than it. A restart can also leave a Claude Code child whose own Bellwether server never connects again, while the plugin's server in that session reconnects without the child id. Either child keeps working while its session doesn't offer `parent_report`, so to its parent its silence looks like the silence of a child that has nothing to say ([#552](https://github.com/elecnix/bellwether/issues/552)). Bellwether calls such a child mute.

The daemon checks each live child on its machine a minute after it starts. It checks a child again a minute after it refuses the child's hello, and a minute after the child's last connection that offered `parent_report` closes. A child is mute when its harness reports through a Bellwether adapter, no start, restart or crossing is under way, and no connection of its session offers `parent_report`. Then:

- its parent gets one `mute` event for that run of the child. The event gives the child, what the daemon saw, and each tool the session no longer offers. It gives `agent_restart`, which starts the harness again in its pane with this machine's adapter, and the shell report the child can use until then.
- `agent_list` shows `cannot report since <time>` in the child's row.
- `bellwether doctor` prints one `mute:` line for the child.
- the daemon's refusal of the child's hello says that its adapter predates the daemon. It gives what restores the channel, and the `bellwether report` line that works meanwhile.

The mark goes once a connection of the child offers `parent_report` again, and every new run of the child clears it. An adopted child that never had an adapter keeps its `no adapter` mark instead, because its parent read that at the adoption. A child on another machine is for that machine's daemon to check, and this release doesn't carry the finding across the relay.

### A turn that failed

Sometimes no answer comes, and the turn ends on a provider error instead. A key can be missing or refused. A token can expire, and a provider can answer 5xx. A harness writes that turn to its session file as an assistant message. pi sets `stopReason` to `error` with an `errorMessage`. Claude Code writes a synthetic message flagged `isApiErrorMessage`, with the provider's line as its content. Bellwether reads the failure from the transcript before the `idle` event goes out.

The record keeps the failure as `turnFailed`, with the moment, the provider's own words, the provider and model where the harness names them, and whether the provider refused the credential. `agent_list` then shows `last turn failed` in the child's state column, or `last turn failed (auth)` for a refused credential. So a child whose every turn fails never reads as idle and well. A later turn that finished clears it, so the record always speaks of the newest turn.

The `idle` event for that turn leads with the failure instead of an answer, then quotes what the harness reported. It also tells the parent what to do. Start the child with the credential its provider reads, on the route whose launcher supplies it. Or give the child a provider and model whose key its shell holds. Bellwether reads the failure only for a child on this machine, because a child elsewhere keeps its transcript on that machine's disk.

### One event per turn

The parent hears about each turn once. When a child ends its turn with a `done` or `needs-input` report, the parent gets only the `report` event. A `progress` report leaves the turn open. One `idle` event still follows when that turn ends, and it quotes the turn's own last message, from the transcript or the screen, never a report.

When a child has not called `parent_report` since its latest start, resume or adoption, its `idle` event says so in the first line: `builder (w1:p3) went idle after 4 min, and it has not called parent_report since it started at 2026-11-27T14:02:10Z:`. A harness that refuses the child's report ends the turn like a quiet finish, and so does a model that never calls the tool. Read the child with `agent_read` to learn which.

That clause states the fact without a reason, because the child record doesn't keep one, and it doesn't wake the parent a second time.

Its limits:

- An adopted child counts from its adoption, so a report it sent to another parent before then doesn't count.
- When the daemon reads a report after the `idle` event settled, the report arrives as a `report` event of its own, and the earlier `idle` event still carries the clause.
- When a harness doesn't keep a transcript, the clause comes before the screen lines, which may be all the parent has to read.

Bellwether compares each finished turn with the last turn it told the parent about, not with herdr's current status. The child record keeps that turn as `turnNotified`, with the pane that ran it, so herdr repeating a status doesn't resend the turn. Nor does a later snapshot of the same turn, or a daemon that takes over. An adopted child starts from the turns its pane had already finished, and its first event is the end of its next turn.

A restart, a resume, a move or a teleport gives a child a new pane. herdr numbers each pane's turns separately, and the parent has already heard about every turn from before the crossing. In the new pane:

- The parent hears nothing until the child works there, even when herdr marks the resumed session's first screen done.
- The record keeps that starting point as `turnBaseline`, so a daemon that takes over in between keeps it too.

When herdr ends a turn without a number and gives the number a moment later, the parent gets one `idle` event for that turn, not two.

For the same child, a newer event replaces an older unread one, except for a report, which stays until the parent reads it.

### A child waiting on a dialog

A `blocked` event names the dialog in one line of at most 100 characters, such as `Bash command: Do you want to proceed?`, so a parent can tell a trust question from a permission question. `agent_read` shows the whole screen. Bellwether never approves a permission: that is the operator's decision. To answer such a dialog, the parent sends keys with `agent_send`, or a person types in the pane.

### Questions Bellwether answers for a child it started

A Claude Code child starts with its reads settled. Its settings file lists the Bellwether home, which holds its brief, as a directory the session may read beside its working directory: `permissions.additionalDirectories` for the file tools, and `sandbox.filesystem.allowRead` for sandboxed shell commands. So the child never asks whether it may read its own brief, on any machine. Claude Code adds the operator's own settings to these lists, so a machine can let a child read more, but none can take the home away. The operator's home and other checkouts stay outside the list.

The read set is what a child reads without a question. It is not a limit. Whether Claude Code asks about a read outside the set depends on the machine, and Bellwether can decline only what Claude Code asks. In auto mode, Claude Code 2.1.332 offers the question only until the machine has shown it once, which it records as `hasSeenAutoModeOutsideReadPrompt` in `~/.claude.json`. A machine can also allow such reads in its own settings. On such a machine a child reads outside its set without asking. With nothing on the screen to answer, Bellwether stays out of it: the record and the parent's events show only what the child itself says about the read. A live check on 2026-11-27 showed it: a child whose set named one skill directory read a file in another, with no dialog. No settings file controls that flag, so the same child can ask on one machine and read freely on another.

On a machine that still asks, Claude Code can put either of these to the child while it works, and Bellwether picks a No for it:

| Question | Answer | Why |
| -- | -- | -- |
| `Allow this read outside the working directories?` | `No, and ask again next time` | The read is beyond what the launch gave the child. The other No would save a block into the operator's settings, and both Yes answers grant the read. |
| A shell command under `Dangerous rm operation not ruled out` | `No, and tell Claude what to do differently` | Claude Code's parser could not rule out a dangerous rm. Only a person approves such a command, never Bellwether. |

A declined read doesn't end in a page. The child hears No and finds another way or ends its turn. If it reaches for the same path again, Bellwether declines it again and counts it. So on such a machine, a brief that needs a path outside the floor has to say so at launch. `agent_spawn` takes `reads`, a list of absolute paths the child reads beside its worktree and the Bellwether home. A path is a directory with everything under it, or one file. Its launch settings list each one, and a resume keeps them. `agent_restart` takes the same `reads` for a child that already runs, replacing its list on the same session, and `[]` clears it. Bellwether refuses the filesystem root, the operator's home and any directory above it, and a path written with `~`. It also refuses `reads` for a harness whose launch takes no read set.

The answer goes on the child's record under `decisions`. Each entry keeps the question as the screen asked it and the option chosen. It also keeps the keys sent, in order, with the time and the part of Bellwether that answered. Each entry has an `outcome`. Both questions above record `declined`, and a declined read also keeps the `path` that the dialog showed. No `blocked` event goes out. The parent's next event about the child names the answer under its first line. A declined read leads with the path and with the field that widens the set: `Bellwether declined builder (w1:p3)'s read of /srv/other/eslint.config.js: …. If the brief needs that path, widen the child's read set rather than send the instruction again: agent_restart with reads ["/srv/other"] keeps its session, and agent_spawn takes the same field.` The second decline of one path adds `This is the second time Bellwether declined that path for it, so the brief needs it.` A declined command reads like this: `Bellwether declined for builder (w1:p3): the dangerous-rm question, "Do you want to proceed?", answered "No, and tell Claude what to do differently" (keys 2). It declined the shell command, which Claude Code could not prove safe and asks a person to approve. The child was told No and goes on without it; tell it another way with agent_send.` The entries live in the parent's registry, not in the worktree, so retirement leaves them in place. When the parent hasn't heard of a decline yet, the child's `exited` event carries it. A spawn's reply lists any answer it gave during the start. Claude Code tells the child that the answer was No, and the parent can suggest another way with `agent_send`.

A startup question that Bellwether doesn't know fails the spawn within a second. The error quotes the question, and Bellwether closes the tab and removes the record, as for any failed spawn. When a question that matches no entry comes while the child works, the parent gets a `blocked` event, as before.

A pi child starts with its folder approved. pi 1.6 stops on `Trust project folder?` when the working directory, or one above it, holds `.agents/skills` or project pi settings, and it asks before `session_start`, which is when the Bellwether extension connects. A child stopped there stays before its daemon hears anything, so its brief waits out every bound and the spawn fails with `BriefNotTaken` (issue [#508](https://github.com/elecnix/bellwether/issues/508)). The launch passes pi's `--approve`, which accepts the folder for that process and doesn't save a decision, so the question comes to a child Bellwether started and to no other. It goes on the launch line of a spawn, and on the resume or restart of a child Bellwether spawned. An adopted pi child carries none of it, because its session and pane are the person's, and neither does another harness.

Bellwether never answers a dialog in an adopted child's pane. Someone else started that session under settings Bellwether didn't choose, and a parent types only into panes it started. The parent gets a `blocked` event for each of its dialogs, including the two above.

herdr reports `idle` for a harness that waits on a dialog it never reported, so Bellwether checks three sources before it sends `idle`:

- A pi child's own Bellwether extension tells the daemon when pi opens and closes a dialog, from pi's `ui_prompt_start` and `ui_prompt_end` events, which pi 0.84.4 added. That covers any dialog an extension raises through `ctx.ui`.
- A Claude Code child starts with settings of its own, passed with `--settings`, that add one `Notification` hook. Claude Code runs it for a permission dialog (`permission_prompt`) and for an MCP server's form or link (`elicitation_dialog`, `elicitation_url_dialog`), about 6 s after the dialog opens if nobody answered it first. The hook tells the daemon, and the `blocked` event carries Claude Code's own line, such as `Claude needs your permission to use Bash`. The record keeps the dialog open until herdr reports the child working again, or leaving `blocked`. The settings add to the operator's `~/.claude/settings.json` without editing it, and since the hook doesn't print a decision, the dialog waits for the operator. A route that supplies a settings document of its own merges that document into this file, so the child still gets one `--settings` ([settings for a harness on a route](routes.md#settings-for-a-harness-on-a-route)).
- When neither source has named a dialog, the watcher reads the screen once before it sends `idle`. It recognizes a selection list with a marked option, or a y/n question, near the bottom of the screen. It also recognizes Claude Code's account-mismatch question, whose two unnumbered choices have no confirm or cancel hint, and reports it as blocked when herdr says the child is idle or done. Bellwether never answers it: which account a session uses is the operator's choice.

The screen check has four limits:

- It misses a dialog with no marked option, such as a free-text box, apart from the account-mismatch question above.
- It reads the screen once per turn, so it misses a dialog that opens after `idle` went out. The Claude Code hook reports that one.
- A dialog it found counts as open until herdr reports a new status, even after someone answers it.
- A finished answer that ends in a y/n question reads as a dialog.

A child on another machine has neither the pi notice nor the hook, because each reaches only the daemon on the child's own machine, so its dialogs come from the screen.

A child that answers its dialog and works on stays in the same turn. Closing the dialog doesn't send an event, and the parent gets one `idle` event when the turn ends.

### Text a child's harness suggests

Claude Code shows a suggested next message in its input box, and Codex shows a placeholder there. Both draw that text faint. herdr's plain text read drops the styling, so a suggestion looks like a message somebody typed. Bellwether reads every screen in herdr's ANSI format, and it treats faint text as a suggestion and never as content.

- Bellwether first checks whether a question is on screen, and it reads every line for that, faint ones too, because a dialog often dims the options it has not selected. The selection marker and a `(y/n)` question must be solid, though. A faint `(y/n)` suggestion in the input box leaves the child `idle`.
- A screen with a question on it has no input box. Its `❯` line is the selected option, so it never reads as a draft or a suggestion.
- The spawn walks to an accepting option even when the dialog dims it, and it presses Enter only when a solid marker is on that option. A faint line is never a startup answer or a fatal error.
- A screen that a parent reads leaves faint text out. This covers `agent_read`, the screen lines in a `stuck`, `inactive` or `idle` event, the dialog after a refused `agent_send`, and the screen `agent_stop` shows. The parent never sees the words of a suggestion.
- That screen ends with one line about the input box. `Input box: EMPTY.` means nothing is in it. `Input box: GHOST.` means it holds a suggestion that nobody typed. `Input box: DRAFT.` means someone typed the text on its line and did not send it. Typed text beside a faint tail counts as a draft, and the screen shows the typed part.
- When a dialog covers the box, or the screen has no box, Bellwether omits the line. An older herdr that answers without styling gives `Input box: unknown.`, because there a suggestion and a draft look the same. An empty box still reads `EMPTY`.

The rule treats every harness alike. A harness that draws nothing faint never shows `GHOST`. Bellwether finds the box with the same method as the herdr skill's `herdr-box-state.sh`. That is the last line that starts with Claude Code's `❯` or Codex's `›`, or, for pi, the lines between its two rules when pi's cursor sits there.

### Delivery to the parent

A busy parent gets each event at its next turn: after the tool calls in flight, before the next model call. For an idle parent, the event starts a turn. Several events from one burst arrive together in one message, oldest first, and an event more than a minute old gets a note such as `(late by 4m34s: it happened at 07:25:46 UTC)` after its receipt.

A report event specifies the path that sent it:

- `sent through the parent_report tool` means the session called the tool.
- `sent from the shell, because no session of this child that offers parent_report is connected` means the child ran `bellwether report`, and no session of that child had the tool. The report proves only that the child had a shell.
- `sent from the shell, although its session offers parent_report` means the child ran `bellwether report` while a session of it had the tool.

The daemon on the child's machine picks the shell line from the sessions connected to it when the report arrives.

The child's `lastReport` keeps the path as `via` and that finding as `toolOffered`, and `agent_list` prints both under `Last reports`.

Bellwether marks an event read once its own message is in front of the model. A shell read of the outbox file under `~/.bellwether/outbox/` shows the same receipts, but it leaves them unread, and the notification still arrives. That file stores the read flag, so a restarted daemon replays only the unread events.

The inactivity threshold defaults to 5 minutes. Pass `inactive_minutes` to `agent_spawn` to change it for one child, from 1 minute to 24 hours. No setting turns this notice off.

A quiet spell repeats its notice rather than sending it once. The first comes at the threshold, and each gap after it is twice the one before, so a child quiet for an hour at the default hears at 5, 10, 20 and 40 minutes. Each gap stops growing at a day. Each notice counts its place, `Notice 3, and the next 20 min after it unless the child moves first`, and the event says how long the child has been quiet when the parent reads it. Output or a report ends the spell, and the next one starts at the threshold again.

Once 15 minutes of quiet have passed, a notice does not wake the parent on its own. It waits for the parent's next other event, or for 15 minutes to pass, whichever comes first. The roster line and the event's own text say when it will arrive. Past that point a child may have finished, and a parent woken for every quiet child has nothing to act on. The short gaps at the start still arrive alone, because a parent set the threshold to hear about them.

Bellwether sends nothing about an idle child that finished its turn, because it is where the parent left it. Only a child that works or waits on somebody gets an inactivity notice, and so does a child on a machine that answers nothing, since that silence belongs to the link.

### The other children

Events mention only the children that changed. For a parent with other children still running, one more line about them can precede the closing line:

```
children 5: 2 working, 1 idle 12m, 1 blocked
```

The first number counts each child that has not exited, including those the message names. Everything else counts the other children by state: working, idle, blocked, unknown. One age appears, on the state of the child that has waited longest, because that number tells a parent whether a call is worth making. The states leave out each child the message names, and the line leaves out each child that exited.

Each child's state comes from its record, read when the alert goes out. A child with a dialog open reads `blocked`, and a child whose turn ended reads `idle`.

Both harnesses share one rule for when an alert gets the line, and the daemon enforces it:

- With no other child running, the message reads as before. A parent with one child never sees the line.
- A line that matches the last one the parent received, ignoring the age, stays out.
- After a line goes out, the next one waits at least 10 minutes, so a burst of alerts gets one line.

A restarted daemon follows the same rule because the parent record keeps the last line and its time as `rosterSent`. Claude Code's channel sends one notification per event, and the line goes on the last notification of a flush.

The inactivity notice handles a quiet child, naming it at doubling gaps so a long quiet reaches its parent without a message per threshold. A late notice arrives with its own event, and it only hints that a call to `agent_list` or `agent_read` may be worth making.

## Watching a child closely

A turn end is already an event. herdr numbers each finished turn, and `idle` follows within about five seconds, so a parent hears every turn boundary without setting anything. [One event per turn](#one-event-per-turn) gives the cases. A child that stops on a dialog gives `blocked` after three seconds.

`stuck` and `inactive` cover the spells that produce none of those events. Bellwether reads both from what the child's turn records, not from its screen. A pi child's extension tells the daemon when a turn starts and ends, when a tool call starts and returns, and when the model answers. For a Claude Code child, Bellwether reads the same facts from the session's transcript, starting where its last read stopped. A spinner, an elapsed-time counter or any other redraw on the screen leaves both clocks as they were.

`stuck` fires in two cases. In the first, the child's record shows one tool call open for longer than the stuck threshold, 10 minutes unless something sets another, and the event gives the tool, the call's command and how long it has run, whatever herdr reports. Each call gets one event. The child record keeps the call's id, so a daemon that starts again reports each call once. In the second, herdr has no status for a child and its turn has been quiet for the stuck threshold. A working child outside any call is mid-turn, and its quiet reaches its parent as an `inactive` notice. `inactive` fires when a child has neither changed status nor produced anything for its inactivity threshold, 5 minutes by default. A model message, a call, a result, a new turn and a report each count. The shortest inactivity threshold is one minute, and no call switches the notice off, so a quiet child still reaches its parent.

A turn that starts resets the clock. Bellwether never counts the wait of a child that waited at its prompt, or that ended its turn to sleep on a watch until the watch woke it.

A full test tier or a build writes nothing for minutes while the screen shows the command and its elapsed time. The `inactive` event quotes the open call, with its command and how long it has run, from the child's record and not from the screen. Bellwether sends it at the earlier of the child's inactivity threshold and its stuck one, so a parent that set inactivity high hears about a long command at the point it would have heard a stall. Once the call returns, the clock starts again.

A child on another machine keeps the screen-only rule for now, because its transcript and its adapter's events stay on that machine. Codex, OpenCode, Kilo and Cline children move their clock by a step stamp their own store keeps, and their events quote no call.

`agent_spawn` and `agent_adopt` set both at the start. The `watch` field of `agent_patch` changes them on a live child and changes nothing else: the next watcher pass reads the new values, and nothing restarts.

| Call | What it sets |
| -- | -- |
| `agent_spawn` | `stuck_minutes` and `inactive_minutes` for the child it starts |
| `agent_adopt` | `stuck_minutes` and `inactive_minutes` for the child it takes on |
| `agent_patch` with `watch` | either threshold, on a child that already runs. A threshold sent as `null` goes back to its default, and `watch: null` restores both |

The child record keeps both. `agent_list` names each child whose thresholds differ from the defaults, and a daemon that starts again keeps them. On a child that has exited, the patch records the values for when it runs again.

Lower a threshold on one child when you need that child's quiet turns to reach you sooner, and leave the others at the default. Set a low threshold and you promise to wake for it. With a dozen children at a tight value, each quiet spell produces a message, and the child that matters arrives among eleven others. Watch one child closely. Watch every child closely, and no child stands out.

## A child's environment

A child started by `agent_spawn` gets these variables, for its own scripts and for the `bellwether report` command, which reads `--child` from `BELLWETHER_CHILD` when the flag is absent. A report from that command says `sent from the shell` in its event, so a parent can tell it from one the session sent through `parent_report`.

| Variable | Meaning |
| -- | -- |
| `BELLWETHER_PARENT` | the parent session's registry id |
| `BELLWETHER_CHILD` | this child's record id |
| `BELLWETHER_CHILD_NAME` | this child's name |
| `BELLWETHER_DEPTH` | how many levels deep this child sits |
| `BELLWETHER_HARNESS` | `pi`, `claude-code`, `opencode`, `codex`, or `other` |
| `BELLWETHER_ROUTE` | the route of the tab this child started in, absent for a bare child. A session reports it with every call, so a child of its own inherits the route even when the record of that session is on another machine ([routes.md](routes.md#a-bare-pi-child-inherits-its-parents-route)) |
| `BELLWETHER_ROUTE_TIER` | the tier passed to the launcher, when the route sets one |
| `BELLWETHER_ROUTE_KEY_FILE` | the key file the launcher runs under, when the spawn passed one. Only the path, never a value |

A pane herdr moves keeps the `HERDR_PANE_ID` its shell started with. A tool call from that session passes the pane's old id, while the child's record has the new one. The daemon accepts the call when herdr resolves both ids to the same terminal. It then writes the id herdr reports now onto the record. Ids that resolve to different terminals still refuse. That refusal gives the line that works from the child's shell, `bellwether report --child <child id> --status done --text "<what it did>"`.

## The agent tree

`bellwether ancestry AGENT --json` prints the ancestors of one agent, nearest first, and marks which of them still run. A program that needs the tree runs this command instead of reading the files under `~/.bellwether`, whose layout can change in any release. The JSON in this section is the interface, and its fields keep their names and meanings. A change that would break a reader raises `schema`.

`AGENT` takes the form `<harness>:<session>`: `claude:<session id>` for Claude Code, `pi:<session id>` for pi, and the kind for another harness, such as `codex:<session id>`. A pi session file path works too, and the command reads the id from its name. A bare value matches a child id or a session of any harness.

The command queries the daemon on this machine and never starts one. It exits 0 whenever it prints an answer, including `unknown` and `stale`, and exits 1 when the argument is missing.

```json
{
  "schema": 1,
  "query": "claude:claude-leaf-session",
  "stale": false,
  "source": "daemon",
  "status": "known",
  "agent": {
    "agent": "claude:claude-leaf-session",
    "harness": "claude-code",
    "session": "claude-leaf-session",
    "childId": "leaf000000000001",
    "childName": "name-leaf000000000001",
    "registryId": null,
    "host": "local",
    "depth": 2,
    "alive": false,
    "evidence": "exited",
    "since": "2026-11-01T12:00:00.000Z",
    "retiredAt": null,
    "match": { "rule": "single", "records": [{ "childId": "leaf000000000001", "parentId": "pi-pi-mid-session", "startedAt": "2026-11-01T10:00:00.000Z" }] }
  },
  "chain": [
    { "agent": "pi:pi-mid-session", "harness": "pi", "childName": "name-mid0000000000001", "alive": true, "evidence": "watched", "...": "the same fields" },
    { "agent": "claude:claude-root-session", "harness": "claude-code", "childName": null, "alive": true, "evidence": "connected", "...": "the same fields" }
  ],
  "nearestAlive": 0,
  "top": "root"
}
```

| Field | Meaning |
| -- | -- |
| `schema` | The layout, 1. Check it before you read the rest. |
| `status` | `known`, or `unknown` when no Bellwether record matches the agent. An unknown agent is absent from the tree, which differs from an agent with no living ancestor. An unknown answer has `agent: null` and an empty `chain`. |
| `stale` | `true` when the daemon did not answer and the command read the registry itself. `staleReason` then gives the cause: no daemon answers on the socket, or the daemon predates the request. |
| `source` | `daemon`, or `registry` for a stale answer. |
| `agent` | The agent queried, as one level. |
| `chain` | Its ancestors, nearest first. A root has an empty chain. |
| `nearestAlive` | The index in `chain` of the nearest level where `alive` is `true`, or `null` when no level has it. |
| `top` | Where the chain stops: `root` at a session with no parent, or `outside` at a session whose parent's registry sits on another machine. |

Each level has these fields:

| Field | Meaning |
| -- | -- |
| `agent` | `<harness>:<session>`, or `null` until the harness reports a session. |
| `harness`, `session` | The harness and its session id. |
| `childId`, `childName` | The id and name that the parent's spawn assigned, or `null` for a root. |
| `registryId` | The session's own parent id, `<harness>-<session>`, once it has completed the hello exchange with a daemon. |
| `host`, `depth` | Herdr machine where the session runs (`local` for this one), and generation, 0 at the root. |
| `alive`, `evidence`, `since` | Whether the session runs, how the daemon knows, and since when. The next section explains these three fields. |
| `retiredAt` | When Bellwether removed its worktree and branch, or `null`. |
| `match` | The records that reference this session, with the chosen record first, and the `rule` that selected it. |

### What alive means

`alive: true` means the daemon can vouch, at the moment it answers, that the session runs. The session holds a connection to the daemon (`connected`). Otherwise, the daemon watches the child's pane through its parent's herdr subscription, and herdr has not reported the pane gone (`watched`). `since` is then the latest start, resume or restart, or the time a root connected.

`alive: false` comes from a recorded exit, in which case `since` is the exit time (`exited`). It also comes from a session that is nobody's child here and has no connection (`disconnected`).

`alive: null` means the daemon cannot know. A child's record has no recorded exit, and no running service watches its parent, so nothing would have recorded an exit (`unwatched`). In a stale answer, every level without a recorded exit reads `null` with `stale`, because the files record exits but not which sessions run.

The daemon cannot know two things. First, a root session can run while its Bellwether server is down, and it then reads `disconnected`. Second, a session with `connected` or `watched` can end in the moment after the answer.

### Choosing between two records

When a parent resumes a child under another parent, two records share one session. The answer keeps one record per level. `match.rule` names the rule used to choose the record:

1. `single`: one record matches the session.
2. `alive`: the record whose session runs wins, and a record of unknown state beats one with a recorded exit.
3. `latest-start`: among records that tie on the first test, Bellwether picks the record with the latest start. A resume and a restart both count as starts.
4. `child-id`: when both tests tie, the lower child id wins. The answer then stays the same for the same files.

`match.records` lists every candidate in that order, so a caller can see the rejected record.
