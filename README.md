# Bellwether

Bellwether lets a coding agent in [herdr](https://herdr.dev) start other agents and supervise them. The agent can watch, message, resume and retire each one, on this machine or on another. Every answer comes back to the session that asked.

## The problem it removes

Without it, a person copies prompts and replies between windows by hand. A parent agent has to guess whether a child finished, so it either polls or waits too long. When a child ends, its worktree and branch remain, or a person deletes them before checking that the work merged.

## Requirements

- herdr, with the parent agent running in one of its panes.
- Pi or Claude Code as the harness. Either one can be a parent or a child.
- Node 22.18 or newer, unless you install through Homebrew, which brings its own.

A child on a second machine needs more. Both machines need Bellwether, and the parent's machine needs a saved herdr profile for the other one. SSH must log in each way with a key and no prompt, under a host name that resolves. [docs/remote-machines.md](docs/remote-machines.md) lists each requirement.

## Channels need the feature-flag client on

Claude Code takes a channel message only when its own feature-flag client is on. A session started with `DISABLE_TELEMETRY`, `DO_NOT_TRACK`, `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC`, `DISABLE_GROWTHBOOK` or `CLAUDE_CODE_DISABLE_FEATURE_FLAGS` set, in a settings file or in its environment, reads the channel flag false and drops every message Bellwether sends, while its server still connects and nothing looks wrong. So Bellwether refuses to start or restart a Claude Code session with one of them set, and names the variable and the file that sets it. Remove the variable there and start the session again. No flag overrides the refusal.

## Install

Install the `bellwether` command, through Homebrew or through npm:

```sh
brew install elecnix/tap/bellwether
```

```sh
npm install -g @elecnix/bellwether
```

For Pi:

```sh
pi install npm:@elecnix/bellwether
```

For Claude Code, add the elecnix plugin marketplace and install the plugin from it, then start each parent session with the flag below:

```sh
claude plugin marketplace add elecnix/claude-plugins
claude plugin install bellwether@elecnix-plugins
```

```sh
claude --dangerously-load-development-channels plugin:bellwether@elecnix-plugins
```

To load another development channel in the same session, put its name in the same value, joined with a comma: `--dangerously-load-development-channels server:your-attention,plugin:bellwether@elecnix-plugins`. Repeating the flag once per channel works too.

A plugin channel loads on `--channels` instead, with no dialog, only when the machine's managed settings allow that plugin in `allowedChannelPlugins`. Bellwether reads that policy and puts every entry it adds on the form that the policy admits. Without that file, Claude Code drops a `--channels=plugin:...` entry on this fleet's plugins without a word, and `bellwether doctor` names each session whose command line asks for one anyway.

Check the result:

```sh
bellwether doctor
```

[docs/install.md](docs/install.md) explains the flag and what to do when doctor fails.

## Update

Update each part you installed, on every machine that runs Bellwether:

```sh
brew upgrade bellwether                  # or: npm install -g @elecnix/bellwether
pi install npm:@elecnix/bellwether
```

For Claude Code, run `claude plugin marketplace update elecnix-plugins`, then `claude plugin update bellwether@elecnix-plugins`.

Then start your next session by hand. It replaces the daemon with one from the new install, and the sessions already open keep working until they end. On a machine where a daemon starts every session, run `bellwether relay-bridge < /dev/null` from the new install instead, because a daemon's own children never replace it:

```sh
bellwether doctor                        # says upgrade: finished once every session runs the new install
```

If doctor keeps naming an older daemon, run `bellwether drain` from the new install. It stops the running daemon and starts the new install's daemon while holding the marker that other clients wait on. A session that runs an older install then meets that daemon instead of bringing its own back. Doctor's `starter:` line names the process behind the running daemon, and says whether it still runs: end or restart that session.

[docs/upgrading.md](docs/upgrading.md) says what happens while two versions share a machine, and what to do if the hand-over fails.

## Parts

herdr reports each agent's state, and Bellwether turns those reports into events for the parent. In Claude Code, Bellwether arrives as a channel, so Claude Code loads it only under the development-channel flag. One daemon per machine keeps the state, and every Pi or Claude Code session is a client of it. A child on another machine reaches its parent over SSH.

## Documentation

- [docs/tools.md](docs/tools.md): the tools a session gets.
- [docs/events.md](docs/events.md): the events a parent receives about its children.
- [docs/messages.md](docs/messages.md): messages to a child and the brief.
- [docs/adopted-sessions.md](docs/adopted-sessions.md): sessions Bellwether did not start, and how they report.
- [docs/patching.md](docs/patching.md): patching an agent, and watching a child closely.
- [docs/workflows.md](docs/workflows.md): scripts the daemon runs for a session.
- [docs/depth.md](docs/depth.md): depth ceilings, and how they rise.
- [docs/agent-tree.md](docs/agent-tree.md): the record tree above one agent.
- [docs/recovery.md](docs/recovery.md): resuming, restarting and retiring a child, and handling a stuck or blocked one.
- [docs/remote-machines.md](docs/remote-machines.md): children on another machine.
- [docs/moving.md](docs/moving.md): moving a live child to another machine and back.
- [docs/observing.md](docs/observing.md): watching the fleet change without acting on it.
- [docs/watches.md](docs/watches.md): a session that hears from a pull request, a Slack app or another outside source.
- [docs/plugins.md](docs/plugins.md): tools and messages a plugin gives a session while it runs.
- [docs/upgrading.md](docs/upgrading.md): updating several machines and protocol changes.
- [docs/releasing.md](docs/releasing.md): cutting a release, for maintainers.
- [AGENTS.md](AGENTS.md): how the code fits together, for anyone changing it.

## License

MIT
