# Children on another machine

`agent_spawn` with `machine` starts the child on another machine's herdr. The parent's machine opens every connection. Its daemon dials the child's machine and collects the child's reports there. The child's machine never connects back.

## Requirements

- Bellwether installed on both machines. The daemons speak the lower of their two protocols, so the machines may run different releases, and a relay needs both at protocol 4 or later. The far end of each connection runs the `bellwether` command. SSH's non-interactive shell often has a shorter PATH than a login shell, so when that PATH has no `bellwether`, the far end tries `~/.local/bin`, `~/.npm-global/bin`, `/home/linuxbrew/.linuxbrew/bin`, `/opt/homebrew/bin`, `/usr/local/bin` and the `bin` directory of each nvm Node, newest first, and runs the first `bellwether` it finds. A global npm install under `~/.local` works on a machine whose non-interactive PATH leaves out `~/.local/bin`.
- A saved herdr profile for the other machine on the parent's machine, so that `herdr machine list` shows it.
- herdr's integration for the child's harness on the child's machine: run `herdr integration install pi` there for a pi child, and `herdr integration install claude` for a Claude Code child. herdr reports a session only through that integration, and a child without a recorded session can't move, restart or resume. The spawn reply warns when it is missing ([harnesses](harnesses.md#capabilities-by-kind)).
- SSH from the parent's machine to the child's machine, with a key and no prompt. The target in the saved herdr profile has to resolve on the parent's machine, which is the only direction Bellwether connects in. Bellwether reaches the child's herdr through `herdr remote-api-bridge` on that connection, the same way `herdr --machine` does.

A pi child on the other machine also needs that machine's pi to load a Bellwether extension with the guard from [#50](https://github.com/elecnix/bellwether/pull/50), or the spawn refuses. The 0.1.4 on npm lacks it. Until npm publishes a release that includes the guard, install the build under test there from a packed tarball, as [Upgrading](upgrading.md) describes, and point pi at the installed package directory:

```sh
pi remove npm:@elecnix/bellwether
pi install "$(npm root -g)/@elecnix/bellwether"
```

That setting is temporary. Once npm has the release, `pi remove` the directory and run `pi install npm:@elecnix/bellwether` again.

The child's machine never reaches the parent's machine, so it doesn't store a key or a name for it. For a route, the parent sends only the name, and that machine reads the launcher from its own routes file. Channels follow the same rule: the child loads the list on its own machine, and the parent sends only the names it added there ([channels](channels.md#a-child-on-another-machine)). Bellwether uses your SSH configuration as it stands, with `BatchMode=yes` and keepalives. It doesn't add a key or write anything under `~/.ssh`.

## Report path

Each machine runs its own daemon, and the parent's daemon keeps the registry of record.

Each report moves through the following steps. Step one runs over SSH from the parent's machine.

1. Before the child's tab opens, the parent's daemon runs `bellwether relay-register` on the child's machine. On that machine, the command writes the MCP config for a Claude Code child, and it sends the relay record to that machine's daemon, which writes it. The daemon is the record's only writer, so the command can't overwrite a change the daemon made ([#486](https://github.com/elecnix/bellwether/issues/486)). The record lists the child and the parent id, and it leaves out any address for the parent's machine. A resume finds the record of the child's earlier run there. The daemon then replaces what describes the new run and drops the retirement. It keeps the messages, the pushed list, the secret grants and the requests that still wait, and it counts the waiting reports again.

   - From standard input, the command reads the child's brief, so the brief never appears on a command line. It writes the brief inside the child's working directory on that machine, as `.bellwether/brief-<child id>.md` with mode 0600, and a harness whose launch line carries a pointer to its brief points at that copy. A harness reads a file there without asking to leave its working directory. A `claude`, `pi` or `omp` child takes its brief as a message instead: the parent's daemon sends `relay-message` with `awaitSession`, and the daemon there waits for the child's session to connect before it pushes the brief. When none has connected by the end of the wait, that daemon keeps the brief on the child's relay record (`hold`) and offers it when the session connects, rather than answer a reason the parent would type into a pane that may still draw its startup screen (issue [#459](https://github.com/elecnix/bellwether/issues/459)). The copy on that machine stays as a reference for a person there. The parent's machine stores a copy of what the parent sent. A resume reads that copy, and it wins when the two differ. That `.bellwether` directory holds a `.gitignore` of `*`, so git ignores it and `git status` doesn't list it. A spawn with no `cwd` puts the brief in that machine's `~/.bellwether/prompts/<child id>.md`. A `cwd` that doesn't exist on that machine fails the spawn.
   - For a pi or omp child, the command prints the path of that machine's pi extension, which the child loads with `-e`.
   - The command resolves the child's channels from that machine's list, together with any name the parent sent. Its answer gives every entry on the launch line and the plan that the parent's record keeps ([channels](channels.md#a-child-on-another-machine)). An entry that machine cannot load fails the command before it writes a record, a brief or a tab.
   - The command prints the variables that the harness needs in the child's tab, as `env`. It computes them on that machine, so a path in one points at a file there. The parent's daemon passes them to the tab and writes them in no record, on either machine. A variable that points at a key file stays a path. Registration never opens the file, and the harness reads it in the tab.
   - The command leaves out a variable that only means something on one machine: herdr's `HERDR_SOCKET_PATH`, `HERDR_PANE_ID` and `HERDR_ENV`, Bellwether's `BELLWETHER_HOME` and `BELLWETHER_DAEMON_SOCKET`, and a path under a home directory that machine doesn't have. It lists each one it left out in `envDropped`, and the spawn reply lists them once, by name and reason, never by value.
   - When the harness can't start without a variable, as omp can't without `OMP_SKIP_SETUP`, the spawn refuses a machine whose Bellwether hands back no variables, or one that left that variable out.
   - The command also prints the version and build of that machine's Bellwether, and a refusal from an older install quotes them.
   - If the copy fails, the spawn fails before any tab opens, so no child starts without its task. When the child exits, when `agent_stop` closes it, or when its spawn fails, `bellwether relay-cleanup` asks that machine's daemon to remove the brief, the MCP config and the relay record. The daemon counts the waiting reports and writes the record in one step, so an acknowledgement that arrives meanwhile can't leave a count of a report the parent already took. A relay record whose reports still wait for the parent's daemon stays until that daemon collects the last of them. Both commands start that machine's daemon when none runs, and a daemon from before 0.1.36 that stays gets a refusal that gives the release it needs, and neither command writes the record. When `agent_stop` can't reach the machine, its reply says which files stay there and the command that removes them.

2. For each machine that runs one of its children, the parent's daemon keeps one SSH connection open. At the far end, `bellwether relay-bridge` joins the connection to the machine's daemon socket and starts that daemon if none runs. Over the connection, the parent's daemon subscribes to the reports that wait there for its parents. The answer to that subscribe lists what the daemon there serves, as its `sessions` answer does, so a parent reads once, at the connect, which requests that machine knows ([#318](https://github.com/elecnix/bellwether/issues/318)). herdr names a saved machine twice, by id and by label, and a record may carry either one. Bellwether resolves both to the machine's id, so one machine has one connection and one line in `bellwether doctor`, whatever spelling a record gives it.

3. The child calls `parent_report`, which goes to the daemon on its own machine. That daemon writes the report to its relay outbox under `~/.bellwether/relay/outbox/`, with mode 0600. It then hands the report to the parent's daemon when that daemon has a connection to it.

4. The parent's daemon checks the parent and the child against its registry, including the child's host, which it compares by the machine's id rather than by the spelling in the record. It writes the report to the parent's spool once per receipt, then acknowledges it. Only after that acknowledgement does the child's machine delete its copy. If a connection drops between the two steps, the report arrives again on the next connection, and the parent's daemon drops the second copy. Each receipt lands once.

`agent_read` on a remote child reads its transcript on that machine over the same connection, and it works after the child exits too. An `idle` event from that child quotes its last message, read the same way. When the connection is down, or that machine has no message for the child, the event says Bellwether couldn't read the message and why, then gives the child's last screen lines under their own label. The watcher waits at most 5 seconds for that read, so one slow machine doesn't hold back the events of other children.

When the machine is unreachable, the reply says so and returns the child's last report.

A resume goes back to the machine where the child last ran. To change that machine, call `agent_move`. [moving.md](moving.md) describes it.

## Events judged on the child's machine

A child's own machine judges its turns, because the facts sit there: herdr's status for its pane, the events its adapter sends, and its transcript ([#693](https://github.com/elecnix/bellwether/issues/693)). Its daemon runs the rules a parent's daemon runs for a child beside it. It sends each `stuck`, `inactive` and `idle` event through the relay outbox, the way a report goes. A `stuck` event carries the open call. An `idle` event carries the turn's last message and its outcome. When the child can't report, its parent gets a `mute` event by this path too ([#552](https://github.com/elecnix/bellwether/issues/552)).

The hand-over works in four steps:

1. In its subscribe, the parent's daemon lists these events among what it takes. A daemon there sends them only to a parent's daemon whose subscribe lists them, so an older parent's daemon goes on judging the child itself.
2. Once the child's adapter says hello there, that daemon sends the pane it judges the child in, with herdr's turn number at that moment.
3. The parent's daemon writes that pane on the child's record and stops judging the child in it. It still tells every turn up to that number, so no turn goes untold across the hand-over.
4. Some children stay with the parent's daemon, which reads their screen as before: a child whose adapter never says hello, and a child whose harness doesn't record its turns where that machine can read them.

The daemon there follows the child's pane, not its adapter's connection. When the adapter's last connection closes, that daemon goes on judging the pane and reads the turn from the child's transcript. A daemon there that starts again follows each pane its relay records name, with no hello, and announces it once more under the receipt it used before. It stops when the pane ends, or when the child's next run says hello from another pane.

When herdr refuses that daemon's subscription, or anything else stops it judging a pane, it hands the child back with a `released` entry. Each hand-back opens a new epoch on the relay record, and every entry records its epoch. The parent's daemon then judges the child again from its next turn. It ignores a `stuck`, `inactive` or `idle` entry from any epoch but the one the child's record names, so a judge there that missed its own hand-back can't speak twice.

Each event enters the relay outbox under a receipt made from what it tells, such as the call's id or the turn's number. Only then does that daemon note it on the relay record. A daemon that stops between the two sends the same entry again, and the parent's daemon takes it once. The parent's daemon also offers an `idle` event only for a turn newer than the one its record says the parent heard, and a `stuck` event only for a call other than the one it told. [model/FarJudge.tla](https://github.com/elecnix/bellwether/blob/main/model/FarJudge.tla) checks the hand-over, the hand-back, a closed adapter connection, a dropped link and a restart of the daemon there. Its `OneJudge` invariant states that a live child always has a judge on one side, or a hand-back that the parent's daemon hasn't taken yet.

The thresholds of `agent_spawn` and of the `watch` field of `agent_patch` reach that machine too: a spawn passes them to `relay-register`, and a patch of a live child sends them over the connection. When that machine can't take them, the reply says so and names the thresholds it keeps.

### Dialogs and the end of a pane

Once a machine's daemon also reports the dialogs and ends of every child it judges, the parent's daemon stops subscribing to that machine's herdr ([#762](https://github.com/elecnix/bellwether/issues/762)). The daemon there reads each child's pane in its own herdr and sends two more events through the relay outbox:

- A `blocked` event carries the dialog's text and the last lines of the screen. The parent's daemon words it as it words its own, and Bellwether still never answers a permission question. It answers one kind of dialog, a Claude Code startup question for a child it started. That answer goes back as a `relay-answer` request, and the daemon on the child's machine types it into its own pane. The decisions it made come back with the reply, and the parent's daemon writes them on the child's record.
- An `exited` event says how the pane ended, with the exit code when herdr gave one. It starts the child's retirement and the cleanup of its files on that machine, once, just as an exit the parent's daemon read itself does.

The hand-over starts when the parent's subscribe lists `relay-report.ends` among what it takes and the daemon there says in its `judging` entry that it covers the pane's dialogs and its end. Even then the parent keeps its subscription until it has told every turn up to the one that entry counts after, since those turns are still its own to tell. Older daemons never claim that coverage, and for them nothing changes. If the daemon there hands judging back with a `released` entry, the parent's daemon opens its subscription again and reads the pane from a snapshot.

A pane can end while the daemon there is down. When it starts again it finds the pane gone and sends the exit as `missing`. Each exit has a receipt made from the pane and the run, and the relay record notes the exit only after the entry is in the outbox. However often either side restarts, the parent hears one exit. [model/FarJudge.tla](https://github.com/elecnix/bellwether/blob/main/model/FarJudge.tla) checks that the parent records a pane's end once, and that the far daemon's entry reports a pane that ends after the parent dropped its subscription.

A daemon there can stop answering while ssh still forwards and its socket accepts connections, as a stopped process does. A quiet machine and a stopped daemon send the same blank heartbeat, so once a daemon serves ends it answers a `relay-ping` at each heartbeat, and three in a row without an answer end the connection. Then the parent's watcher sends one `unreachable` event to the holder of live far children there. The event specifies the machine, the children left unobserved, when the machine last answered and why it is silent. When the machine answers again, the watcher sends one `reachable` event, and any verdict that waited there arrives, each once. That notice never brings back the parent's own subscription, because that would put two judges on one child. A halt shorter than the watcher's next look passes before the notice. A parent that restarts during the same outage may repeat the notice once, because the parent record doesn't keep an outage mark to make it durable. [model/FarJudge.tla](https://github.com/elecnix/bellwether/blob/main/model/FarJudge.tla) checks one notice per outage and one when the machine answers.

## Messages to a child there

`agent_send` to a `claude`, `pi` or `omp` child on another machine puts the message in the child's session, as it does on this machine. Over the connection it already holds for reports, the parent's daemon sends `relay-message`. The daemon on the child's machine pushes the message to the child's own Bellwether server or extension there, and its result says whether the session took it.

Wherever the child runs, the timing matches: a busy child takes the message after the tool calls in flight and before its next model call, while an idle one starts a turn on it.

Until the child's model reads the message, its text stays on the child's relay record on that machine. A session that reconnects to that daemon takes it again. The read then waits in that machine's relay outbox, as a report does, and the parent's daemon takes it once and acknowledges it. `agent_list` shows the message as read from then on.

When the child's session there does not take the message, the daemon on that machine types it into the child's pane, and the record gives the reason. That daemon reads the pane with its own herdr, and it types only into a child at rest. herdr reports the child `idle` or `done`, and a dialog does not wait on the screen. The input box reads EMPTY or GHOST. For a message that crosses the relay, the daemon on the machine that runs the pane reads it and types there. The parent's daemon types nothing for that message.

The message remains undelivered, and Bellwether types nothing, when that machine cannot gate the pane:

- That machine runs a Bellwether that predates the gate. Its daemon answers without proving the pane is at rest, and the reply gives the machine, its version and the update that brings the gate.
- That machine runs a Bellwether that predates `relay-message`. Its daemon answers `unknown_type`, and the reply gives the release that brings the request.
- The connection to that machine is down before the message goes out.

A `claude`, `pi` or `omp` child there still receives a session message, because the gate applies to the typed path alone. A harness with no session path, such as `codex`, receives nothing until that machine updates its `@elecnix/bellwether`.

After `relay-message` goes out, the connection can still end before the answer comes back. By then that machine may have pushed the message to the session, so herdr types nothing.

Bellwether replies that the answer is unknown, marks the message `relayInDoubt` on the record, and `agent_list` shows it. A wait that runs out counts the same. Once the connection is back, the parent's daemon sends `relay-message-again` for that message. When the `pushed` list on its relay record contains the message, the daemon there replies from that list. Otherwise it pushes the message, once. So the session holds one copy, and that answer clears `relayInDoubt`. A Bellwether there that predates `relay-message-again` answers `unknown_type`, and the message stays in doubt, because asking that daemon again could push a second copy.

## Adopting an agent on another machine

`agent_adopt` takes a pane on another machine. Name the machine with `machine`, or write the target as `machine:pane`, as in `child-box:w1:p5` or `child-box:first-mate`. A target with one colon whose halves form a pane id, such as `w7R:p1`, names a pane on this machine. When this machine has no such pane and a saved machine has the label `w7R`, the call refuses and names both readings. The parent's daemon reads the pane from that machine's herdr, through the same `herdr remote-api-bridge` connection that watches a child it spawned there. It then sends `relay-adopt` over its relay connection to that machine, and the daemon there records the adoption as a relay record with the pane, the harness session and `adopted: true`.

That daemon answers who watches the pane, because its registry lists the children of the parents on that machine, and its relay records list the adoptions of parents on other machines. Once a parent frees a child, its record serves the pair's messages alone, so the pane is free to adopt (issue [#564](https://github.com/elecnix/bellwether/issues/564)). Bellwether refuses an adoption in four cases, and each refusal says why:

- this machine's `machine.json` doesn't record a herdr, so it has no saved machines, and the error gives the `bellwether machine herdr` command that sets one;
- herdr has no saved machine by that name, and the error lists the saved ones;
- herdr recognizes no agent in that pane;
- a parent already watches that pane, on that machine, through an earlier adoption from a third machine, or through a child that a parent on a third machine started there, and the error gives that parent and the child's name;
- the Bellwether on that machine predates `relay-adopt`, and the error gives the version it runs and the release that brings the request, 0.1.6.

An adoption from a third machine stops counting once herdr shows a different session in that pane, because herdr reused the pane id for another agent. An adoption that takes the pane over removes that claim, whether it comes from a parent on the pane's machine or from yet another machine. The parent that left the claim sees the new session through its own watcher: its child exits, and `relay-cleanup` removes whatever claim remains.

An adoption of the pane again by the parent whose claim went stale gives the new session a new child id, not the old one (issue #244).

A child that a parent on another machine started holds its pane there while its own Bellwether server or extension stays connected to the daemon on that machine. Once its harness ends, the pane is free, even when the parent's `relay-cleanup` never reached that machine.

A connection that ends, or a wait that runs out, can lose the answer to `relay-adopt` after the request went out. That machine may have recorded the claim all the same. In that case the parent writes the child record anyway, marked `adoptInDoubt`, and its reply says the outcome is unknown. Until the doubt clears, the watcher doesn't send events for that child. It asks the machine again, and waits longer after each failed ask, up to a minute. When the machine kept the claim, the doubt clears and the watcher follows the child from then on. When it refuses, the child exits with the reason in its exit event. `agent_adopt` on the same pane asks again too.

The child record on the parent's machine has the machine as `host`, the pane, the session id from that machine's herdr and `origin: adopt`. Its transcript stays on that machine, and `agent_read` reads it over the relay connection.

When the connection to that machine drops, the child is unreachable, not exited. `agent_list` shows `unreachable since <time> (last seen <status>)` in its state column. The watcher never reports that child stuck or exited while the link is down, because its silence is the link's. Once the child's inactivity period passes, the inactivity notice starts the parent's turn and says the child is unreachable, not exited.

When the machine answers again, the watcher takes a fresh snapshot and the child goes on under the same child id, with no second adoption. A turn that finished during the outage arrives once, as an `idle` event. A restart of the daemon on that machine drops only the relay connection, which reconnects, and the herdr connection that carries the child's status stays up. The new daemon reads the adoption from its relay record on disk.

An adopted child on that machine can call `parent_report` when its session loaded Bellwether at its start, through pi's package or Claude Code's plugin. That machine must also run Bellwether 0.1.7 or later.

The adapter in the session already has a connection open to the daemon there. That daemon gives the adapter `parent_report` once the claim arrives. It then keeps each report from that session under the adoption's child id in its relay outbox. A message from `agent_send` crosses to that session over the relay when its adapter takes messages, and that machine runs Bellwether 0.1.8 or later.

The parent's daemon collects it over the same connection as a report from a spawned child. A session that didn't load a Bellwether adapter can't report, and the `agent_adopt` reply says which kind of session the parent adopted. [Adopted sessions](adopted-sessions.md) covers both kinds, on this machine and on another.

When the child's pane closes, the watcher runs `bellwether relay-cleanup` there, which removes the adoption.

A harness can quit and leave its pane open, and then the child exits. `relay-cleanup` drops that claim too. Bellwether keeps watching the pane, as the exit event says. Resuming the same session there makes the same child, as after a quit and a `--resume`. Under its child id, the watcher brings it back and records the claim on that machine again.

A child adopted on the parent's own machine comes back only when no parent on another machine adopted the pane in the meantime. Otherwise the wait ends, so the session answers to one parent. It then follows the child's status. Its session gets `parent_report` and its messages back. Another session in the pane, or the pane closing, ends the wait.

Should the parent's watcher miss the return, as when its daemon was down, `agent_adopt` on the pane brings the child back under its child id, and the reply reports it. A daemon on that machine may hold the session under another child id, and that id then stands for the session. The reply gives both ids, and the old record keeps its exited status and gets `replacedBy`.

The parent's record and the claim on that machine record the same fact, and that machine can lose its copy, as after a reboot (issue #219). A message then meets the answer `this machine holds no running child`. For an adopted child, the parent's daemon claims the pane there again under the same child id and sends the message once more. The reply says the claim came back.

When that machine refuses the claim, because another parent holds the pane there, herdr types it into the pane. The record keeps `farRecordLost` with the reason, and `bellwether doctor` prints a `warn` line until the two agree. A spawned child's record there needs files only a spawn writes, so doctor names the child and how to re-register it. On a pane this parent adopted, `agent_adopt` asks that machine too, and reclaims the pane there if it has lost the claim.

A relay outage hides the pane from the parent's watcher. Another parent on that machine can take the claim (issue #257).

The session may also return to the pane, so the parent's record can match the pane again. Each time the relay comes back up, the parent's daemon sends `relay-adopt` again for each child it holds by adoption on that machine. A kept or restored claim leaves the child as it is.

When that machine refuses the claim, or holds the pane for this parent under another id, the child exits, and its exit event gives the reason.

If that machine does not answer at all, as when its Bellwether predates `relay-adopt`, the child stays as it is and its record keeps `claimUnconfirmed`. The watcher asks again, up to once a minute. Until the machine answers, `bellwether doctor` prints a `warn` line for that child.

A child the parent started on that machine has no claim there. It holds its pane only while its own adapter stays connected to that machine's daemon from the pane (issue #244). So each time the relay comes back up, the parent's daemon also sends `relay-confirm` for each child it started there (issue #298). The daemon there checks its adapter connections and what herdr shows in the pane:

- When the child's adapter connects from the pane, the child stays as it is.
- When another parent watches the pane, the child exits with the reason.
- When the adapter left, and herdr reports an empty pane or another session there, the child exits with the reason.
- When that machine lacks a record of the child, the parent's record keeps `farRecordLost`.
- When the child's session runs in the pane without its adapter, or the daemon there started after the adapter left, the answer doesn't settle it. The record keeps `claimUnconfirmed`, `bellwether doctor` prints a `warn` line, and the watcher asks again until the adapter connects.

A machine whose Bellwether predates `relay-confirm` leaves the child as it is.

That machine removes its record of a child the parent counts as ended, as after a failed restart. The harness can still come up later in the pane that restart kept. `agent_spawn` with `resume` then finds the child alive, and asks the daemon there to write the record again. From then on, reports and messages get through once the child's adapter connects. When another parent has adopted the pane in the meantime, the daemon there refuses, and the resume names that parent.

If that machine doesn't answer, the resume says so and doesn't send the prompt. The child still counts as exited. Call it again once the machine answers. A Bellwether there that predates `relay-confirm.register` can't write the record. When the record is missing there, the resume gives the update to install. [model/FarRegister.tla](https://github.com/elecnix/bellwether/blob/main/model/FarRegister.tla) checks the order of these steps.

A `relay-cleanup` can fail at a child's exit, as when the relay is down (issue #258). The claim, or a started child's files, then remain on that machine, and the child's record keeps `cleanupPending`. The parent's watcher runs `relay-cleanup` again, waiting longer after each failure, up to a minute, for 5 minutes after the first failure. That is the same bound a deferred restart waits.

Each time the relay to that machine comes up, the watcher tries once more, even after those 5 minutes. The child remains exited either way. Once the 5 minutes pass, `bellwether doctor` prints a `warn` line that lists what remains there and the command that removes it by hand. While a claim remains, a later run of the same session in that pane reports to a parent whose child exited.

## Restarting a child there

An `agent_restart` of a child on another machine travels over the relay connection that carries its reports. The request goes out as a `relay-restart`, and the daemon on that machine restarts the child as it would one of its own. It opens a new tab in the child's workspace and closes the old pane. Then it writes the child's start files again and resumes the same session under the same child id.

That daemon replies with the new pane, which the parent's record takes. Everything else in the record stays as it was, so the child's history, receipts and messages carry on.

The parent's daemon sends the bare model of the child's last launch with the request. The restart then starts the child on it as a local restart does, and the parent's record keeps it. When a restart names another model, the child starts on the one named. A restart that moves the child onto a route starts on the route and drops the bare model.

A daemon there that predates `relay-restart.bareModel` (Bellwether 0.1.44) restarts the child without the recorded model. The parent's record keeps the model for the next restart, and the reply says the restart ran without it.

The parent's record keeps naming the old pane, marked as closing, for as long as it asks. The parent's watcher then reads the close on that machine as part of the restart, not as the child exiting. If the daemon there refuses, the mark goes, and nothing changes on either machine.

A connection can end after the request went out and before the answer came back. By then the daemon on that machine may have restarted the child, so the parent doesn't claim an outcome. Bellwether replies that the outcome is unknown. `restartInDoubt` sits on the record, `restart.log` records `outcome: unknown`, and `bellwether doctor` prints a `warn` line. Bellwether turns away a second restart while the record is in doubt, since a second start could run the session twice on the far machine.

The answer usually isn't lost. On the far side, the daemon keeps it in the relay outbox, and the parent's daemon takes it when the connection returns, after which the record shows the new pane or the failure and `restart.log` records the outcome with `learned: true`.

A daemon that stops between closing the old pane and keeping that answer has nothing to hand over. When the relay returns, the parent's daemon sends `relay-restart-again` for that same restart. That machine settles the record from the panes its herdr lists. A pane that holds the session gives the new pane. With no such pane, the record shows the restart failed, because the act closed the old pane and did not start the session again. A pane list that still holds the session in the old pane means the act stopped before the close, and nothing changed there.

A machine whose Bellwether predates the question answers `unknown_type`, and the doubt stays as it was. Asking that daemon to act again could start the session twice.

One window remains, and the far machine's own start covers it. A restart that opened its tab and started the harness on a daemon that stopped before herdr reported that harness leaves a pane herdr lists as an empty shell. The question reads that pane as a session that never came back, and the record says the restart failed while the session may run there. No step on that machine closes the pane, so the session keeps running until its work ends.

Each case below refuses a restart, and the refusal gives the reason that applied:

- the daemon there predates the request, which came with Bellwether 0.1.10; the refusal reports the version that machine runs
- no herdr answers on that machine at the socket of the herdr session that the saved machine profile names
- the child's session is not on that machine, because its harness never wrote the session's file there
- that machine doesn't have a relay record of the child for this parent
- the machine is unreachable; the refusal reports the state of the connection

A failure can come late, after the old pane there has closed and before the session starts again. Bellwether marks the child as gone on the parent's record in that case, as it does when a restart fails on the parent's own machine.

## Restarting itself from there

A child on another machine that calls `agent_restart` with no target sends the call to the daemon on its own machine, which keeps only its relay record. As with a retirement, the request waits in that machine's relay outbox, under the `restart` field of a relay report ([#880](https://github.com/elecnix/bellwether/issues/880)). Over its open connection, the parent's daemon collects the entry and writes the request on the child's record. The parent's service then starts the wait. That request contains what a self-restart on the parent's machine contains: `nudge` or `nudge_text`, `via`, `model`, `key_file`, `add_channels` and `remove_channels`.

Before anything closes, the child hears back. Its answer starts with `Not this machine's child` and the parent's id, then gives one of three outcomes:

- Taken: the answer adds the reply from the parent's daemon, which states the request and says that the child keeps its pane when its harness can leave it cleanly. Once herdr on the child's machine reports the turn over, the parent's daemon sends the `relay-restart` that a parent's own `agent_restart` sends. The child comes back under the same child id, in the same pane when its harness can leave it cleanly, and reads its nudge once.
- Waiting, when no connection from the parent's daemon is open: the child keeps running where it is. On disk, the request stays under `restartRequest` on the child's relay record, and `bellwether doctor` on that machine prints a `warn` line until the parent's daemon collects it.
- An older Bellwether on the parent's machine predates the request. When that daemon is the one that serves the parent, the child's machine never sends it: the call itself fails by name, with Bellwether 0.1.44 given as the release to install. Should such a daemon subscribe while a request waits, the child's machine sets the entry aside as refused, and doctor prints the refusal.

When the request cannot run, the parent's daemon sends the child's session a message, never typed into its pane. That covers a wait that runs out, a route or channel change that the child's machine refuses when the act runs, and a relay that dropped before the act. With the cause, the record keeps `restartStalled`. A second call gets the wait text while one waits.

A second delivery of the same request leaves the record as it is. Because the parent's record keeps the receipt it took, a lost acknowledgement and a relay outbox that sent the entry again restart nothing. When the parent's daemon stops during the wait, the next service of the parent's session arms the request again. A wait that never saw the turn end gives up without closing anything.

## Retiring a child there

When a child on another machine calls `request_retirement`, the daemon on that machine receives the call. That daemon keeps only the relay record that a spawn or a move wrote there, while the parent's daemon keeps the child record. So Bellwether sends the request just as it sends a report ([#227](https://github.com/elecnix/bellwether/issues/227)). It waits in that machine's relay outbox until the parent's daemon collects it over its open connection. The acknowledgement brings that daemon's answer back to the child.

Each answer starts with `Not this machine's child` and the parent's id, then says what became of the request:

- Taken: the answer adds the reply from the parent's daemon, either the request and its checks or the reason for a refusal.
- Waiting, when no connection from the parent's daemon is open: the request stays on disk under `retireRequest` on the child's relay record. Meanwhile `bellwether doctor` on that machine prints a `warn` line for it. Closing the tab is safe, since the parent's daemon retires the child once it collects the request.
- Refused as an entry: the request stays on disk, and `bellwether doctor` prints a `fail` line.

Retirement's proofs run only on the parent's machine, where a child that moved away left its worktree. Every place the child left goes on its record, oldest first, under `departures` ([#241](https://github.com/elecnix/bellwether/issues/241)). So after a move to a second machine and on to a third, the worktree on the parent's machine is still on record. Once herdr on the other machine drops the child's pane, the parent's daemon retires each worktree the child left on its own machine, newest first, with the same checks as before the move. Each worktree has its own outcome: one that fails a check stays, and the others still go. On the record, `movedAway` in the intent gives the sending machine, and `left` lists the other worktrees with their outcomes.

A parent's `agent_stop` of a moved child retires the same worktrees, as the child's own request would ([#243](https://github.com/elecnix/bellwether/issues/243)).

### A worktree on another machine

A child's current worktree is on the machine it runs on, and a move can leave another on a third machine. Its record is in the parent's daemon, which can't take a proof on another machine. On that machine, the local daemon can take the proofs, but it doesn't keep the record. So the parent's daemon decides, and the daemon there acts ([#242](https://github.com/elecnix/bellwether/issues/242)):

1. A request or a stop puts each such worktree on the intent under `far`, with its machine and its directory from the record. A child that never ran on the parent's machine gets an intent with `far` alone.
2. Once herdr on the child's machine drops its pane, the parent's daemon sends `relay-retire` to each machine over the connection it keeps there, naming that directory.
3. The daemon there runs retirement's checks against its own git and process table. It refuses a main worktree, an uncommitted path, a stash on the branch, a branch with no commit of its own, and work that no merge, push or merged pull request covers. It also refuses while any process works inside the worktree, or a live child stands in it. Only when every check passes does that daemon remove the worktree and delete its branch.

Retirement asks only for a worktree that the record claims for the child, with the same `owns_worktree` claim a spawn on this machine writes. Before the spawn writes that claim, the parent's daemon runs `bellwether relay-worktree` on the child's machine, whose own git says whether the directory is a main worktree there. The spawn refuses the claim when it is. It also refuses when that machine or its git can't answer, and for a Bellwether from before 0.1.48 the refusal gives the release that can. For a move or a teleport of a claimed child, the parent's daemon runs the same command on the destination's machine, and it drops the claim where a spawn would refuse it ([moving.md](moving.md)). A spawn that omits `owns_worktree` asks nothing, and neither does a workflow step, whose worktree Bellwether built itself. A child on another machine that stood in a directory its spawn did not claim keeps it, and the reply says so rather than telling a person to remove it. That directory may be the shared main checkout, which no daemon ever removes (issues #341, #328). The request still crosses, and the parent's daemon writes it as a kept request on the record it stores, with the reason, so the parent reads that the child finished ([recovery.md](recovery.md#retiring-a-child)). A child with no claim that made a worktree of its own names it as `worktree` on `request_retirement`. Its request crosses with that path, and a parent's daemon that predates the field refuses it by name rather than retiring the directory its record names.
4. The answer comes back as the reply to the request. A copy waits in that machine's relay outbox until the parent's daemon writes the outcome on the record, so an answer that a dropped connection lost arrives once the connection is back.

With no connection from the parent's daemon, a machine keeps its worktree. So does a machine whose Bellwether predates `relay-retire`. Both the record and `retire.log` give the refusal with the machine and the directory, because Bellwether never removes a worktree on a guess. Such a refusal tells nobody to delete anything either: the directory on that machine may be its shared reference checkout, and this daemon never read it ([#328](https://github.com/elecnix/bellwether/issues/328)). Where the directory no longer exists, the outcome is `gone`. Each far worktree has its own outcome on the record, and `agent_list` and the stop's reply quote it.

Once retired, a worktree leaves `departures`, and so does a place the child comes back to. That way the list contains one entry for each place that still has something left. Older releases read only `movedFrom`, so it keeps the newest entry.

Older Bellwether on the parent's machine takes the request as a `needs-input` report whose text asks the parent to close the child with `agent_stop`.

## Teleporting itself from there

A child on another machine that calls `agent_teleport` with no `child` reaches the daemon on its own machine, which keeps only its relay record. As with a retirement, the request waits in that machine's relay outbox. The parent's daemon collects it over its open connection ([#226](https://github.com/elecnix/bellwether/issues/226)). That daemon writes the request on the child's record, and it starts the wait in the parent's service. Once herdr on the child's machine reports the turn over, the parent's daemon teleports the child.

Each answer starts with `Not this machine's child` and the parent's id, then gives one of three outcomes:

- Taken: the answer adds the reply from the parent's daemon, which gives the destination machine and directory and says the next input there is the notice. A refusal comes back the same way, and nothing moves.
- Waiting, when no connection from the parent's daemon is open: the child keeps running where it is. The request stays on disk under `teleportRequest` on the child's relay record, and `bellwether doctor` on that machine prints a `warn` line until the parent's daemon collects it.
- An older Bellwether on the parent's machine takes the request as a `needs-input` report, and nothing moves. The answer tells the child to ask its parent.

An adopted child asks for its own teleport like any child. The checks on its source pane run on that machine when the crossing fires ([teleporting.md](teleporting.md#an-adopted-child)).

## Connection state

Backoff runs from 1 second to 1 minute when the parent's daemon retries a connection that fails or drops. Each attempt opens an SSH connection of its own, with `ControlMaster=no` and `ControlPath=none`, so a retry never goes through a control socket that the operator's configuration names or an earlier attempt left behind. Such a socket can outlast its connection, and the retry would then fail while a new `ssh` to the same machine answers ([#528](https://github.com/elecnix/bellwether/issues/528)). So the relay ignores any `ControlMaster`, `ControlPath` or `ControlPersist` setting in your SSH configuration for its own connection, and your other `ssh` commands keep using them. The first reply on each connection gives the version and build of the child's machine, and `bellwether doctor` prints both on the `relay` line for that machine. Machines on one version number but different builds then show different lines.

The parent's daemon also sends a heartbeat line every 15 seconds, and `bellwether relay-bridge` exits after three intervals of silence, so a dead network link ends on the child's machine too.

Relay connections sit in one of three states: `connecting`, `connected` or `reconnecting`. Beside that state, the daemon keeps how its newest attempt ended, the time of its last connection and the last drain. The ending has two fields. `lastError` names a real failure: a non-zero exit, a refused connection or a failed handshake. `lastStoppedAt` records a deliberate close, with its reason. That happens when a far daemon drains for an upgrade: then it closes the connection, and the bridge there leaves with status 0. The last drain is the most recent time the parent had every report waiting on that machine.

A hello replaces that state rather than adding to it ([#445](https://github.com/elecnix/bellwether/issues/445)). The far end just answered, so an ending from before it leaves the record, and `connected` never sits beside a failure or a stop it replaced. The drain and the state of the agent socket are facts of the machine rather than of the connection, so they stay. An observer's snapshot reads these same records, so it never shows a relay state older than the newest hello.

- `bellwether doctor` prints that state for each machine. The line for a deliberate close is `info`, with the time it stopped, because the machine answers again on its own. Where an attempt failed, the line is a failure, with its error. When ssh cannot connect to the machine at all, the line is a warning instead, carrying when the relay last saw that machine, when it last tried, and the error of the attempt doctor judged. The last-seen time comes from `~/.bellwether/relay/hosts.json`, where only a connection that answered writes `lastConnectedAt`, so a run of failures never moves it ([#514](https://github.com/elecnix/bellwether/issues/514)). The time of the last attempt comes from the running daemon, through the same status request, and stays out of that file. After a restart, the line says `not tried since this daemon started` until the new daemon's first attempt ends. The error is the one in the daemon's answer at the moment doctor weighed it, never that record read again: the relay's next retry also writes the record, so reading it a second time can report a newer attempt's wording. The fleet cannot read a machine that is off, so doctor has no wrong answer to fail on, and the run exits 0. A machine that answers and is wrong keeps its failure. `bellwether doctor --unreachable fail` counts an absent machine as a failure too, for a caller that wants the stricter answer.
- When this machine's herdr has no saved machine by the name a record gives, doctor prints a warning for that relay. The relay keeps retrying it every minute, because herdr doesn't send an event when you save a machine, and the next retry is how the relay learns of it. The warning lists each child record that keeps the link open, with its registry file and, for a workflow's record, the workflow's directory. Save the machine with `herdr machine add` if it is real. Otherwise remove those files and run `bellwether drain` ([#850](https://github.com/elecnix/bellwether/issues/850)).
- Each connection, loss and drain gets a line in the daemon log.
- `agent_list` marks a child as not heard from while its machine is unreachable.
- For such a child, the inactivity notice adds that the parent isn't hearing from that machine, and that a report may wait there.

After a child there exits, the daemon keeps a connection open to that machine until it has drained the machine once. The daemon keeps the connection for live work. Live work is any of four things:

- a child of a parent here that runs there
- a report there that the parent hasn't drained since the last exit
- a freed or linked peer on that machine
- a read in progress

When the last of these ends, the daemon closes the connection in the same pass, and the ssh process and the bridge on that machine end. `bellwether doctor` then prints an `info` line that gives when the link closed and why, in the daemon's words, with the last connection and drain. A spawn there opens the link again. The daemon keeps that reason in memory only, so after a restart doctor prints the machine's last connection and nothing about the close ([#699](https://github.com/elecnix/bellwether/issues/699)). Across a daemon restart, the last drain of each machine, and the ending of its newest attempt, stay in `~/.bellwether/relay/hosts.json`. That file keeps one entry per machine, under the name a person reads. When a machine answers to a name this process has since learnt, the newer entry replaces the older one, so a reader that joins records on either spelling finds the same state ([#445](https://github.com/elecnix/bellwether/issues/445)).

A machine a build ahead still talks to the other one, because the relay speaks the lower of the two daemon protocols. Each subscribe states the protocol of the daemon that dials, and each reply states the serving daemon's own, so the pair keeps the lower. A serving daemon that hears a newer protocol serves it at its own and records the choice in its log. When this machine sends a request the daemon on the other one does not serve, that daemon replies `unknown_type` with the type it could not read and, from 0.1.16, the request's own id, so this daemon gives that one request its refusal. A parent whose list of what that machine serves lacks the request refuses it before it leaves this machine, and quotes the build on the other one. Either way the refusal gives the release that brings the request, and the connection stays up, so one missing feature leaves the rest of the relay working.

A message the lower protocol cannot carry, such as a retirement request that specifies the worktree it removes, stays in the outbox with the reason and the release that would read it. `bellwether doctor` prints the protocol each machine speaks and the one the pair agreed. Only a pair that does not share a daemon protocol loses the connection, as does a daemon from before the relay that refuses the subscription itself. Its error then quotes both ranges, and the fix is to update whichever machine runs the older release.

## Errors from the child's machine

The parent's daemon runs `bellwether relay-register`, `relay-cleanup`, `relay-bridge` and the `move-*` commands on the child's machine over SSH. When one fails, the error quotes the line that machine meant as its error, plus at most two lines of context after it. Node.js crashes place stack frames and a version banner around that line, so the daemon takes the first match in this order:

1. the line a `bellwether` command prints for its own failure, `bellwether <command>: …`;
2. the line Node prints for the thrown error, such as `Error: …` or `TypeError: …`;
3. the first line that is not a stack frame, a `Node.js v…` banner, a source excerpt or a Node warning.

It gives the invocation, as in `ssh child-box bellwether relay-register exited with 255: …`, so a reader knows which command on which machine answered ([#445](https://github.com/elecnix/bellwether/issues/445)).

A Node warning, such as `(node:3263) ExperimentalWarning: …`, comes from a program that went on to work, so the error never reports it as the cause. When nothing else remains in the output, the error quotes the last two lines the far process printed, after `it printed nothing but a Node warning, and its output ends:`. Those lines often carry the real cause, such as `command not found` from a shell that never got to the command, and dropping them left a reader with the warning alone. An ssh exit of 255 gets one more clause. ssh uses that code for its own failures too. The quoted lines are either the far process's own output after it exited with 255, or nothing the far process printed, because ssh failed first.

Each failure's full output goes to `~/.bellwether/logs/ssh/`, and the daemon keeps the newest 20 files. When the error left lines out, it gives that file's path.

Upgrade advice appears only when the far end shows a release difference:

- a daemon protocol mismatch;
- an argument or a command the far end refused, which a known release brought;
- no `bellwether` at all.

Where the far end lacks something, the message specifies the release that brought it. If this machine runs a build from before that release, the message tells the operator to install that same build on the far end, because npm doesn't have it yet.

If the far machine already has that release, SSH reached another copy, one earlier on the non-interactive `PATH`.

On either machine, a failing `bellwether` command prints `bellwether <command>: <message>` and exits non-zero. Add `--debug`, or set `BELLWETHER_DEBUG=1`, to see the stack trace.

## Reports that do not arrive

When registration fails for a child with no brief, an opencode child still starts, and herdr status still follows it. The spawn's reply says why the child can't report.

Without that machine's extension path, a pi child would have no tools, so its spawn fails instead.

Claude Code spawns fail too.

Only the server that registration writes holds the child's id, so a Bellwether plugin or server the machine loads by itself would send the child's `parent_report` to no parent.

Outages leave each new report in the relay outbox on the child's machine. A new connection starts by sending the reports that wait for its parents, so a report from an outage arrives once the parent's daemon reconnects. Under `~/.bellwether/relay/children/`, the relay record counts waiting reports as `unforwarded`, and `bellwether doctor` on the child's machine counts them too.

Refusals from the parent's daemon are final. A refused report stays on disk, marked `refused`, and the child's machine doesn't send it again.

Each report crosses to the parent's machine as one line of the daemon protocol, and that line can't exceed 4 MiB. On the child's machine, the daemon refuses a longer report before it saves it. Its error message tells the child to report a shorter summary and leave the rest in a file.

An older Bellwether may have saved a longer report already. When a parent's daemon connects, the child's daemon marks that report `refused` and leaves it on disk, and the reports after it still arrive.

## A record whose parent dropped its child

A relay record remains on the child's machine after the parent's connection closes, because that machine never dials the parent's. A machine a parent abandoned keeps one record per child. Hawthorne had 13, and five of them named parent sessions that exist nowhere.

The relay subscribe a parent's daemon sends names the live children its registry holds on that machine. A child that has exited leaves that list, so its record goes one subscribe later. When every child of a parent has exited, the list is empty, and the far machine reads an empty list as "none of my children run there". That word counts only for a machine the parent knows, which is a machine where its registry holds a child record. A daemon that never saw the machine stays out of the conversation, and so does an older daemon whose subscribe omits the list, because a missing field is no proof.

Each subscribe replaces the list a machine keeps for that parent, and when a subscribe only updates the list, the far daemon reads it without sending the waiting reports again, so a freeing arrives once. A subscribe that gives a parent's id and no list for it also replaces the list saved for that parent, because the parent's children are no longer on that machine. A subscribe with no list field at all is from an older daemon, and that missing field doesn't prove anything ([#445](https://github.com/elecnix/bellwether/issues/445)). The daemon there keeps the newest list per parent, and the pass that records the exit of an unconnected session's children prunes these records. It runs at the daemon's start, and again when a session's last connection closes or a relay link changes.

A list that changes while a link is still connecting goes out as soon as that link reads the answer to its subscribe. Until then the link has sent a subscribe and not had it answered, so it waits rather than send a second one, and the child it leaves out keeps its record for one round trip at most.

A record goes when the parent's newest list leaves its child out, whatever a herdr agent there looks like, because the parent has spoken about its own registry. The parent's list proves nothing about a record this machine made by adoption, which has a child id of its own that the registry may never have listed. Its pane decides instead, and it goes only once that agent left.

A child that moved away leaves the list of the machine it left, with no children on it when it was the only one there, so the record a move left behind goes on that word rather than on the age. A child caught mid-crossing still runs where its record says until the crossing ends, so it stays on that machine's list.

Without any list, it goes once 30 days pass from `lastForwardedAt` or `registeredAt` and no herdr agent runs in the record's pane, or in its directory on its kind. A freed record goes the same way once its pair no longer has the link.

A record stays while anything here still needs it.

That covers an `unforwarded` count above zero, a report waiting in the outbox, a retirement request, a teleport request, a message from the parent and a connected adapter for the child. Each removal writes one line to the daemon log with the child id, the parent id and the proof that allowed it. `bellwether doctor` names each record with a report this machine never handed over, with its age, so a person sees a parent that owes this machine a read.
