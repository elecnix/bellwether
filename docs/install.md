# Installation

The [README](../README.md#install) has the commands. This page covers what each harness needs and how to read `bellwether doctor`.

## The command

Homebrew installs `bellwether` and `bellwether-mcp` from the `elecnix/tap` formula, along with its own Node. The npm route installs the same two commands and needs Node 22.18 or newer. To try the command without installing it:

```sh
npx -y @elecnix/bellwether doctor
```

## Pi

`pi install npm:@elecnix/bellwether` adds the extension, and Pi loads it at the next session start. The command adds an entry to pi's settings and never replaces one. When `pi list` also shows Bellwether at a local checkout, remove that entry as [step 2 of the upgrade](upgrading.md#what-you-run-on-each-machine) shows, or pi loads both copies and exits.

This install is for a parent session. A pi child needs nothing in the host's pi settings. `agent_spawn` starts the child with `-e` pointing at the extension inside the installed package, so the child gets its tools on any machine with Bellwether installed. If the host's pi settings also list Bellwether, that copy registers nothing in the child, so each tool appears once.

An older copy in pi's settings has no such guard, and pi exits at startup when two extensions register the same tool. While pi's settings list one, a pi spawn refuses to start, and its error says to run `pi install npm:@elecnix/bellwether`.

## herdr's integrations

herdr reports a pi or Claude Code session only through its own integration for that harness. Run these once on every machine that runs a child, and `herdr integration status` shows the result:

```sh
herdr integration install pi
herdr integration install claude
```

Without the integration a child still starts and reports, but Bellwether never records its session, so `agent_move`, `agent_restart` and a resume by session refuse it. The spawn reply warns when herdr on the child's machine lacks the integration, and `bellwether doctor` lists the state of both integrations for each known machine.

## Plugin and channel

The plugin runs Bellwether's MCP server and declares it a channel, which carries child events.

It installs from the elecnix plugin marketplace, `elecnix/claude-plugins`, as `bellwether@elecnix-plugins`.

The marketplace entry pins the tag `plugin-v<version>` of the latest release, on this repository's `plugin` branch. Each release builds that branch from its sources and adds the compiled JavaScript that the plugin runs. Claude Code's plugin cache never gets a `node_modules`, and the plugin starts there all the same. Claude Code may also install the package's Node dependencies from its lockfile, and the plugin starts whether that step runs or not.

`main` holds the sources and no compiled tree. To run main's plugin between releases, run `npm run plugin:build` in a checkout, which writes the same tree under `plugin/dist`, and start Claude Code with `--plugin-dir` set to that checkout.

Claude Code channels are a research preview, and Claude Code loads a plugin's channel only when you start the session with this flag:

```sh
claude --dangerously-load-development-channels plugin:bellwether@elecnix-plugins
```

The flag takes one value, which can name several channels, joined with commas: `--dangerously-load-development-channels server:your-attention,plugin:bellwether@elecnix-plugins`. Repeating the flag once per channel also works, and Claude Code shows the names either way. [Probe 2](probes.md#2-both-development-channels-in-one-claude-command) shows both spellings.

A marketplace install still needs the flag. An organization can put the plugin on its approved channel list in managed settings, and then `--channels plugin:bellwether@elecnix-plugins` loads it without the flag. [Probe 7](probes.md#7-starting-the-channel-with---channels-instead-of-the-development-flag) gives the details.

Without the flag, tools still work, but child events wait in the outbox and no turn starts.

Install the plugin for the sessions you start yourself. A Claude Code child that Bellwether starts gets its own MCP server from the spawn, so it works without a plugin or an `mcpServers` entry in your settings.

Another channel, such as an inbox plugin, reaches the sessions Bellwether starts through the machine's channel config: `bellwether channels add claude server:example-inbox` writes `~/.config/bellwether/config.json`, and every Claude Code session Bellwether starts or restarts loads it. [channels.md](channels.md) gives the forms and the commands.

Bellwether gives each Claude Code child one set of tools, from its own server, which is the only server that holds its child id. The spawn turns the Bellwether plugin off for that child alone, in the settings file it passes with `--settings`.

In your user, local or project scope, a Bellwether server loses its name to the child's own config. A server under another name gets a stand-in that doesn't offer any tools. Your settings files stay as they are. The child's record says which servers the spawn kept out, and `bellwether doctor` prints a `tools claude-code` line that says the same for this machine.

A Claude Code child prints `server:bellwether · no MCP server configured with that name` under its channel banner. The line is wrong, because Claude Code has loaded the server. Claude Code checks a `server:` channel against the servers in its settings files only, and a child's server comes from `--mcp-config`, which that check doesn't read. `parent_report` and the other tools work in that child, and the parent gets its events. Bellwether can't remove the line without writing the child's server into your Claude Code settings, which it never does. The defect is Claude Code's, reported as [anthropics/claude-code#100865](https://github.com/anthropics/claude-code/issues/100865). To see it outside Bellwether, run `claude --mcp-config=cfg.json --dangerously-load-development-channels=server:probe` with a stdio server named `probe` in `cfg.json`: the line appears. Declare the same server in the folder's `.mcp.json` instead, and it doesn't.

A Claude Code child opens on the folder-trust question and the development-channel question. The caller's flags can add the added-directory question for `--add-dir` and the Bypass Permissions warning for `--dangerously-skip-permissions`. The spawn answers yes to each before it returns, for any folder the parent names. If a question is still on screen after 30 seconds, the spawn fails with an error that quotes it.

### Moving from the bellwether marketplace

Earlier, this repository was also a marketplace, and the plugin installed as `bellwether@bellwether`. Claude Code can no longer install from that marketplace, because this repository stopped declaring one. Remove it, which also uninstalls its plugin, and install from the elecnix marketplace:

```sh
claude plugin marketplace remove bellwether
claude plugin marketplace add elecnix/claude-plugins
claude plugin install bellwether@elecnix-plugins
```

Then start Claude Code with `plugin:bellwether@elecnix-plugins` after the flag, where you had `plugin:bellwether@bellwether`.

## Checking the install

```sh
bellwether doctor
```

Doctor lists the herdr socket, whether the herdr API answers, the Pi extension, the MCP entry point, the daemon, and every registered parent with its children. It fails when the Pi extension path doesn't resolve or the MCP entry lacks its executable bit. It also fails on a Bellwether copy in pi's settings that predates the guard against a second copy. A pi child would exit at startup there.

From version 0.1.5, doctor also prints the installed version and protocol and compares them with the running daemon's. From that version, `bellwether --version` prints the installed version alone.

### The herdr binary the daemon runs

Each daemon inherits the environment of the process that started it. When a parent on another machine starts it over SSH, the non-interactive shell often has a PATH that leaves out the herdr directory. So from version 0.1.9 the daemon looks for herdr in this order, and runs the first it finds:

1. `HERDR_BIN_PATH`, when set. If its value is not an executable file, the search stops with an error.
2. The inherited PATH.
3. The PATH of your login shell, which reads the profile files an SSH command skips.
4. The install directories where a move looks for a harness, such as `~/.local/bin`, `/opt/homebrew/bin` and `/usr/local/bin`.

herdr sets `HERDR_BIN_PATH` in each pane it opens, so a daemon started from a herdr tab finds herdr at the first step.

Doctor asks the running daemon which herdr it found and where. When the daemon found none, the `daemon herdr` line fails and lists each place it looked.

To fix it, set `HERDR_BIN_PATH` in the environment of the session that starts the daemon, or put herdr on your login shell's PATH. Then run `bellwether drain`, which starts a daemon from that shell, with the new environment.

### The gh, git and ssh programs the daemon runs

Besides herdr, the daemon runs `gh`, `git` and `ssh`. Retirement proves a worktree's work is safe with `git`, and finds a squash-merged pull request with `gh`. Each relay connection to another machine runs over `ssh`.

A service unit gives the daemon it starts a short PATH, which often leaves out `~/.local/bin` or Homebrew. Before 0.1.36, a missing `gh` read as unmerged work, and retirement kept every squash-merged worktree.

At its start the daemon now looks for each program in this order:

1. The machine file, as `{"binaries": {"gh": "/path/to/gh"}}`. A path that is not an executable file is an error, and the search stops there.
2. The service manager's PATH, for a unit's daemon. A unit runs `bellwether daemon` in the foreground. A daemon that a session starts in the background skips this step, because its PATH belongs to that session.
3. The PATH of your login shell, read once.
4. The install directories that the herdr search uses.

The daemon keeps the full path of each program it found, so a later run doesn't depend on any PATH. Doctor prints where the running daemon found each one. It warns for one it found nowhere, and says what that costs. When retirement still can't run `gh`, its refusal says that `gh` is missing, not that the work is unmerged, and gives the machine file entry that fixes it.

To name a program yourself, run:

```sh
bellwether machine binary gh --path ~/.local/bin/gh
```

The command writes the entry through the same writer and lock as `bellwether machine herdr`, and keeps the rest of the file. It refuses a path that is not an executable file, and doesn't write anything then. `--clear` in place of `--path` removes the entry.

### Choosing which herdr session to watch

A machine can run several herdr sessions: herdr's default one, plus one for each session that `herdr --session NAME` starts.

Each daemon watches exactly one session, and the machine file at `~/.config/bellwether/machine.json`, next to `config.json`, specifies which. When `BELLWETHER_CONFIG` points to another config file, the machine file is in that file's directory.

```json
{ "herdr": { "session": "hosttest" } }
```

Set the entry to a session name, or to a socket such as `{ "socket": "/path/to/herdr.sock" }`. To write it, run this command:

```sh
bellwether machine herdr --session hosttest
```

A change takes effect without a restart, because the running daemon rereads the file at each call that needs herdr.

Once the file specifies a session, the daemon ignores every other source. A service unit and a session that start it with different `HERDR_SOCKET_PATH` values get a daemon that watches the same session. Before version 0.1.36, each daemon watched the session that its starter's environment pointed to.

Until the file specifies a session, the first daemon that needs one writes it, taking the session from the first of these sources that gives an answer:

1. During a hand-over or a `bellwether drain`, the session that the replaced daemon was watching.
2. The socket that `HERDR_SOCKET_PATH` or `HERDR_SESSION` gives in the environment of the process that started the daemon, if herdr answers there.
3. The one herdr session that answers on the machine.

The file records which of the three steps wrote it, and doctor prints that record. When several sessions answer and nothing specifies one, the daemon starts without herdr. It still serves every session. Each call that needs this machine's herdr receives an answer listing the sessions with their pane counts, along with the `bellwether machine herdr` command.

#### One herdr session for one session's children

herdr numbers its panes within each session, so two sessions can each hold a pane `w1:p3`. To keep a pane id pointing at one pane, all of one session's live children on one machine stay in one herdr session. For a session's children on a machine, the daemon takes the first of these that gives an answer:

1. The herdr session of that session's live children there. Each child records its herdr session when it starts, and Bellwether never resolves it again, even after the file or the session's pane moves.
2. On this machine, the herdr session that the session's own pane runs in, as of its last hello.
3. That machine's file.

The daemon stops at the first that answers.

On this machine, a session in herdr session A gets its children in A, even when the file specifies B. A scheduled spawn whose owner has gone away opens beside the owner's other children, else in the herdr of the owner's last hello, else in the file's session.

When a session says hello from a pane in another herdr session while its children still run in the first, the children stay where they are, and a new spawn joins them until they have all ended. The session gets one notice at that hello, and doctor prints an information line for as long as the split lasts.

#### A child on another machine

For a child on another machine, that machine's own file decides, through `bellwether machine herdr --print` over SSH. When the far file lacks a session, or that machine runs a release older than 0.1.36, the session in the parent's saved profile for that machine decides, and then `default`.

Say the profile specifies A and the far file specifies B. Then the child opens in B, and the spawn's reply quotes both, with the command that changes the far file.

On this machine, the file also serves each caller that lacks both a pane and children here: a relay command over SSH, `bellwether resume` with no flags, and doctor. Whatever process started the daemon, its environment has no say in any of these.

#### What doctor reports

Doctor prints the session and its source. It fails when the file contains a line it can't parse, or when the daemon's session isn't set. It warns when the watched session has no panes while another session on the machine has some. A reader of the empty session would miss the agents running in the others.

For each connected session whose pane runs in a herdr session other than the one in the file, doctor prints an information line with both, since that split is by design. It prints another for each session whose live children on another machine run in a herdr session its saved profile does not name.

A command whose environment lacks a herdr variable, such as one a parent's daemon starts over SSH, reads the machine file before it falls back to herdr's default session.
