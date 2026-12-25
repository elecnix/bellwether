# Resuming, restarting, unsticking and retiring a child

## A child that stopped

Call `agent_spawn` with `resume` and a `prompt`. The target can be the child's name, its id or its session id. herdr decides what happens next, not the registry:

- When herdr still shows the child's session in the pane this parent started, the prompt goes there as an ordinary message.
- When herdr has no pane for the session, Bellwether opens a tab on the child's original machine and starts the harness with `--resume` for Claude Code or `--session` for Pi. The child keeps its id, so its events and receipts continue.
- When the registry and herdr disagree, herdr wins, and the reply opens with a line that says so.
- When the session runs in a pane this parent didn't start, Bellwether refuses and points at `agent_adopt`. It never types into that pane.

Passing `kind` with a session id that none of this parent's children ran starts a new child on that session, with `name`, `cwd` and `machine` as for a spawn.

A resume takes `owns_worktree` only for such a new child. A resume of an earlier child refuses it, `true` or `false`, including a child that has moved to the parent's archive. The child keeps the claim its record has. A knowledge entry [refuses it too](knowledge.md#a-consultation-from-a-session). Each refusal comes before Bellwether writes a record or opens a tab.

Bellwether refuses a live agent that isn't a child, a harness with no resume flag, a retired child whose session it never recorded, and a target that doesn't match anything. Each refusal says what to pass instead.

A second call for the same child can't open a second tab. A lock file per child under `~/.bellwether/locks/` fails that call at once, naming the process that holds the lock. Each resume also locks the session itself, so two parents can't start one session in two panes either: one that knows the session as its child, and one that names it by its id. Bellwether takes over a lock whose process has exited or that is older than five minutes.

To resume a Claude Code child by hand, run `claude --resume <session id>`. The registry keeps the session id and the transcript path after the child exits.

### Briefs after a resume

If its provider has no key, a harness can exit before it reads its brief. The session then has no copy of the task, so a resume that sent only its own prompt would leave the child without its work. Bellwether keeps every brief a child starts on in a file of its own, and the record lists them as `briefs`.

The spawn's brief is `~/.bellwether/prompts/<child id>.md`. Each resume that brings a prompt writes the next number: `<child id>-2.md`, `<child id>-3.md`, and so on. Resumes never overwrite an earlier brief.

A child on another machine reads its own copy there, and this machine keeps the numbered files for the next resume.

Before it writes, a resume checks the record. Proof that the child read the newest brief is a report sent after Bellwether wrote that brief, a finished turn in the pane that started on it, or the read of the session message that carried it. With either one, the child gets only the new prompt. A status or a run time doesn't count, because a harness can run without reading anything.

Without that proof, the new file places the unread brief first and the prompt after it. Resuming with no prompt hands the unread brief over again.

The reply to such a resume gives the path of the file with the first brief. Any brief the child hasn't read stays on disk after the child exits or `agent_stop` closes it, and the prune keeps it too. Once the child has read its newest brief, its exit removes all the briefs, and the session transcript keeps the text.

## A session that starts before its daemon

Claude Code starts its MCP servers before it resumes a session, and a pi extension loads at the session's start, so either can reach the daemon before the machine has one. The daemon starts on the first connection that needs it, and it can lose that race. An adapter used to try once, then answer every tool call with the connection error for the rest of the session, which read as "could not reach its daemon" while the socket accepted connections.

Each adapter now keeps reaching its daemon. It retries over five minutes, with a delay that starts at a quarter of a second and doubles to ten seconds, and it records a daemon that answers after a slow start in `~/.bellwether/adapter.log`, never on the session's own terminal. A call made during that time waits up to five seconds for a connection instead of failing at once, and then answers with the socket path, when the attempts began, how many there were, the last error, and the end of the retries, along with `bellwether doctor`. After five minutes the timer stops and each call makes one attempt of its own, so a daemon that starts later still serves the session, without a restart. A dropped connection starts the same retries again.

## Restarting an agent

`agent_restart` restarts a session and keeps it. Its harness, session id and working directory stay the same, and the conversation continues in a new process. It takes an optional target, and with no target it restarts the session that called it. A target is a child's name, id or pane, or another session by its parent id, session id or pane. A live agent outside every registry is a target too, by its pane id, its herdr name or its session id, and it restarts in the pane it already has.

A restart keeps the session's own pane when its harness can leave it cleanly, so the tab keeps its id and its place ([#420](https://github.com/elecnix/bellwether/issues/420)). It quits the harness with the keys that harness's entry names, which take effect only with an empty input box. It sends none of them while herdr reports the child working, while a dialog is on screen, or while somebody has typed into the input box. Faint text that the harness drew as a suggestion is not somebody's, so it quits like an empty box.

For Claude Code and pi, text somebody typed and never sent stops the restart, whoever opened the pane ([#423](https://github.com/elecnix/bellwether/issues/423)). Bellwether has to be able to read the input box for that. A parent's draft is as much theirs as a person's. The refusal specifies the pane and says that its box holds unsent text, then gives the way out: send the text or clear it first, or stop the child and resume its session in a tab of its own.

**Look at the input box first in the cases below.** There, a restart closes the old pane, or the whole tab of a child, and discards unsent text in its box. The reply doesn't say that the box had text in it ([#993](https://github.com/elecnix/bellwether/issues/993)).

- A Codex, Kilo or omp child that Bellwether started. Bellwether doesn't know which keys quit these harnesses, and it never looks at the box.
- A Claude Code or pi child that Bellwether started, or a parent session, when Bellwether can't read the box. That happens when herdr can't return the screen, or when a question that herdr doesn't report as `blocked` covers the box.
- The same sessions, when a new turn begins between the end of the wait and the restart itself. That turn ends too. The gap is usually short. A Claude Code parent session that restarts itself can wait there for up to 15 minutes, until a [failed plugin start](#a-restart-and-claude-codes-plugin-failure-cache) no longer counts.

A Claude Code draft that starts with a blank line reads as an empty box, so don't count on the refusal for one.

To look at a child's box, call `agent_read` with `lines`. For a parent session, look at its pane. Bellwether refuses to restart an adopted child or an agent outside every registry in the listed cases, and leaves its pane open. An adopted child that `agent_spawn` has resumed since [counts as one Bellwether started](adopted-sessions.md).

Bellwether refuses a restart of a session that still runs work in the background, whatever that session's origin ([#573](https://github.com/elecnix/bellwether/issues/573)). Claude Code answers its quit keys with a question rather than an exit, and one of that question's options would move the running tasks to the background, which turns a restart into a loss. Bellwether reads the session's transcript, where the harness records each task it starts in the background and each report that one ended. It refuses before it sends a key, and the refusal gives the number of tasks and tells the person to stop them in the session first. Where that record misses one, the question comes up after the quit keys, and Bellwether answers it with Stay rather than wait out its bound, so the session stays where it was and the answer says so. Bellwether never chooses the option that detaches the work: it picks the answer by the option's label, so an order Claude Code changes cannot select it.

When herdr runs the child's session in another pane than the record names, the restart follows it there. It refuses when another parent holds that pane, or when this parent's record of another session does. A second record of this parent for the same session [joins the child that restarts](authority.md#who-holds-a-pane).

The restart cuts a turn short on purpose only for a working pane outside every registry. It waits for that turn to end, and when the wait runs out it quits the harness anyway. The reply says whether the pane was idle, ended its turn during the wait, or lost a turn to the restart. A blocked pane keeps running, because it waits on a question.

The record marks the pane as closing before any key goes out, so a watcher reads the harness leaving as part of the restart rather than as the child exiting. Bellwether then waits for herdr to release the agent, and for the pane's shell to take the foreground back. Bellwether holds its keys back for a harness whose entry doesn't say which keys quit it, and for a pane whose input box it can't read.

A harness that leaves the pane to its shell starts the same session there again, with `--resume` for Claude Code or `--session` for Pi. Since no tab carries the environment, the line typed at that prompt begins with a `cd` into the child's working directory and runs the program through `env`. That sets the child's own variables and clears each Bellwether variable that an earlier child left in that shell. A key still arrives through a command substitution, so the line never shows one.

The reply says whether the session kept its pane. A new tab follows when the pane closed with its harness, and also when its shell gave the foreground to a program. Bellwether then leaves a child's pane open as it found it. The pane of a parent session closes, and so does the program in it. It follows as well when nothing in that pane would quit, and the old pane then closes. A pane that a restart reported keeping still ends if its harness leaves afterwards, as three pi restarts did on 2026-12-07. The child's exit event then gives the closed pane's time and the restart that kept it.

When a new tab does follow, it opens before the old pane closes, and the harness starts in it only after that close, so one process holds the session at a time and you have no old pane to close. Bellwether labels the new tab from herdr's label for its pane, else its tab's label, else the record's `label`, else its `agentName`. The harness kind never labels a tab. The label is free text, and herdr also wants an agent name, which is a slug of lowercase letters, digits, `-` and `_`. A restart keeps the agent name herdr already reports. When herdr reports none, it makes one from the label: a tab named `First Mate` comes back with a tab of that name, and an agent called `first-mate`. Should herdr have closed the old pane already, its workspace going with it, the session opens a new workspace under the old label.

A start that fails after the harness left writes `restartFailed` on the record, and `bellwether doctor` prints a `fail  restart:` line naming the session, its last pane and the way back until the session has read what happened. The session reads that once, at its next connection, because a self-restart answers its caller before the act runs and has nobody left to tell. Either way the child keeps its child id and gains `restartedAt`, so its history, receipts and retire state continue. A Claude Code child gets its MCP configuration and its settings file written again, and the record keeps the pane marked as closing until the harness has started, so the watcher reads the old harness leaving as part of the restart, not as an exit. When the start fails anyway, the refusal says what became of the old pane: closed with its harness, or still standing with something else in the foreground. Bellwether answers the startup dialogs as it does at spawn.

Bellwether restarts a child a parent adopted, and it never closes a pane a person opened ([#419](https://github.com/elecnix/bellwether/issues/419)). When it can't quit that pane cleanly, Bellwether declines, gives the reason, and leaves the child where it ran. When it can, the restart runs in the pane, and the child keeps its adopted standing, so `agent_stop`, `agent_move` and a retirement go on treating the pane as one Bellwether did not start.

One JSON line goes to `~/.bellwether/restart.log`. It records what it stopped and what it started. That line also records the new pane and one field about the session there. `sessionMatched` says whether the session herdr named is the one the restart requested. `sessionReported: false` says herdr named none at all. herdr hears of a session from the harness's own integration, after it reports the agent detected, so a restart waits up to 5 seconds for that report before it compares.

A parent session restarts from its own record, which stores its session id, its working directory and its pane. The daemon closes that pane only when herdr reports the same session id there. When herdr reports another session or another harness in it, the daemon refuses and leaves it open. A session that is itself a child restarts as that child, under its child id, unless its last start failed.

Pi sessions restart with the file under `~/.pi/agent/sessions` passed to `--session`, and with every extension its own command line named. Claude Code sessions restart with `--resume`, and with every channel entry the session's own command line loaded, so a session that loaded an inbox plugin beside Bellwether comes back with both. A session Bellwether never started reports its channels at its first connection. One whose adapter reports none gets the `plugin:bellwether@elecnix-plugins` flag the install guide starts a parent with. The daemon sends the accepting key to the channel question in the new pane.

Both harnesses also load their own list from the machine's channel config in `~/.config/bellwether/config.json`, so an entry added there once arrives in every future session of that harness, and a restart adds or removes an entry for one target with `add_channels` and `remove_channels`. The record keeps what the restart decided, so later restarts load the same entries, and the reply prints the launch line it built. Bellwether refuses a change to a harness whose launch takes no channel, and a pi removal says what pi's own settings still load. [channels.md](channels.md) gives the forms, the commands and the refusals.

### Launch arguments a restart adds or removes

A spawn or a resume gives the harness arguments that go last on its launch line, and the record keeps them as `argPlan` so every later restart and resume launches them again (issue [#884](https://github.com/elecnix/bellwether/issues/884)). A restart changes them for a child, a parent session, itself or a child on another machine, through `add_args` and `remove_args`, and `bellwether restart TARGET` offers `--add-arg` and `--remove-arg`. `add_args` takes arguments as the harness reads them, with a flag and its value either as two entries or as one `--flag=value` entry. From a shell, `--add-arg` takes one entry each time, as in `--add-arg=--effort --add-arg=high`. The record keeps each argument as the caller wrote it, except for a harness that doesn't read `--flag=value`. pi exits on `--thinking=low`, so Bellwether gives pi's own flags two words, `--thinking low`, even when the caller passed one. The record keeps the same two. A flag of a pi extension stays as the caller wrote it. An added flag replaces the value on the line, so the flag appears once.

To remove a flag, name it together with its value in one entry, as in `remove_args: ["--effort high"]` or `--remove-arg="--effort high"`. Bellwether takes exactly those words off, for any flag, and `--effort=high` names the same argument as `--effort high`. Pass the flag alone, and the removal drops every occurrence with all its values. For a flag such as `--add-dir`, which takes a list, that means every word up to the next flag. Bellwether knows how many values the common flags of each harness take. When a word follows a flag it doesn't know, it refuses, because the harness could take a leftover word as a prompt. The refusal shows the words on the line and the request that removes them. A restart replays Bellwether's own record of the line, not the line a session reports, so on a line the daemon didn't write, removing words by name succeeds without changing the next launch line: the reply's "removed" is true of the line that runs, which can surprise a caller who reads the reported one.

When a resume repeats a flag from the spawn or a restart, the later value replaces the earlier one. A repeatable flag such as `--add-dir` keeps both. The resume refuses to replace a flag whose values it can't count, and says how to change it once the child runs.

After a restart removes `--permission-mode`, Claude Code can restore accept-edits mode from its own session record, so add `--permission-mode=default` to set the mode.

Bellwether refuses both a removal of a flag that is absent and an argument that Bellwether itself writes. Such a failure tells the caller which parameter to pass instead: `model`, `via`, `provider` or `add_channels`. Bellwether keeps those flags because the launch breaks without them: `--resume`, `--session-id` and `--continue` name which session the harness reopens, and the channel flags load the session's own channel. Bellwether passes `--settings` and `--mcp-config` through. Bellwether reads a `--settings` document where the caller names it, keeps it on the plan as inline JSON and merges it into the child's own settings file at every launch, because Claude Code keeps only the last `--settings` on its line. Each `--mcp-config` goes on the line next to the configuration Bellwether writes for the child's own server. `agent_list` prints a `launch args:` line for each child whose arguments differ from its spawn, and `bellwether doctor` prints an `info` line for each such session.

A restart doesn't judge what a flag allows, and it runs for any caller, near or far: the session itself, its parent or another session. A flag such as `--dangerously-skip-permissions`, a wider `--permission-mode` or `--add-dir` goes straight on the line, and the restart waits only for the session's turn to end. The harness that calls Bellwether has full authority, and the restarted harness keeps its own permission prompts. Each change goes on the record with who asked, when, and what it added and removed, and the reply quotes the change.

Spawning and resuming follow the same rule. Their `args` reach the line as given, on this machine or another, from the top session or from a child, and the spawning session's own line and settings limit nothing. A `--settings` document in `args`, or a route's, merges into the child's own settings file whatever keys it holds, `permissions` and `env` included.

A parent session restarts on another route, or on another model, as a child does ([routes.md](routes.md#changing-route-on-a-live-child)). The record keeps the route and the model, and the new session reads one notice of what changed: the launch it ran on before, and the one it runs on now. That notice goes through the session's channel and never into its pane. A session whose adapter takes no message keeps the notice on the record, and reads it at its next connection.

The daemon restarts a live agent outside every registry from what herdr answers for its pane. `agent_session` gives the session file, and `agent` gives the harness. It quits the harness at that pane's prompt and starts the same harness on the same session there, so the pane id and the tab id stay as they were. The act leaves every pane where it was, and the session's reports keep going where they went before.

Bellwether checks the pane's session against herdr's answer before it sends a key. Herdr must report a session for the pane, and the harness entry must give both quit keys and a resume flag. The session file has to exist on this machine, and its first line has to give the same session id. Bellwether also refuses a pane whose input box holds text somebody typed. A failure in any check stops the restart with a sentence about it.

Where a child record already holds the session, the restart points that record at the pane rather than adding a second one, so the session appears once in the topology and in `agent_list`. A parent session's own record follows its session to the pane on the daemon's next pass. `restart.log` writes the act with `target: agent`, the pane, the tab, and whether the pane was idle, ended its turn, or lost one.

The daemon refuses to start a second copy of a session it can see running, in herdr or [outside it](#a-session-that-still-runs-outside-herdr). It closes only a pane it can identify from a registry, and it refuses to restart an unregistered pane when a record names that session in another pane herdr still lists. It also refuses a session that runs in a pane its record doesn't name, as after a resume by hand. The daemon follows the session to that pane at its next pass. The refusal says so.

Sessions that restart themselves hear back first. That call records `restartRequestedAt` and registers the work with the daemon. It answers with what will happen.

Meanwhile, the daemon waits for herdr to report the caller idle or done, and only then closes the caller's pane and starts the new one. Closing that pane ends the caller's adapter, and the daemon finishes the restart anyway.

Killing its own caller mid-call would leave a tool with nowhere to send its answer. Anyone watching would see nothing happen. When a daemon stops during the wait, it runs the request again as soon as the session's service starts next.

A child on another machine that restarts itself calls the daemon on its own machine, which doesn't keep a registry record of it. The request crosses to the parent's daemon as a retirement request does ([remote-machines.md](remote-machines.md#restarting-itself-from-there)). The parent's daemon records the same request on the child's record, with the nudge, route, model, key file and channel changes the child asked for, and its service waits on the pane there. The caller hears back before anything closes. When the request cannot run, the parent's daemon sends the child's session a message, since the caller already has its answer. That happens when a wait runs out, when the child's machine refuses a route or channel change, or when the relay dropped before the act. The record keeps `restartStalled` with the cause.

A busy session may never end a turn, because each message it takes starts the next one. So while the restart waits, the daemon keeps that session's Bellwether events in the outbox, unread, and the new session receives them when it connects. The wait lasts 5 minutes, and the first reply states that limit. A second call while the restart waits reports what it waits for. It specifies the pane and the status herdr reports for it, with the time that status began. It also lists the held events and the children still working, along with messages delivered to the session by the daemon. `bellwether doctor` prints the same as an `info` line.

When the 5 minutes run out, the daemon reads the pane from herdr once, because herdr doesn't send an event for a pane whose status stays the same. An idle pane restarts. Any other status closes nothing. The record then keeps `restartStalled`, with the time, the request time, the pane and the cause. The cause identifies the live turn, or states that herdr didn't send a status for the pane.

The record also lists the children that were working and the messages delivered to the session during the wait. `restart.log` records `outcome: timeout` with the same cause, and the held events go to the session. The next `agent_restart` call starts a new wait.

A restart counts as done only once the new session's adapter says hello, and the record gets `restartedAt` then. After 30 seconds without one, the reply and `bellwether doctor` report it with what the pane shows, and the parent receives one `blocked` event. A late hello still completes the restart. For a child on another machine, the start of its harness there still counts.

Every request ends by its deadline, whatever it waits for (issue #220). An act refused after the turn ended, such as a pane that now runs another session, records `restartStalled` with the refusal, and `restart.log` records `outcome: refused`. A daemon that finds a request with no pane on its record gives up on it at once.

An older daemon could leave a request with no wait on its record. The next call replaces that request. `bellwether doctor` prints a `warn` line for each restart that gave up, with its pane and request time, until the session restarts. Each request still in flight gets a `request:` line with its deadline and the code that ends it, and a `fail` line once it passes that deadline. A request that nothing waits on also has a deadline: its own time plus the five-minute wait. Doctor reports a request as `info` when its parent's session has ended, and the next prune gives it up, so a release gate no longer stops on it (issue #338). The daemon logs a line when it gives the request up.

That reply includes the new pane, the tab and the session id, so the caller can report them instead of "restart requested".

A restart can close the old pane and then fail to start the session, which leaves the session gone. The record keeps `restartFailed`, with the time, the last pane, its workspace, the error and how to bring the session back. A child's parent receives one `exited` event that says the child did not come back from a restart. `bellwether doctor` prints a `fail` line for each such session, naming it and its last pane, until a restart, a resume or the session's own return clears it. The line in `~/.bellwether/restart.log` records `outcome: failed`.

herdr can close the old pane and still return an error for the close, as a timeout does. The restart now reads herdr's pane list before it decides what to do next. If the list no longer includes the old pane, the close worked. The restart then goes on, and the line in `restart.log` carries `closeError`.

When herdr does not reply to either request, the reply says the old pane's state is unknown, and `restart.log` records `outcome: failed` with `oldPaneState: unknown`. If the list still shows the pane instead, the restart closes the pane it opened and leaves everything else as it was.

Undoing a failed start, whether a spawn, a resume or a restart, closes only the pane that start opened. herdr drops a tab with its last pane and a workspace with its last tab, so an agent that someone opened beside that pane, or in another tab of a workspace Bellwether made, keeps running ([#961](https://github.com/elecnix/bellwether/issues/961)). When herdr's answer lacks the id of the new pane, Bellwether closes nothing. The error gives the id of that tab, so a person can close it. Before the close, Bellwether asks herdr where the pane is. A pane that someone moved out of that tab keeps running, and so does one that herdr can't place or refuses to close. In each case the error gives the pane's id and says that something may still run in it.

While herdr closes the old pane, the record keeps that pane, marked `closing` for at most 30 seconds. Because of that mark, the watcher does not report the close as an exit, and a daemon that stops mid-close still leaves a record that points to a real pane.

Restarting a child that runs on another machine happens on that machine. The parent's daemon sends the request over the relay connection to the daemon there, which restarts the child through its own herdr under the same child id. The [Restarting a child there](remote-machines.md#restarting-a-child-there) section lists the cases it refuses.

The daemon refuses a restart when:

- the target has no recorded session, and the refusal includes the child and its pane
- the child runs on another machine, and that machine refuses the restart
- Bellwether did not start the pane of an adopted child
- the live agent outside every registry gives herdr no session, or its harness entry doesn't say which keys quit it or which flag reopens a session
- herdr names a session for the live agent outside every registry, but no file for it exists here, or the file gives another session id
- the parent's pane now holds another session or another harness
- the record contains a process marker instead of a session id
- the Pi session's file no longer exists
- herdr shows the pane with no agent
- the target is still mid-turn when the wait runs out, unless it is a pane outside every registry
- the session runs in a pane other than the one its record names
- the last start of the child failed and left its pane open, and herdr doesn't recognize the program that runs there or can't say what does. Once that program has quit or the pane has closed, a restart from any other pane goes through
- the target is the own record of a session whose last start as a child failed, because the session would lose its child id. Its parent brings it back with `agent_spawn` and `resume`

By default the wait lasts 30 seconds, and `wait_seconds` raises it. It stays under 45 seconds so the call still answers inside the client's own timeout. One lock per target spans the wait and the restart, so two callers produce one restart. That second caller gets a refusal that reports the process that holds the lock.

### The nudge after a restart

A session that comes back reads `You were restarted. Please continue.` in its own session. It carries on with its work and does not wait at its prompt for a message.

A child receives this nudge the way `agent_send` delivers a message: through the new session's channel or extension, once that adapter connects. Bellwether never types it into the pane. A child whose new session has not connected by the end of the wait keeps the nudge on its record, and its next connection takes it.

A harness with no session path, such as Codex, gets the nudge typed into its pane, after the same checks `agent_send` makes. A parent session takes the nudge in the notice its next connection reads, after any line about a launch the restart changed. So one message covers both.

Pass `nudge: false` to restart a session without a nudge. A session that restarts itself with `nudge: false` still gets one message when [its model came from the record](routes.md#changing-route-on-a-live-child), because its reply goes out before the restart runs. Pass `nudge_text` to give it other words, such as the next step it should take. From a shell, `bellwether restart TARGET --no-nudge` and `--nudge-text TEXT` do the same.

The reply ends with a `Nudge` line that says whether the session took it, in the words `agent_send` uses. A session that restarts itself gets its reply before the act runs, so that reply says the nudge will follow. The request keeps the choice on its record, so a daemon that arms the request again sends what the caller asked for.

A pane outside every registry doesn't get a nudge. Bellwether has no connection to its adapter there, and it never types into a pane it did not start. The reply says so.

### A restart and Claude Code's plugin failure cache

When a plugin MCP server fails to connect, Claude Code records the failure for the whole machine, and for 15 minutes every Claude Code process that starts skips that server ([#860](https://github.com/elecnix/bellwether/issues/860)). A session that skipped Bellwether's plugin at its start never connects it later. It works on without a channel, and the daemon keeps every event and message for it until an adapter of the session says hello.

A headless `claude -p` run is the usual cause: one that starts with a `PATH` lacking `node` or `bun` fails every plugin server it loads, and the failure holds for every other session on the machine. So a restart of a Claude Code session reads Claude Code's MCP logs before it quits the harness. Claude Code logs every try of a server in a file of its own, under `~/Library/Caches/claude-cli-nodejs` on macOS and `~/.cache/claude-cli-nodejs` on Linux, and a failed try records `Connection failed` with its error, such as `Executable not found in $PATH`. When a plugin channel the new launch loads failed to connect within the last 15 minutes:

- a session that restarts itself waits until 15 minutes after that failure, then quits and starts. Its harness keeps working through the wait.
- Bellwether refuses a restart that a caller waits on, such as `agent_restart` on another session or `bellwether restart`, before any key. The refusal gives the server, the failure, its log and the time to try again.

After the start, the restart waits for the session's Bellwether adapter to say hello. Without a hello, it reads the session's transcript, where Claude Code lists each server it failed. When a session that restarted itself lost Bellwether's server to a cached failure, Bellwether starts it once more after that window. Any other cause, or a second miss, goes on the session's record as `channelMissing`, and the reply gives the server and Claude Code's error.

`bellwether doctor` prints a `fail  channel:` line for each session left that way, with the time Claude Code tries the server again. `bellwether restart` then restores its channel and its kept events.

A resume with `agent_spawn` takes `args` too, and reports every flag it cannot use. `--mcp-config` goes beside Bellwether's own for that one launch. A spawn and a resume both refuse a config with a server that would replace Bellwether's own, and one that they cannot read or parse. A file on another machine counts as unreadable, so pass inline JSON there.

The resume also refuses the session, model and channel flags by name, before it writes anything, along with any `args` for a child that still runs. A spawn and both kinds of restart refuse `--resume` and `--dangerously-load-development-channels` in the same way. The restarts refuse `--model` too, which a spawn accepts.


## Compacting a session

`agent_compact` asks a session to compact its context, as `/compact` does, so that a long conversation goes on in a much smaller one. Omit the target to compact yourself. A parent names one of its children with `child`, and `bellwether compact [TARGET]` does the same from a shell. To say what to keep, pass `instructions` on one line.

The call answers at once, and the daemon acts when the session's turn ends. It waits as long as a self-restart does, five minutes. Bellwether holds the events for a session that compacts itself until the compaction ends.

Claude Code has no compaction API, so the daemon types `/compact` into the session's own pane. It types only when all of these hold:

- the pane still holds that session
- herdr reports the pane idle or done
- no dialog is on the screen
- the input box is empty

For Claude Code, `instructions` holds at most 791 characters, and an emoji counts as two. Claude Code reads a typed line of more than 800 characters as pasted text, `/compact ` included, so the model would receive the instructions as a message and nothing would compact ([#926](https://github.com/elecnix/bellwether/issues/926)). Bellwether refuses longer instructions before it types or records anything, and the refusal gives the limit. It never cuts them. Shorten them, or leave them out for a plain `/compact`. A pi session takes up to 4,000 characters.

A draft in the box refuses the request, and the draft stays as it was. A pi session compacts through its Bellwether extension, so the daemon doesn't type into its pane.

Bellwether reports a compaction only when a new compaction entry appears in the session's transcript. It waits up to five minutes for one. A parent hears how the compaction of a child ended as an event. A session whose own compaction failed reads why in its next message. After a compaction, the session reads `Your session was compacted. Please continue.` unless the call passes `nudge: false` or other words in `nudge_text`.

Sometimes Bellwether asks a session to compact and never sees the result. This happens when the connection to another machine drops before the answer comes back. It also happens when no new entry appears within five minutes. The event and `bellwether doctor` then say that the compaction `has an unknown result`, because the session may have compacted. Check its context or transcript first, and compact it again only if it did not compact. Unless the call passed `nudge: false`, the session gets a message with the same news and the words `Please continue.` A compaction that Bellwether knows never happened still says `did not run`.

A machine on Bellwether 0.1.47 or 0.1.48 can't say whether it asked the session. The event then says `has an unknown result` and quotes that machine's reason. The message leaves out the request to continue, because that machine may have refused over a draft in the input box.

A child on another machine compacts too, through the daemon on that machine. When such a child calls `agent_compact` for itself, the request goes to its parent's daemon, which holds the child's record. `bellwether doctor` shows the request until that daemon takes it.

## A session that herdr moved

herdr reports a session's pane by session id, and the record keeps what herdr reports. That is not the pane an adapter names when it says hello: the adapter reads its pane from the environment herdr set when the harness started, so a session herdr moved goes on naming the pane it left.

The daemon reads a session back from herdr whenever it starts, when a session says hello or its last connection closes, when an observer connects, and on a herdr event about an agent or a closed pane that belongs to none of the session's children. It writes the pane herdr reports, and the record keeps `paneFollowed` with the pane it left, the pane it took and when. A hello still reporting the old pane does not write it back, so the follow holds until herdr reports the session again or a restart opens a pane. `bellwether doctor` prints the pane herdr reports, so a record that herdr moves without reporting it shows there before the next pass follows it.

When herdr reports the session in no pane and no connection is open for it, the session has ended. The record keeps the pane it last ran in as `paneId` and adds `paneEnd` with `how: missing`, so `bellwether doctor` and the topology say the pane closed rather than naming one herdr never reported. A hello clears that mark, as does a pane herdr reports again.

## A session with no pane

A failed restart, a closed tab or a removed workspace can leave a session with no pane. `agent_spawn` with `resume` reopens only this session's own children, so it can't bring back a parent session. Its record keeps the values a person would otherwise type: the session and its folder, plus the workspace and the tab label. `bellwether resume` reads them and does the rest:

```sh
bellwether resume claude-code-<session id>
```

Name the session by registry id, session id or pi session file, or by the last pane it ran in. The daemon opens a tab in the session's folder and starts the harness on the session. Claude Code gets `--resume` with the Bellwether channel flag. pi gets `--session` with the session file. The tab goes in the session's workspace, or in a new one when herdr has removed it. Its label is the one the record keeps, or `<folder>-<end of the session id>`, and `--label` sets another. When the record's folder does not exist on this machine, pass the session's real folder as `--cwd`, and the record keeps it before the start. Last, the reply lists the pane, the tab, the workspace and the command, and it ends with the herdr link.

`bellwether resume` refuses, and opens nothing, when:

- no record matches the target, or more than one does, and the refusal lists them
- the session ran on another machine
- the folder on the record no longer exists, and the refusal names it. `--cwd DIR` gives the session's real folder, and the record takes it once the start has its tab
- the session file no longer exists, and the refusal states the file it looked for
- the session is a child of a parent on this machine, which brings it back under its child id with `agent_spawn` and `resume`, so its reports still reach that parent. Bellwether also refuses an older session of that child, from before a `/clear`, unless the child's last start failed for another session. The refusal then gives the session that the child's record names
- the record of a running child on this machine still holds the session, even when the session has a record of its own, as after a `/clear` in the child's pane. The refusal gives the child, its pane and its parent. Bellwether skips that record when it can see that the pane has closed or shows its shell, except in the first 45 seconds of a start and while a restart or a move is under way
- herdr shows a pane that already runs the session, which `agent_restart` restarts in place instead
- the session [still runs outside herdr](#a-session-that-still-runs-outside-herdr)
- a program runs in the pane where the session last ran, and herdr hasn't named its session yet ([#1024](https://github.com/elecnix/bellwether/issues/1024)). It may be this session, still waiting at a startup question. The refusal gives the program and the pane to look at. The next start goes through once the program quits, the pane closes or herdr names another session there. When you type `bellwether resume` in that pane, Bellwether ignores the command itself. The session of a child whose record says it ended gets the same refusal while a program still runs in that pane
- herdr doesn't say what runs in that pane

A start from an inbox card, a consultation, `agent_spawn` with `resume` on such a session and `agent_restart` of a session whose pane herdr no longer lists refuse for the last two reasons as well. A running child's record stops the first three too, and the inbox refuses by it without a look at the child's pane, until a daemon records the child's end. After a failed start of the session by its own record they look at the pane where its harness may still run.

A resume of a child by its name looks at the pane on the child's record too. It refuses for the same two reasons. While the record has the child running, it also refuses when herdr names another session in that pane, as after a `/clear`, and the refusal gives both sessions. The record stays as it was. After a failed resume or restart of that child, it looks at the new pane that start left open.

A harness can run without a name in herdr, a process file or a connection to the daemon. A start can then open a second copy in these cases:

- A failed `agent_spawn` with `resume` left its pane open, and the session has no record on this machine. Read the error for that pane.
- `agent_spawn` with `resume` starts the session as a new child, and another start of it begins before that child has its tab.
- A parent on another machine started a consultation of the session here, and its harness waits at a question ([#1036](https://github.com/elecnix/bellwether/issues/1036)).
- A move or a teleport that failed brings its session back, and the record of another running child names that session.
- A start during a move or a teleport failed and left its new pane open. Read the error for that pane.

Starting is a parent restart with no pane to close. It takes the same lock and writes the same `restartFailed` line when the harness doesn't come up.

### A session that still runs outside herdr

A session in a desktop app or a plain terminal has no pane in herdr. So before each start on this machine, Bellwether also reads two other sources: the sessions connected to its daemon, and the file that Claude Code keeps for each of its processes. The check covers `bellwether resume`, a start from the inbox, `agent_restart`, `agent_spawn` with `resume`, a consultation and a scheduled job. When a parent on another machine restarts a child here, the daemon here makes the same check.

A refusal gives the process id, the folder and the source that showed it. Bellwether has closed nothing and started nothing at that point. Go on in the copy that runs. A new start is possible once it has ended.

Only a running process counts, and both its id and its start time have to match. A file or a connection that an ended session left behind doesn't block a start.

A restart replaces the harness in a pane, so a session that runs in that pane doesn't stop its own restart. Bellwether reads the pane's processes from herdr, and the restart refuses when herdr doesn't say what runs there while the session runs somewhere. A herdr too old to list a pane's processes gives that refusal too.

The check misses a running session in these cases:

- Right after a daemon starts, a pi session outside herdr stays unseen until it has connected again, because pi doesn't write a file for its processes. Claude Code's files answer at once.
- For a harness other than Claude Code, Bellwether has only the connection to go by, and only when the adapter sent the process id of its harness.
- A Claude Code session under another `CLAUDE_CONFIG_DIR` keeps its file there. Bellwether sees such a session only through its connection to the daemon.
- When this machine starts a session on another one, by `agent_spawn` with `resume`, `agent_move` or `agent_teleport`, Bellwether reads only herdr's panes there.
- `agent_spawn` with a flag in `args` that reopens a session, such as Claude Code's `--continue` or pi's `--session`, starts without this check.
- A restart checks before it waits for a turn to end, and doesn't check again. If the session ends during that wait and somebody opens it again outside herdr, the restart can start a second copy.
- When a session already runs twice, once in the pane and once outside it, a restart replaces the copy in the pane and leaves the other one running ([#857](https://github.com/elecnix/bellwether/issues/857)).

When a child's record shows that its run has just ended, a start under its child id waits up to 20 seconds for the old process to leave. So does the session that a failed move or teleport starts again on this machine. Most other starts refuse at once, such as `bellwether resume` after a person closed the pane, a start from a knowledge entry right after `agent_stop`, or a restart that a parent on another machine asks for. A new start is possible once the process has ended.

### Finding a session with no pane

`bellwether doctor` prints one `info` line for each session on this machine that has lost its pane, newest first. After a day without a connection, a session drops off the list. Each line identifies the session and gives its folder and tab label. It then reports the last pane and what became of it, followed by the `bellwether resume` command:

```
info  session pi-<id> (pi session <id>, folder /work/repo): last pane w74:p1 closed, and herdr removed its workspace w74; its Bellwether connection closed at 2026-11-28T01:42:16.353Z. Resume it with `bellwether resume pi-<id>`.
```

For a child session, the line gives its parent and the `agent_spawn` call that resumes it, in place of the command.

Each session's record follows the pane its adapter last connected from, and keeps the time its last connection closed. So two sessions in one folder show different panes and different times.

For an exited child, `agent_list` says how its pane ended:

- the pane exited, with its exit code when herdr gave one
- the pane closed
- the pane went, and no event said how
- the harness exited and left the pane open on its shell
- a restart closed the pane and didn't start the session again

When herdr no longer lists the child's workspace, `agent_list` adds that herdr removed it.

### A child whose session has no connection

Bellwether watches a child only while its parent session has a connection to the daemon. That watcher ends with the connection. Without one, nothing subscribes to the child's pane, so no event can tell Bellwether that the pane disappeared. The daemon compares the records of every parent with no connection against one `pane.list` for this machine, at its own start and again each time a session's last connection closes ([#428](https://github.com/elecnix/bellwether/issues/428)). A live child whose pane is absent gains `exitedAt` and one `exited` event in its parent's outbox. That session reads the event once, with the hello of its next connection. The daemon leaves alone a record younger than its start, a child changing machines, a restart in doubt, and a child awaiting its harness's return.

A child on another machine belongs to the daemon of the machine that runs it, because this machine's `pane.list` says nothing about a pane there. `bellwether doctor` names such a parent, and says when its daemon records an exit.

## A blocked or stuck child

When a `blocked` event arrives, the child waits on a question. Read its screen with `agent_read` and `lines`, then answer with `agent_send` keys. Text sent to a child on a dialog comes back in the reply with the dialog, and Bellwether types nothing (issue #821).

A `stuck` event means herdr still reports the child as working, but nothing has changed for 10 minutes. Read its screen first. If the child hangs, stop it with `agent_stop` and `force`, then resume it as above.

With an `inactive` event, the child has been inactive for its threshold. It may have finished without reporting, so read its last message before you decide.

## Retiring a child

A child never removes its own worktree. Its harness starts commands in that directory, and pi resets to it before every command, so a child that deletes it fails each command after that, `cd ~` included. The daemon removes the worktree after the tab closes, and only when it can prove the work exists somewhere else.

A finished child calls `request_retirement` and then closes its own tab. The worktree stays where it is. Alternatively, a parent's `agent_stop` closes a child and retires it, whether or not the child asked. Either call records the worktree and the branch on the child record before the tab closes. The stop and herdr's report that the pane closed both start the cleanup. It runs once, from whichever finds the pane gone first, and never waits for a daemon restart.

The daemon also records a request for a directory that retirement keeps, with the reason, so the parent reads that the child finished rather than finding a record that never heard from it. Retirement leaves that directory alone, and `retirement left ... in place, because ...` gives the reason. Requests from a child on another machine get the same treatment: they cross the relay, and the parent's daemon writes the kept request on the record it stores. The answer gives the directory and why it stays.

A retirement doesn't read the person's inbox. Closing the cards of a session that retired is the inbox's own job: its watcher can ask Bellwether whether a session still exists, and nothing in Bellwether reaches for an inbox when it ends a session.

A session that spawned children of its own says what happens to them when it retires, and the call fails, with nothing written, when it says neither. The field takes one of two values. `children: "freed"` frees each child, through the same code path `agent_free` uses. `children: "adopted"` moves them to the retiring session's own parent, the grandparent of those children. The value `adopted:<target>` names either that parent's registry id or the address of one of the session's peers. The refusal gives the grandparent's id, so the caller accepts that default in one word. `agent_stop` takes the same field, where `adopted` with no target means the parent that closes the child. An adoption writes each child record into the target's registry, then drops it from the registry it leaves, and leaves the child id and the run unchanged, so the tree shows it once. It fails on a target that has exited or moved away, on the retiring session itself, and on a child that runs on another machine, because a disposition moves records only between parents on one machine. A childless retirement omits the field and behaves as it did.

A parent record that the prune removes frees the children it still keeps, so no child record points at a record the prune removed. A child that the prune cannot free there, such as one that runs on another machine, keeps its parent record, and the prune says why. The prune also leaves an exited child unarchived while that child's own registry keeps children that still run, because the archive would take away their one link to a resume.

Retirement removes a worktree only when the record names it as the child's. A spawn starts a child in a directory that existed before the child did, so the spawn makes the claim itself: `owns_worktree` marks that directory as this child's worktree, made for it by the parent, and the record keeps the claim as `ownsWorktree`. The spawn refuses the claim on a main worktree before it writes a record or opens a tab ([#902](https://github.com/elecnix/bellwether/issues/902)). The refusal gives the path and the sign that marks it as main, so the parent can make a worktree for the child or leave `owns_worktree` out. A resume that starts a new child refuses it on a main worktree too. Retirement checks again, but only against what git shows at that moment. When the default branch is the one sign that marks a shared checkout as main, the sign disappears once the child switches branches there. Without the claim, retirement leaves the directory alone, because it may be another session's worktree or the repository's shared main checkout. A session whose directory is no git worktree, and whose record claims none, can still retire itself. `request_retirement` records the request and keeps the directory in place, as `agent_stop` does for that session ([#639](https://github.com/elecnix/bellwether/issues/639)). Such a directory is the usual home of an orchestrator or a planner, which spawns children to make the worktrees. When `request_retirement` refuses, the first words of the refusal name the check that failed: the session, the worktree or the branch. A child that made a worktree of its own names it as `worktree` on `request_retirement`, which retires that one instead of the one it stands in, such as a child spawned in the shared checkout. A move or a teleport keeps the claim only when the destination's machine finds that directory is no main worktree, and [the move page](moving.md) gives the rule ([#939](https://github.com/elecnix/bellwether/issues/939)). Each place the child left keeps whether it was the child's own. A child whose work is a pull request merges it before it retires, as [the rules for a child's pull request](child-briefs.md) set out.

A person can also reopen an exited child's session by hand in another directory, and `agent_adopt` then brings the same child back. The child keeps its claim only when the session runs in the same worktree, in any of its folders. For a child on another machine, that means the claimed directory or a path below it. Anywhere else the claim ends, the reply says so, and retirement leaves both directories in place.

Sometimes herdr closes a pane and the watcher never hears of it, as when a far subscription stops delivering events.
 The record then kept reading as working, and the stuck and inactivity backstops raised alerts about a pane that no longer existed. Before such an alert goes out, the watcher now asks herdr once for the pane. When herdr no longer lists it, the record ends as an exit, with `pane <id> gone by <time>, with no event saying how`, and the parent hears one `exited` event instead of the alerts.

Once herdr reports the pane gone, the daemon removes the worktree and the branch, but only when all of these hold:

1. herdr lists neither the pane nor any pane in its tab.
2. The worktree isn't a main worktree, matches the one recorded, has a clean status and no stash on its branch.
3. One of three proofs shows the work exists elsewhere:
   - The default branch contains a commit the branch made itself.
   - Every commit on the branch is on a remote branch as of the last fetch.
   - GitHub shows a merged pull request whose head is the tip.

   A pull request closed without merging doesn't count as a proof. Neither does a branch with no commit of its own, such as one cut from the default branch and never committed to: the default branch contains its tip, yet nothing shows that anyone worked on it ([#599](https://github.com/elecnix/bellwether/issues/599)). The tip of such a branch is a commit on the default branch's first-parent line. A merge commit brings a branch's own tip in beside that line, so the merge counts as the proof. A fast-forward puts the tip on the line, so the daemon reads the branch's reflog for a commit made on the branch that the tip contains. A branch that only followed the default branch by fast-forwards has none, and the refusal says so.
4. No live child stands in the worktree or in a folder inside it, under any parent on this machine, and no process works inside it. The registry protects the working directory of a child that has not exited, whatever the process table shows, and the refusal gives that child's name, id, pane and parent session.

A resume, a restart and a move each take the child's lock, and the cleanup takes the same lock from its first check to the removal. A resume that arrives during the checks waits for the verdict. When a resume already has the lock, the cleanup leaves everything in place until the next exit or daemon start. Before it removes anything, it reads the child's record again. A child that came back keeps its worktree, and its record doesn't get an outcome ([#211](https://github.com/elecnix/bellwether/issues/211)).

The removal runs `git worktree remove` without `--force`, so git itself refuses a worktree that holds changes.

Bellwether leaves a child it holds by adoption, a detached HEAD and any main worktree in place. A worktree on another machine goes through the daemon there, on the parent's request, after the same checks on that machine, as [Retiring a child there](remote-machines.md#retiring-a-child-there) describes. That section also covers the worktree a moved child left on the parent's machine. A worktree counts as main when its git directory is the repository itself, when git lists it first, when it has the default branch checked out, or when its name is `main` or `master`.

An adopted child that a resume brought back runs in a harness Bellwether started, so retirement treats it as a started child ([Adopted sessions](adopted-sessions.md)).

`agent_stop` waits up to 10 seconds for the cleanup, and its reply ends with one line about the worktree:

| Case | The line |
| --- | --- |
| Removed | `Retired: removed worktree <dir> and branch <branch>, because <proof>.` |
| Removed, with a worktree on another machine retired there | `Retired: removed worktree <dir> and branch <branch>, because <proof>. On <machine>, the daemon there removed worktree <far dir> and branch <far branch>, because <proof there>.` |
| Removed, with a worktree that stays on another machine | `Retired in part: removed worktree <dir> and branch <branch>, because <proof>. <far dir> on <machine> stays in place: <why>.` |
| No proof | `Retirement left worktree <dir> and branch <branch> in place, because Bellwether could not prove the work merged: <what git found>. Push the branch or merge it, then remove the worktree and the branch by hand.` |
| Another check failed | `Retirement left worktree <dir> and branch <branch> in place, because <the check and what to do>` |
| Pane still listed | `Retirement pending: Bellwether removes worktree <dir> and branch <branch> once herdr no longer lists the pane, if it can still prove the work merged. agent_list and retire.log show the outcome.` |
| Kept directory | `Retirement pending: <dir> is not a worktree the record says is the child's to retire, so it may belong to another session, or be the repository's shared checkout, which is never removed. Nothing is removed here once herdr no longer lists the pane.` The request records the reason, and the outcome reads `refused` with the same reason. |
| Not a git worktree | `Its working directory <dir> is not a git worktree, so retirement leaves it in place.` |
| No claim on the directory | `Retirement leaves <dir> in place: nothing on the child's record says that worktree is its to retire, so it may belong to another session, or be the repository's shared checkout, which is never removed. A parent that makes the worktree for its child passes owns_worktree to agent_spawn, and a child that made one of its own passes worktree to request_retirement.` |
| Main worktree | `Retirement leaves <dir> in place: it is the repository's main worktree (<why>), and Bellwether never removes a main worktree.` |
| Directory already gone | `<name>'s working directory <dir> no longer exists, so retirement had no worktree left to remove.` |

On the child record, `retireOutcome` shows `removed`, `partial` or `refused`. After a removal, `retireProof` records the proof. After a refusal, `retireReason` states the failed check and what a person would do about it.

`removed` means retirement removed every worktree the record knows of. `partial` means it removed at least one, and another is still there. The daemon on each machine judges the worktrees there, and any of them can fail. When the parent's daemon has no connection to a machine, the worktree there stays. Under `retireIntent.far` the record lists each worktree on another machine with its own outcome. The `retire.log` line lists those still in place under `stays`, and `retireReason` describes each worktree that stays.

Each outcome also goes to `~/.bellwether/retire.log` as one JSON line, and `agent_read` puts the line above the child's last message. After a restart mid-retirement, the daemon finishes the remaining steps. Resuming a child cancels its request. Bellwether refuses to resume a child whose retirement removed its worktree until the directory exists again.

## A working directory that no longer exists

When a child's working directory no longer exists, `agent_read` says so on its first line, before the child's last message, and `request_retirement` refuses with the same news. The child's Bellwether tools don't run in that directory, so it can still call `parent_report`. `agent_stop` still closes it.

A resume refuses that directory as well, and it reads the retirement's intent rather than only its outcome. A daemon can stop between removing the worktree and writing its stage, and the record then has no `retireOutcome`. The next resume takes the lock at once, because the dead daemon's pid no longer holds it, and the intent is what tells that resume the directory no longer exists (issue #367).

## Pruning old parent records, briefs and logs

Every session that says hello writes a parent record under `~/.bellwether/parents/`, and each spawn writes a brief and, for Claude Code, an MCP configuration. The daemon prunes these files a minute after it starts, then every hour. `parentVerdict`, `childVerdict` and `childFileVerdict` in `src/core/hygiene.ts` decide what goes, and `src/core/exited.ts` keeps a record's archived children.

The daemon keeps a parent record while any of these is true:

- a session of that parent has a connection to the daemon;
- one of its children has not exited;
- its outbox contains an unread event, or its spool contains a report the parent has not read;
- it asked for a restart, or one of its children is partway through retirement, and a session of that parent stays connected to the daemon, because that session's service is what ends such a request.

The prune gives up a request whose bound passed once its parent's session ended (issue #338). With no service behind it, that request kept the record from ever going stale and made doctor fail on every run. The prune writes the reason on the record, with a line in `retire.log` for a retirement, and logs the request with the bound nobody met. A crossing under way stays as it is, and so does a restart whose answer is in doubt, because the daemon that runs the crossing and the relay link that keeps the answer stay outside any session. Once the relay returns, the parent's daemon sends `relay-restart-again` for the same request. The daemon on that machine fills the record from the answer it kept, or from the panes its herdr lists when it stopped before keeping one ([#366](https://github.com/elecnix/bellwether/issues/366)).

A record does not hold an exited child for long. Once nothing waits on one, the prune moves it into the parent's archive: a file under `~/.bellwether/parents/<parent id>/exited/`, with a small index beside it. The child rule leaves a child in the record while it runs, while a retirement or a request is in flight on it, while it holds a pane its session left for a resume, while an event about it waits in the parent's outbox undelivered, while a call holds the lock on it, while it ran on another machine this machine has not drained since the exit, and for an hour after the exit. One write of a record then costs what one child costs, however many the session has spawned (issue [#447](https://github.com/elecnix/bellwether/issues/447)).

The archive holds the child's whole record, not a summary, because a resume needs its briefs, route, reads and worktree claim. Each entry waits for a week counting from when the prune archived it, and a resume by name that finds the child there writes the record back under the same child id and then drops the entry. A session that crosses to another machine takes its archive along. After the week, the entry goes and a resume by name no longer finds the child. Its session transcript still holds its conversation.

When none of the conditions above holds, a record goes with its outbox, spool and archive, once it has been quiet for its period:

| Record | Period | Why |
| --- | --- | --- |
| never had a child, and an empty archive | 1 hour | It stores only the session's identity, which the next hello writes again. |
| with a child in its archive | 7 days | A resumed session finds its children by it, and a person resumes an archived child by name for as long as the entry stays. |

Briefs and MCP configurations go once their child exits or a prune removes its record. A brief the child never read stays, and so does the record of a child in the archive, so a resume can still hand it over. A spawn writes these files a moment before it saves the record, so a file whose child is missing from every record gets an hour's grace. Files of a child that runs here for a parent on another machine stay until `bellwether relay-cleanup` removes them.

Logs rotate at 1 MiB: `daemon.log`, `adapter.log`, `retire.log`, `move.log` and `restart.log` each move to `<name>.1`, replacing the older copy. Each fresh log starts with one line that names that file, so each log keeps at most 2 MiB.

A daemon a client starts writes its stderr to `~/.bellwether/daemon.log`, mode 0600. That file is where the daemon says what it did: the entry point it started from and the build it is. It also gives the reason a hand-over replaced the daemon before it, and each relay failure goes there too. `bellwether daemon` run in the foreground keeps writing to the terminal, because a person watches that one.

An adapter runs inside its session's process, where standard error is the harness's terminal, and the harness draws its interface there. So the pi extension keeps its lines in `~/.bellwether/adapter.log`, mode 0600, one JSON line per message, carrying its time, adapter, process, session and message.

A message a person has to read goes to the session instead, which is how a session hears that its daemon did not start. The retry progress of a start stays a file line, and that is the diagnosis above about a session that starts before its daemon. To watch an adapter's lines at a terminal of your own, set `BELLWETHER_ADAPTER_DEBUG=1`, which sends each of them to standard error too. A session never sets it.

`bellwether doctor` shows the growth before it becomes a problem:

```
  info  state: 65 parent records, 42 stale; 6 briefs, 6 MCP configurations; 3 spool files; 9 archived children
  ok    outbox: nothing waits, in 3 outbox files, and 8 read entries
  info  logs: daemon.log 2 KiB, retire.log 1 KiB, each moved to <name>.1 past 1 MiB
  info  prune: last ran 2026-11-27T09:00:00.000Z, removed 42 parent records, 3 archived children, gave up 1 request
  info  request: retire of reassign-probe (child e0f465b4 of claude-code-e1cce4d7), acted since 2026-11-27T20:50:23.130Z, outlived its bound 2026-11-27T21:50:23.130Z. No session of that parent is connected, so nothing will ever end it: its owner was the watcher's retirement, which runs once herdr no longer lists pane w74:p30. The next prune gives it up.
```

The `outbox:` lines split what waits in the outbox files by what became of it: `delivered and unread` for events the daemon delivered to a parent that never stamped a read, `undelivered, and a parent session is connected` for events that parent hears at its next turn, and `undelivered, and no parent session is connected` for events nothing will deliver until that session comes back. Each line gives the age of its oldest entry. The `and a parent session is connected` group is nearly always empty, because the daemon pushes an event to a connected parent as soon as it arrives, so a wait shows there while a connection comes up. A `bellwether watch` parent never stamps a read, so its events stay in the first group and replay on every hello. That line warns for this reason. An event a newer state replaced counts as superseded, on a line of its own, and stays out of the three.

Stale means the next prune would remove it. Doctor's prune line comes from `~/.bellwether/hygiene.json`. Parents with a running child each get a line of their own, while the rest appear in the count. Doctor prints such a request once, as that `info` line, and the prune gives it up at its next run.
