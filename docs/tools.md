# Tools and events

Every session with Bellwether gets these tools, in Pi and in Claude Code alike.

## Starting and supervising a child

| Tool | Who gets it | What it does |
| -- | -- | -- |
| `agent_spawn` | any session | starts a child in a new tab, on this machine or on a saved herdr machine named by `machine`, in your workspace or the one `workspace` names. `owns_worktree` says the directory it starts in is the child's worktree, which retirement may remove. With `resume`, it messages an earlier child instead, and reopens its session when herdr no longer has it, in the workspace `workspace` names when the caller names one. A `resume` set to a knowledge entry key brings that session back as a consulting child, on the machine where the session ran, as [knowledge.md](knowledge.md#a-consultation-from-a-session) describes. |
| `agent_adopt` | any session | makes a running agent this session didn't start into its child, on this machine or another one. A peer this session freed comes back under its own id, with its history and its launch files, when the pane runs that freeing's harness session, and the adoption ends the pair's peer link. It refuses a pane a session that still runs watches, or a harness whose session cannot hold a Bellwether adapter. [remote-machines.md](remote-machines.md#adopting-an-agent-on-another-machine) covers another machine. It takes `stuck_minutes` and `inactive_minutes`, which the `watch` field of [`agent_patch`](patching.md#watching-a-child-closely) can change later |
| `agent_list` | any session | lists this session's children with status, age, workspace and unread events, how an exited child's last pane ended, and each child this session freed, with who asked and when |
| `search_agent` | any session | finds a live agent by keywords on this machine and every saved herdr machine, and says whether it is a child or a peer this session can contact. [Finding an agent](#finding-an-agent) gives the fields it ranks and what each result says |
| `agent_patch` | any session | patches an agent's metadata in one call. It sets a child's depth ceiling and watch thresholds, and writes the knowledge paragraph of a child or of the caller itself. An omitted field keeps its value, and `null` clears `knowledge`, `watch` or one threshold. [Patching an agent](patching.md#patching-an-agent) gives the fields and who may write each |
| `agent_read` | any session | returns a child's last assistant message, or its screen when you pass `lines` |
| `agent_send` | any session | sends a child a message, or keys for a dialog. Bellwether sends keys only to a child that is not working, and only into the pane its record names, whose session herdr must still report there. A child mid-turn draws a refusal with the measurements, and a pane herdr reused for another session draws one naming that session. A peer this session holds, one of the two freed the other, takes `text` the same way, and the reply says it is a peer. [Messages to a child](messages.md#messages-to-a-child) gives the path a message takes |

## Moving, freeing and linking

| Tool | Who gets it | What it does |
| -- | -- | -- |
| `agent_move` | any session | moves a live claude or pi child to another machine, under the same id and with its session. [moving.md](moving.md) lists the refusals. |
| `agent_teleport` | any session | carries a live or stopped claude or pi child to another machine under the same id, and the child reads a notice before its first turn. `model_map` names the pi pair the child runs on at a destination that does not offer the pair its session used. A child that is working or blocked moves once its turn ends, and `cancel=true` withdraws that request while it waits. With no child, it moves the calling session itself, and its registry follows it. [parent-teleport.md](parent-teleport.md) gives that order, and [teleporting.md](teleporting.md) gives the waits and the refusals. |
| `agent_free` | any session | frees a child, which leaves this session's registry and becomes a peer at its child id. Its events, briefs and reports stop being this session's. A child calls it with its parent's address or its own id to end the supervision itself. [liberation.md](liberation.md) gives the refusals and the token |
| `agent_peer` | any session | links this session with another running agent as peers, on this machine or another one, and leaves neither side's parent, children or registry changed. The target is a root session or any session's child, and it can also be a parent or this session's own parent or child. It hears once who linked with it. [liberation.md](liberation.md#linking-two-running-agents) gives the refusals |
| `peer_send` | any session | sends a message to an address this session's record holds, because one of the two freed the other or `agent_peer` linked them, in either direction and across machines. `agent_send` reaches a freed peer with `text` |
| `agent_give` | any session | hands a child to another session in one call: one of this session's children, or a peer whose registry is on this machine. The child keeps its id, and its record moves with its briefs, its unread events and its watch thresholds, so a report always has a parent to take it. Nobody has to act for the child to arrive. [liberation.md](liberation.md#handing-a-child-to-another-session) gives the refusals and the order. |
| `agent_return` | any session | hands a child back to the session that gave it, with a reason. A return is rare and discouraged, only the giver may receive the child, and a child that came back cannot bounce again. |

## Stopping, restarting and reporting

| Tool | Who gets it | What it does |
| -- | -- | -- |
| `agent_stop` | any session | closes a child's tab and retires it, removing the worktree its spawn claimed once the work provably merged, and refuses a working child unless you pass `force`. A child that spawned children of its own needs `children`, and one with a running workflow needs `workflows`. A child that still waits on a card it posted is refused unless you pass `orphan_cards` |
| `agent_restart` | any session | reopens the same session in the pane it already has, or in a new tab when it can't keep that pane, or restarts the caller when it omits both `child` and `target`. A `child` names a child of this session and nothing else, and a call whose arguments don't match an agent doesn't restart anything. It also restarts a live agent outside every registry, in that agent's pane, and leaves this session's children as they were. The session a restart brings back reads a nudge, `You were restarted. Please continue.`, unless the call passes `nudge: false` ([recovery.md](recovery.md#the-nudge-after-a-restart)). |
| `agent_compact` | any session | compacts the context of a child, or of the caller when it omits both `child` and `target`, once that session's turn ends. For Claude Code, the daemon types `/compact` into the session's own idle pane, and only with an empty input box. A pi session's extension compacts it. Success means the transcript shows the compaction ([recovery.md](recovery.md#compacting-a-session)). |
| `parent_report` | a child Bellwether started or resumed, and an adopted session that loaded Bellwether at its start | sends `done`, `needs-input` or `progress` to its parent. [Adopted sessions](adopted-sessions.md) gives which adopted sessions get it |
| `request_retirement` | a child Bellwether started | asks the daemon to remove the child's worktree and branch once herdr reports its pane gone, and the child leaves the worktree in place. `worktree` names a worktree the child made itself, for a child whose spawn claimed none. A session that spawned children of its own needs `children`, one with a running workflow needs `workflows`, and one that still waits on a card it posted is refused unless it passes `orphan_cards`. The daemon records a directory retirement keeps, such as a main worktree, as a kept request, so the parent reads that the child finished |
| `agent_request_depth` | a child Bellwether started or resumed | asks its parent for a deeper ceiling, and returns at once with a request id |

## Secrets, workflows and schedules

| Tool | Who gets it | What it does |
| -- | -- | -- |
| `secret_request` | a child Bellwether started, whose adapter loaded at its start | asks its parent for a named secret, with a purpose and a key its adapter made for that request. The value arrives in a file, and [secrets.md](secrets.md) says where |
| `secret_grant` | any session | seals a value to a child's request key. The value comes from this session's environment, or from a ciphertext the caller already has. It can decline the request instead |
| `secret_recipient` | any session | returns the public key of a child's request, so another program, such as a card, can seal a value to it |
| `secret_revoke` | any session | revokes a granted value: the record loses the ciphertext and the child's adapter deletes its file |
| `workflow_start` | any session apart from a workflow's step | starts a script that the daemon runs, which starts each step as an ordinary child, and returns the workflow's id. [Workflows](workflows.md#workflows) gives the script and the caps |
| `workflow_list` | any session | lists this session's workflows with each one's state, phase, steps started against the budget and running steps, or one workflow's journal |
| `workflow_stop` | any session | stops one of this session's workflows and each step it started, and the end arrives as one event |
| `cron_add` | any session | schedules a job whose agents are this session's children. At each due time the job's running agent gets a message, or a new agent starts in place of one that ended. It takes `agent_spawn`'s arguments and refusals, and `replace` replaces a job of the same name. `target: "self"` or a child's name ticks a running agent instead, and `respawn: true` starts one replacement once it has ended. [scheduled-spawns.md](scheduled-spawns.md) gives the refusals and each tick |
| `cron_list` | any session | lists this session's jobs with their schedule, state, current agent and last tick, and why a paused job paused |
| `cron_remove` | any session | ends one of this session's jobs at once. Its running agent gets one last message, and `stop_agent` stops it as well |


A parent sends input only to the panes it started, resumed or adopted.

[events.md](events.md) gives the events a parent receives about its children.

[harnesses.md](harnesses.md) lists what a child of each kind can do, and why `agent_spawn` starts each `cline` child in Cline's sandbox mode. An `opencode` child needs OpenCode 2 and a `cwd`. [opencode.md](opencode.md) gives its launch, its session check and what it can report. A `codex` child needs a `cwd`, and [codex.md](codex.md) gives its launch, its session lookup and the three tools it can call.

A pi child runs on its parent's provider and model, so a spawn never bills another account by accident. pi needs both values, so Bellwether passes `--provider` and `--model` together.

A caller who names both, in `provider` and `model` or in `args`, wins. Naming one without the other fails the spawn, and the error gives this session's pair. A Claude Code parent has no pi pair to pass. Its pi child on this machine then starts on pi's saved default, `defaultProvider` and `defaultModel` from pi's settings, and Bellwether passes that pair as flags. Left to itself, pi would take the first entry of `enabledModels` whenever that list leaves the saved default out, and nobody chose that entry for the child. The reply mentions the first entry only when it differs from the saved default. When pi's settings don't save a default, or the child runs on another machine, pi picks the pair itself.

Either way, the spawn reply states the provider account and model the child runs on, since the account is what pays. When pi picks, Bellwether reads the pair from the child's session file once pi writes it, and `agent_list` shows it beside the kind. Before that, the reply gives the pair that pi's settings point to, along with the setting and its file. It marks that pair unverified.

A spawn reports a child that failed to start as a failure, not as a start the parent has to disprove later. Until herdr detects the harness, the spawn checks the pane's foreground process every half second. When the shell regains the foreground from the harness, the harness has exited. At once, the spawn fails and shows the harness's printed lines.

A pi child can also stay up after an error it cannot recover from, such as a provider it has no key for. It prints `Error: No API key found for <provider>.` and waits at its prompt. So once herdr detects a pi child, the spawn waits up to 20 s for its first status. `working` confirms the start. `idle` or `done` with an `Error:` line on screen fails the spawn, and the error quotes that line.

A child that doesn't show a status within 20 s is slow, not dead. The spawn succeeds and its reply says the start is unconfirmed. The watcher reports the child's exit if one follows.

With `via`, a spawn starts the child behind a route. A route is a launcher wrapper from the routes file of the machine that runs the child, so a spawn with `machine` sends only the route's name to that machine. `model` then names one of the route's tiers. `key_file` runs that launcher under the key in a file, and the record keeps only the path that machine resolved.

`agent_restart` and `agent_spawn` with `resume` also take `via`, which moves a child onto a route or off it on the same session. A child on another machine resolves the route there, against its own file. A parent session takes the same `via` and `model` when it restarts itself, or when another session restarts it by id, and its record keeps both. Without `via`, a relaunch starts the session on the route its record names, and a saved model that is one of a route's tiers never selects that route ([routes.md](routes.md#a-relaunch-keeps-the-account)). A knowledge entry resumed as a consultation follows the route its card records, and `via` overrides it. A peer on another machine changes its own launch there with `agent_restart`, and the caller asks it to with `peer_send`. A Claude Code session also comes back with every channel entry its command line loaded, so a restart never drops a channel the session had. `agent_list` shows the launcher route in its `via` column, or `bare`. Its `route` column says which gateway the child's requests go through, and `Routes by machine` counts them ([routes.md](routes.md#which-gateway-a-session-uses)). The list also shows under `Channels` what the last launch added, removed or took from the list, as the machine that ran each child resolved it.

`agent_restart` also takes `add_args` and `remove_args`. `add_args` adds arguments to a session's launch line, and `remove_args` drops named flags from it. From a shell, `bellwether restart TARGET --add-arg A` and `--remove-arg F` do the same. The record keeps the arguments a spawn gave and what each restart decided. When a session restarts itself with wider permissions, the restart waits for the operator's answer on a your-attention card. [recovery.md](recovery.md#launch-arguments-a-restart-adds-or-removes) gives the rule. `agent_spawn` and `agent_restart` take `add_channels`, and `agent_restart` takes `remove_channels` too. `bellwether restart TARGET --add-channel E` or `--remove-channel E` reaches the same act from a shell. The record keeps the result, so every later restart loads the same entries, and the reply prints the launch line it built. `bellwether channels add`, `list` and `remove` edit the machine's channel config in `~/.config/bellwether/config.json`, one list per harness. A channel resolves on the machine that runs the child, so a child on another machine loads the list of the machine it runs on, and that machine resolves the names a caller adds (issues [#561](https://github.com/elecnix/bellwether/issues/561), [#572](https://github.com/elecnix/bellwether/issues/572), [#574](https://github.com/elecnix/bellwether/issues/574)). [channels.md](channels.md) gives the entry forms for both harnesses, and what pi cannot do.

[routes.md](routes.md) describes the routes file, the launch and the refusals.

A child record keeps the session file that herdr reports for a pi child, including after the child exits and the daemon retires it. `agent_read` reads the child's last message from that file. When pi gives the child a name of its own, the record keeps it as `agentName`, beside the parent's chosen name. `agent_list` shows both names. The other tools accept either one, unless two children answer to the same name.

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

## Workspaces

A child opens in your own herdr workspace unless the spawn sets `workspace` to another one. The value `"new"` asks herdr for a workspace of the child's own, labelled with the child's name, or with `workspace_label` when you pass one. The child runs in that workspace's first tab, so no empty shell sits beside it.

Its own children open in that workspace too. Each session's children default to its own workspace, so a whole subtree stays out of yours.

Any other value identifies an existing workspace, by id and then by label. A name that doesn't match any workspace fails the spawn before Bellwether writes anything, and the error lists the workspaces there. A label that two workspaces share fails the same way. `"new"` always means a new workspace, even where an existing workspace has the label `new`. A child on another machine gets its workspace on that machine, because `"new"` creates it through that machine's herdr. A workspace id from this machine means nothing there. Passing one fails the spawn. The error identifies the workspace on this machine and lists the ones on the child's machine.

A resume with `workspace` opens the returned child's tab in that workspace on the child's machine. The name resolves as a spawn's does. When no workspace there answers to it, the resume fails before Bellwether writes anything. The record and herdr stay as they were. Bellwether refuses the same value for a child herdr still shows alive, because the prompt would only be a message, and a message cannot move a child out of the workspace it runs in.

`max_depth` counts the same in a new workspace as anywhere else.

Bellwether closes only a workspace it created, and only once no tab remains in it. herdr closes a workspace with its last tab, so the close covers a herdr that leaves an empty one. A workspace that still has another tab remains open, and so does any workspace a person made, even an empty one. Bellwether never makes a workspace under the label of a workspace it did not create. On this machine, a child that ran in a person's workspace and finds it gone opens in its parent's workspace, or, when herdr has closed that one too, in a new workspace under the child's name. When a restart, or a resume with no workspace named, brings back a child in a workspace Bellwether made for it, that child gets a new one under the same label once herdr has closed it. A resume whose caller names a workspace goes by neither rule: when herdr closes that workspace before the tab opens, the resume fails rather than create a second workspace with the same label (issue [#450](https://github.com/elecnix/bellwether/issues/450)).

`agent_list` has a `workspace` column, and `bellwether doctor` names the workspace of each live child. Both mark a workspace Bellwether made for the child with `[made for it]`.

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
