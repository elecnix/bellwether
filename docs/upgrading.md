# Upgrading

Bellwether reaches a machine through three installs: the `bellwether` command, the Pi extension and the Claude Code plugin. Each one updates on its own. None needs a restart.

A session you start by hand after the upgrade runs the new code and hands the daemon over to it. A session that started earlier keeps working until it ends, so nobody has to coordinate the switch across a busy machine. On a machine where a daemon starts every session, nothing moves the daemon until you run one command, given in step 4.

## What you run on each machine

1. Upgrade every install of the `bellwether` command on the machine. A machine can have more than one install, such as an npm install and a Homebrew one. `relay-bridge` runs the first one it finds, and a Claude Code child runs its server from the install that wrote its MCP configuration, so an install left behind keeps serving the old code. On an SSH machine, list them with the same search `relay-bridge` makes:

   ```sh
   ssh host 'for c in "$(command -v bellwether)" ~/.local/bin/bellwether ~/.npm-global/bin/bellwether /home/linuxbrew/.linuxbrew/bin/bellwether /opt/homebrew/bin/bellwether /usr/local/bin/bellwether ~/.nvm/versions/node/*/bin/bellwether; do [ -x "$c" ] && echo "$c: $("$c" --version)"; done'
   ```

   Upgrade each one in place:

   - For an install under a Homebrew prefix, `/home/linuxbrew/.linuxbrew` or `/opt/homebrew`, run that prefix's `bin/brew upgrade bellwether`.
   - For an npm install, run `npm install -g --prefix <prefix> @elecnix/bellwether`, where `<prefix>` is the path before `/bin/bellwether`, such as `~/.local`. A bare `npm install -g` writes to npm's own prefix. When that is another directory, it adds a second install and leaves the old one first on the path.

   Probe with the absolute path, which is the only search that works on both systems: `ssh host /opt/homebrew/bin/bellwether --version`. Don't probe with a login shell. On Linux, `~/.local/bin` and Linuxbrew often sit only on an interactive shell's `PATH`, so `ssh host 'bash -lc "command -v brew bellwether"'` finds neither command on a machine that has both. On macOS the login shell is the other way round: `~/.zprofile` runs `brew shellenv`, so `ssh mac 'command -v bellwether'` finds nothing while `ssh mac 'zsh -lc "command -v bellwether"'` finds `/opt/homebrew/bin/bellwether`. A plain `ssh host command -v brew` misses the Linux installs too.

   Homebrew deletes the old version's directory when it upgrades, for Bellwether and for Node alike. A child's MCP configuration and its settings file name Node and the Bellwether entry points by their `opt/` links under the Homebrew prefix, such as `opt/node/bin/node`, which keep their path across an upgrade ([#266](https://github.com/elecnix/bellwether/issues/266)). A file that an older release wrote names the versioned `Cellar/` directory. When that directory no longer exists, the daemon writes its own install's path in place of the missing one. It checks every child's files when it starts, which every Bellwether upgrade causes through the hand-over. It also checks a child's files when that child's server connects, which covers an upgrade of Node with the daemon still running. Paths that still exist stay as they are. `bellwether doctor` prints a `warn` line for each path the daemon wrote, with the child, the file and the missing path.

   The same removal takes the entry point of a daemon that still runs. Such a daemon serves from memory, so it keeps working and its children keep running. `bellwether doctor` then fails its `versions:` line, because the entry point has gone. A daemon started from 0.1.17 on records the `opt/` path instead, which an upgrade keeps, so its line gives the older build ([#427](https://github.com/elecnix/bellwether/issues/427)).

   Leave a machine with live children alone: its next session from the new install hands the daemon over and starts the new build. Read that fail as what the documented upgrade leaves behind, rather than as a failed upgrade.
2. `pi install npm:@elecnix/bellwether` for the Pi extension, which Homebrew doesn't touch. When `pi list` also shows Bellwether at a checkout or another directory, the install adds the npm package beside that entry and leaves it there. Remove the old entry first, then install:

   ```sh
   cd ~/.pi/agent
   pi remove ../../path/to/bellwether
   pi install npm:@elecnix/bellwether
   ```

   Give `pi remove` the source exactly as `pi list` prints it, and run it from `~/.pi/agent`. pi's settings hold a relative source relative to that directory, but `pi remove` resolves it against the working directory, so from anywhere else it answers `No matching package found`. Order matters because a session started by hand loads every copy its settings list, and pi exits at startup when two extensions register the same tool. With the old entry removed first, a session that starts before the install ends runs without Bellwether tools, where the other order leaves a moment in which a new session doesn't start at all.
3. `claude plugin marketplace update elecnix-plugins`, then `claude plugin update bellwether@elecnix-plugins`. The marketplace installs the plugin from the release's `plugin-v<version>` tag on this repository's `plugin` branch, which the release builds, not from npm. The plugin channel needs a Claude Code that takes `--dangerously-load-development-channels` with a plugin entry, which Bellwether has run on 2.1.177 and later. `claude --version` names what a session on that machine loads, and a machine below 2.1.177 needs an update before its session can take a parent's message.
4. Start your next session by hand, as you would any other, and it hands the daemon over. On a machine where nobody starts a session by hand, because a parent's daemon starts every one, run the new install's `bellwether relay-bridge < /dev/null` instead. It hands the daemon over, then connects briefly. It exits when its input closes. Over SSH, give the absolute path that step 1 found.

Leave the sessions that are already open alone. Then run `bellwether doctor` from the new install, and check that its `versions:` line shows the daemon on the new release. A machine whose agents run in a named herdr session takes the hand-over in the shell that names that session: see [A machine whose agents run in a named herdr session](#a-machine-whose-agents-run-in-a-named-herdr-session).

### A machine whose agents run in a named herdr session

A daemon takes `HERDR_SOCKET_PATH` and `HERDR_SESSION` from the shell that started it (`src/daemon/client.ts:81-86`). Its own quiet pass, its relay prune, a `relay-restart` without a session and `crossing-take` read the herdr server those variables name. A daemon that a relay bridge started resolves the default session, so on a machine whose agents run in a named session it reads the wrong panes and records exits that never happened. [docs/daemon-swap.md](daemon-swap.md) gives the code path and the measurements behind each step.

A swap doesn't need a moment when the machine is idle. A child in a turn keeps running, and the new daemon reads its record back.

1. **Read the state.** Run `bellwether doctor` from the install you are swapping to. Note its `versions:`, `starter:` and `relay` lines, and the number of sessions it lists. Stop if a relay line shows an error you can't explain.
2. **Install a build with a higher version,** such as the next prerelease. A hand-over then holds `daemon.starting`, so the new daemon takes its environment from your shell alone. `bellwether drain` does the same whatever the version: it starts the daemon of the install that runs it, from that shell.
3. **Time the swap by calls, not turns.** A spawn, a move or a teleport in its first seconds needs waiting, because a drain cuts a call after 60 s. A child in a turn takes nothing from the swap.
4. **Name the herdr server in the shell that hands over,** from any shell on the machine:

   ```sh
   HERDR_SOCKET_PATH=~/.config/herdr/sessions/<session>/herdr.sock HERDR_SESSION=<session> \
     <new install>/bin/bellwether relay-bridge < /dev/null
   ```

   The bridge runs the hand-over and connects once. It exits when its input closes.
5. **Read the new daemon's start.** `~/.bellwether/daemon.log` ends with `handing over:`, then `drain: N call(s) in flight`, then `listening on … with pid P`. On Linux, read P's herdr variables with `tr '\0' '\n' < /proc/P/environ | rg '^HERDR_'`. Each one must match step 4, and a mismatch means you roll back.
6. **Read the fleet back.** `bellwether doctor` shows the new build on its `versions:` line, the session count from step 1, and every relay connected. On a machine that runs one of this machine's children, its doctor shows the relay connected again, and nothing waits to go out. A child that was in a turn reports `idle` to its parent when the turn ends.
7. **Read the quiet pass.** The new daemon's log names any `exited: this machine's herdr no longer lists pane` line. Run `herdr --session <session> agent list` to confirm that herdr no longer lists each pane.
8. **Look for a cut call.** When step 5 reported calls in flight and the drain ran its 60 s, look in the parent records for a child with `startingUntil` set and no `harnessSeenAt`. Tell its parent before that parent spawns the child again.

To roll back, install a build whose version is above the new one and repeat steps 4 to 7. A rollback through `bellwether drain` works too, since that drain starts a daemon from its own install. Run it in a shell where `HERDR_SESSION` names the session to read.

### A hand-over over SSH and the SSH agent

The daemon that `relay-bridge` starts inherits the environment of the shell that ran it. A non-interactive SSH session and a service manager both start it without `SSH_AUTH_SOCK`, so the daemon has no SSH agent. Its ssh then finds only the keys that `~/.ssh/config` names. When a host's key lives only in an agent, its relay fails with `Permission denied (publickey)` at the next reconnect.

For each host that the daemon dials, add one of these lines to that host's entry in `~/.ssh/config`. The next retry then connects, with no restart:

```text
Host mac
  IdentityAgent ~/.ssh/agent.sock
  # or a key file of its own:
  IdentityFile ~/.ssh/id_ed25519
```

Give `IdentityAgent` an agent socket path that stays the same across logins, such as the one a password manager's agent or a `launchd` agent sets up. ssh then finds the agent even when `SSH_AUTH_SOCK` is unset. The path that an SSH session forwards changes with each login, so it doesn't work there.

`relay-bridge` warns when it starts a daemon without an agent and a relay needs one, and names each such host. `bellwether doctor` adds an `info` line under each failing relay whose ssh ran without an agent. Until `~/.ssh/config` names a key, `bellwether drain` and then `bellwether relay-bridge < /dev/null`, run from a shell that has the agent, start the daemon with it.

## What happens next

One daemon runs per machine. Any client from a newer install hands it over on connecting, so the install that connects newest sets the daemon's code. Each of these is such a client:

- a Pi or Claude Code session you start by hand, which loads the extension or the plugin from its install
- `bellwether relay-bridge`, which a parent's daemon on another machine runs over SSH, and which you can run yourself
- `bellwether report`, which a child without an adapter runs to report
- a client that doesn't find a daemon at all, which starts one from its own install

Children that a daemon starts never hand that daemon over. The daemon gives each child the adapter from its own install: a pi child gets `-e` naming that install's extension, and a newer copy in pi's settings registers nothing. A Claude Code child's MCP config runs that install's channel server. So the child's adapter is never newer than the daemon's install. It loads whatever files sit at that install's path when the child starts. A daemon running from a directory with a version in its name, such as a Claude Code plugin cache, keeps giving its children that version after every install on the machine has moved on.

The first client from the new install finds the old daemon and hands it over in three steps:

- It asks the old daemon to drain. The old daemon stops taking connections, answers the calls it is running, a spawn halfway through included, and exits.
- Then a daemon starts from the new install. The registry, the outboxes and the relay outbox live on disk, so the new daemon picks up every child, every unread event and every report that waits for a parent on another machine.
- Each open session reconnects to the new daemon within a second. The new daemon serves every protocol back to the last change that broke an older session, so an older session's tools keep working. Those tools run in the new daemon, so even an older session gets the fixes that live there.

An older session keeps the adapter it loaded when it started: the Pi extension or the Claude Code channel server. A live session can't swap its adapter. When the session ends, its next start loads the new one. A session that a daemon started ends only when its parent stops or restarts it.

A session that runs an older install than the daemon never hands the daemon over on its own, so `bellwether drain` replaces the daemon for it. The drain holds `daemon.starting`, which a client of 0.1.4 or later waits on, and starts the install it records, so the session that reconnects first finds that daemon rather than starting its own. It starts it rather than leaving the start to the next client because a release before 0.1.21 doesn't read a drain record and would bring its own build back. `bellwether doctor` names that session on its `starter:` line when an older install did start a daemon, and gives the process behind the running one: end or restart it.

A daemon can run from none of the three installs. A Claude Code session that started from an older plugin cache can have started the daemon from that cache, and the daemon keeps running from there after the plugin updates. The `versions:` line in `bellwether doctor` gives the running daemon's version and its entry point. An entry point under `~/.claude/plugins/cache/` with an older version in its path is such a daemon. `bellwether relay-bridge < /dev/null` from the new install replaces it.

Sessions from two installs can run at once on one machine, such as a checkout and a package. The newer release always keeps the daemon, so the two never take turns replacing it.

On a machine you reach by SSH, the upgrade works the same way. When a parent's daemon connects, `bellwether relay-bridge` runs from that machine's install and hands over that machine's daemon if it is older.

## Tool lists across versions

A session's tool list comes from the daemon. The hello lists the tools, built from its feature table, and the session's adapter offers that list to the model. A session connected to an older adapter still gets each tool a newer daemon serves, such as `agent_move` and `agent_restart`, once that daemon answers.

Claude Code asks for the list again when the server says it changed. The pi extension takes each new tool into the running session. Neither needs a restart. A daemon from before the list leaves the choice to the adapter, which offers its own tools less each one that daemon does not serve.

## How to read doctor's upgrade status

`bellwether doctor` reports, for the machine it runs on:

- one `starter:` line. It gives the pid of the process that started the running daemon, with that process's working directory and, when a session started it, its harness session. The line says whether that process still runs, because a session that still runs starts its own install's daemon again after a drain. The lock keeps this description, and a client from 0.1.15 on writes it as it starts a daemon, whether it starts one or hands one over. A lock an earlier release wrote has none, so doctor reads the daemon's parent from the process table, or says that process has ended. A lock from 0.1.15 or later that names none says so, because the command that started it left the field out. A daemon that a person started in the foreground has none, because no session would start it again. A daemon that a systemd user unit or a launchd job starts runs the daemon entry directly, so its lock doesn't record a client, and doctor names that unit or job. On Linux it matches the lock's pid against the main process that `systemctl --user show` reports for the machine's user services, and on macOS it finds the pid in `launchctl list`, then reads `launchctl print` to confirm that the job's program is the Bellwether daemon. When neither manager's answer names the pid, doctor keeps the line above. The check reads only. Doctor runs it for the starter line, and a daemon that finds its home already served runs it to give the unit in the one line it writes ([#556](https://github.com/elecnix/bellwether/issues/556)).
- one `versions:` line. It gives this install's version, build and protocol, and the client protocols a daemon from it serves. It gives the running daemon's pid, version, protocol, build and entry point. Doctor reads the build and the entry point from the lock too, so it can report them even when the daemon doesn't answer. A daemon that `bellwether daemon` started records the daemon entry point of its own install, and doctor says a person started it by hand on its socket. A lock that a build before 0.1.5 wrote for such a daemon has no entry point, and doctor says so. It says whether the two are the same build, and what a session started from this install would do: keep the daemon, or hand it over. Doctor takes that clause from `decideHandOver`, which every client follows, so it never promises a hand-over that won't happen. A daemon with the same version as the install but another build keeps running until `bellwether drain` replaces it. `npm run build` records its commit and its time in `dist/build.json`, and the sources of a git checkout show their commit with `run from a checkout`. Claude Code copies a plugin into its cache with neither, so a plugin install takes its commit from the plugin record Claude Code keeps, and doctor can tell a Claude session's build as it tells a Pi one's.
- each socket under the Bellwether home, and whether something answers on it
- anything a crashed process left behind:
  - a lock whose pid no longer runs
  - a stale `daemon.starting` marker
  - a socket file that nothing answers on
- each connected session once, with the version, build and protocol of its adapter. Doctor tells sessions apart by their harness session id. A connection without one counts by its parent id. A Claude Code session whose plugin and per-child server both connect shows once, with the number of connections. For a session on code other than the daemon's, doctor lists the live children that would lose their parent if the session ended, and the unread events that wait for it. Doctor gives the sessions on an older adapter that the daemon still serves one `sessions:` line, with the adapter versions, how many sessions run each, and what ending them would leave behind. `bellwether doctor --debug` lists each of those sessions instead. To confirm a restart from outside, read the session line for one look, or run `bellwether observe` and watch the `session-left` and `session-connected` events as they happen ([Watching the fleet](observing.md)). Each session line ends with `Connected since <time>`, which is when the daemon saw the session connect. When a record on that machine has a `restartedAt` for the session, the line names that time too, as `restarted at <time>`, so a reader can tell whether the hello came after the restart. A child whose parent runs on another machine keeps its child record on the parent's machine, so doctor there says only when the session connected.
- one `claude plugin:` line for each Bellwether plugin Claude Code has installed. Doctor compares the version in Claude Code's plugin record with the running daemon's version. When the plugin is older than the daemon, doctor warns once with both versions and the command that updates the plugin. Claude Code starts every session of a plugin from the copy it installed, so that warning stays until someone updates the plugin and its sessions have ended.
- one `mute:` line for each live child on this machine that doesn't have a connection offering `parent_report`, such as a child whose adapter predates the daemon. The line gives the child and its parent session, and says what the daemon saw. Its parent got one `mute` event about it ([A child that cannot report](events.md#a-child-that-cannot-report)).
- how this install and the running daemon pair up. Doctor gives the protocol each one speaks and the protocol they share. It lists each tool and request the daemon lacks, with the protocol and release that brought it. It also lists each tool the daemon serves that this install doesn't offer. Each list says which side gains by updating. Doctor fails the line, and the command, when the daemon cannot speak this install's protocol, because no call this install makes gets through. For a daemon older than 0.1.5 the line says to end or restart the session on the `starter:` line, because such a daemon does not read the drain request a hand-over sends.
- for each remote machine the relay connects to: its daemon's release, and the tools that machine gains by updating
- one `tools` line for each harness. The line shows the server or extension that gives a session started by hand its Bellwether tools, and what a spawned child gets instead. For Claude Code, it lists each plugin or server the spawn keeps out of a child, and how. A session started by hand with two Bellwether servers gets a warning, because Bellwether can't remove one for you. For pi, a copy in pi's settings without the stand-down guard fails the line.
- what `agent_move` would find on each machine. Doctor gives each SSH call of this check 6 seconds, and a probe of another machine takes two calls, so a machine whose SSH doesn't connect shows as unknown instead of holding doctor for SSH's own timeout. Unknown means only that it did not answer in time: `agent_move` waits 120 seconds for each call, and a slow machine can still take a child.

Its last daemon line says one of five things:

- `upgrade: finished` when every session's adapter runs the daemon's build, or an older release that the daemon still serves. The daemon must also be running and accepting calls, with its hand-over done and every crash leftover gone. The line gives the daemon's build. `describeUpgrade` in `src/daemon/upgrade-status.ts` holds this definition.
- `upgrade: in progress` with the reason, such as an older daemon or a session on the daemon's version but another commit, and what the upgrade waits for. You don't need to restart anything. For an older daemon, the line says that the daemon's own children never hand it over, and gives `bellwether relay-bridge < /dev/null` to run from this install. For a session on another build, it waits for that session to end, which for a session a daemon started means its parent stops or restarts it. For a hand-over under way, it waits up to 90 s.
- `upgrade: not known to be finished` when doctor can't compare builds: the daemon didn't list its sessions, or the daemon or a session doesn't report its commit.
- `upgrade: this install ... is older than the daemon` when another install on the machine started a newer daemon. This install's sessions keep working on the daemon's code, without the tools named on the pairing line. Update this install when convenient.
- `upgrade: nothing to finish` when no daemon runs

A daemon from before 0.1.5 can't list its sessions. Until the first hand-over, doctor shows only its version and protocol, read from the lock.

`bellwether --version` prints the version and the commit of the install it runs from. It answers from the install alone, so a daemon of any protocol can't make it fail.

## Daemon protocol changes

A change to the wire between sessions and the daemon is additive whenever it can be. A new request or a new optional field doesn't need a new protocol number, because each side ignores what it doesn't know. Only a change an older peer would misread raises the protocol number.

A session and a daemon of different releases work out what they share, so neither side has to restart for the other:

- The session always sends hello first, and the daemon's reply tells it whether the two can talk.
- When the session can't start daemons or can't order the two releases, an older daemon stays and the session speaks its protocol. A tool the daemon lacks fails with its name, such as `` "`agent_move` needs protocol 4 (Bellwether 0.1.5); this daemon serves protocol 3 (Bellwether 0.1.4). Upgrade the machine holding the daemon when convenient." `` Everything else works as before.
- The session logs a reply it doesn't know, such as a new push or a new field, once and ignores it.
- Two daemons, and the relay between them, speak the lower of their two protocols. An upgraded machine keeps collecting the reports of children on machines that run a release behind, and the serving daemon records the choice in its log. `bellwether doctor` prints the protocol each machine speaks and the one the pair agreed. Bellwether refuses by name a message only the newer protocol can carry, and the connection stays up.

The daemon serves every protocol back to the last change that removed a request or changed its meaning. A change that only adds leaves that floor in place.

Today the floor is protocol 2, so a 0.1.3 or 0.1.4 session works with the current daemon.

A session below the floor gets an error. The error quotes the daemon's protocols and names the install to update. End that session and start it again from the new install. To recover a child that still has to report, stop it and resume it with `agent_spawn` and `resume`, which starts it on the new install.

A parent's machine and a child's machine each run their own install. Protocol 4 changed the relay between them. A machine still on a 0.1.x release from before protocol 4 can't take part until it updates. Until then, `bellwether doctor` on the parent's machine shows that machine as `reconnecting`, with the error from the far end. Protocol 5 lets a child ask the machine whose registry records it to free it. The request rides in a relay entry, and a protocol 4 daemon reads such an entry as a report. So the child's machine sends it only to a daemon that states protocol 5 when it subscribes. For any other daemon it marks the request refused and names the release to install there, and both sides keep the link open even then. Protocol 6 extends the same rule to a retirement request that specifies the worktree a child made: that request goes only to a subscriber that states protocol 6, because a protocol 5 daemon would retire the directory its record names instead.

## A build npm hasn't published

To run a commit ahead of the next release, build it in a checkout. npm takes a tarball packed from that checkout, and pi takes the checkout directory itself. Never install from a git URL such as `npm install -g github:elecnix/bellwether#main`.

Every npm tested in [#57](https://github.com/elecnix/bellwether/issues/57) fails that command, and uninstalling first doesn't help. npm leaves the installed package as it was.

```sh
git clone --depth 1 https://github.com/elecnix/bellwether.git && cd bellwether
npm ci && npm run build && npm install -g "$(npm pack --silent)"
```

For the Pi extension, run `pi install /path/to/bellwether`, naming the built checkout. pi loads a local package only from a directory.

Never give pi the tarball. `pi install ./elecnix-bellwether-0.1.4.tgz` accepts the path and writes it into `~/.pi/agent/settings.json`, and the next session start then fails with `Failed to load extension ".../elecnix-bellwether-0.1.4.tgz": Unknown file extension ".tgz"`. That session doesn't load any Bellwether extension at all, so it has no Bellwether tools and hears no events from its children.

To repair a settings entry that points at a tarball, remove it with `pi remove`. Pass the source exactly as `pi list` prints it. Then install the checkout you packed the tarball from, and restart the session:

```sh
pi remove /path/to/elecnix-bellwether-0.1.4.tgz
pi install /path/to/bellwether
```

To confirm that the checkout and the tarball contain the same build, unpack the tarball and compare the two `dist/` directories. The `diff` prints nothing when they match:

```sh
mkdir /tmp/bw-dist && tar -xzf elecnix-bellwether-0.1.4.tgz -C /tmp/bw-dist
diff -rq /tmp/bw-dist/package/dist /path/to/bellwether/dist
```

A build like this has the version number of the release it follows. A daemon with that same number doesn't hand over to it, so run `bellwether drain` after the install to start the build's daemon.

A release installs from the npm registry and doesn't need this. It installs over the version already there, with no uninstall first, and `npm run release` proves that before it pushes the tag that stages it on npm: it installs the release tarball into an empty global prefix and over the previous release, then checks `bellwether --version` and `bellwether help` in each. When either install fails, the release stops before npm sees it, with the case, npm's exit code and npm's own error line.

Check a doubtful install with `npm ls -g @elecnix/bellwether` and `bellwether help | grep relay-bridge`. Repair a missing or partial package directory in three steps:

1. Run `npm uninstall -g @elecnix/bellwether`.
2. Delete any `<prefix>/lib/node_modules/@elecnix/.bellwether-*` directory npm left behind. `npm prefix -g` prints `<prefix>`.
3. Install from the registry, or from a packed tarball for a build npm hasn't published.

Every git-URL install in [#57](https://github.com/elecnix/bellwether/issues/57) left an existing package whole. These steps are for one that doesn't.

## If it goes wrong

`bellwether drain` replaces the running daemon once its calls finish, whatever its version, with the daemon of the install that runs the command. It holds `daemon.starting` from the drain to the new socket. So each open session reconnects to the daemon it started rather than starting one from its own install. A session on an older install cannot bring the old daemon back. The drain writes `~/.bellwether/drained.json` with the entry point, version and build it starts, so a start that runs after this process ends uses the same entry. A client from a newer install rewrites the record and starts its own. A daemon removes the record for its own socket when it starts, and `bellwether doctor` names a record whose entry is not the one the running daemon started from. A record whose entry no longer exists starts nothing and names the path, so run `bellwether drain` from the install that should run, then `bellwether relay-bridge < /dev/null` from it.

`bellwether drain --stop` stops the daemon and leaves the start to the next client, which is the way to keep it stopped while a person copies the home or switches its backend. The next client starts whatever entry the record names unless it runs a newer install.

Use drain when doctor shows a daemon that won't hand over, or to choose between two copies of the same release, such as a checkout and a package.

To go back to the old procedure in full, run `bellwether drain --stop`, then end and restart every Pi and Claude Code session on the machine. You shouldn't need it. It is still the answer when a session runs a release older than the daemon serves.

### Roll back a release

Install the previous release into the same prefix as the current install, then drain the daemon. For an install under `~/.local`:

```sh
npm install -g --prefix ~/.local @elecnix/bellwether@0.1.9
bellwether drain
```

The `versions:` line in `bellwether doctor` gives the daemon's entry point, and the prefix is the part before `/lib/node_modules`. Without `--prefix`, npm writes to its own prefix, and the command can succeed while the install that runs stays on the new release. Check with `bellwether --version` from the same path.

For a Homebrew install, `brew` keeps only the version it upgraded to. Roll back with npm into a prefix of its own that comes first on the path, or wait for a fixed release.
