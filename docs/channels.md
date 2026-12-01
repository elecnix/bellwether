# Channels

A channel lets a Claude Code session take a message from somewhere beside its own prompt. Bellwether's own server is one, and it carries child events and the answers to a session's questions. An inbox plugin is another. Since a session loads a channel only through its launch line, the one that started with Bellwether's server alone can never gain a second channel by itself.

Bellwether is not the only channel in the world. A user-level list and a per-restart change give a session another one, and they work together.

## The user-level list

The list is a file in Bellwether's home on the machine that starts the session: `~/.bellwether/channels.txt`, one entry per line. Every session Bellwether starts or restarts loads it, so an entry added once arrives in every future session.

```sh
bellwether channels add server:example-inbox
bellwether channels list
bellwether channels remove server:example-inbox
```

The file is plain text, so you can edit it by hand. A blank line says nothing, and neither does a line whose first character is `#`. When a line does not give a usable entry, it stays where it is and `bellwether doctor` fails on it with the line number, so one typo never stops every session on the machine.

`bellwether doctor` prints the file it read and every entry in it.

## The entry forms

The form follows the harness, because the two harnesses load a channel in different ways.

| Harness | Entry | What it loads |
| --- | --- | --- |
| Claude Code | `server:<name>` | An MCP server of that name, which Claude Code already knows from its settings or its `--mcp-config` |
| Claude Code | `plugin:<name>@<marketplace>` | A plugin's channel from a marketplace |
| pi | `extension:<source>` | A pi extension, such as `extension:builtin:mcp`, `extension:npm:example-tools` or `extension:/path/to/extension.ts` |

A harness ignores an entry in another harness's form, so one list serves both. Bellwether refuses a relative pi source, because pi reads it from the directory it runs in and the next session may run elsewhere: write the path in full, or as an `npm:`, `git:` or `builtin:` source.

Bellwether puts its own channel on every session it starts, so it refuses an entry that names Bellwether itself, with the reason. That covers `server:bellwether` and `plugin:bellwether@…` for Claude Code, and Bellwether's own pi package for pi.

## Channels for one restart

`agent_restart` takes `add_channels` and `remove_channels`, and `bellwether restart TARGET` takes `--add-channel` and `--remove-channel`:

```sh
bellwether restart reaper --add-channel server:example-inbox
bellwether restart reaper --remove-channel server:example-inbox
```

The child's record keeps the result, so every later restart of that child loads the same entries. The reply prints the launch line it built. A removal of an entry the launch line did not have fails the restart, and nothing changes.

A removal takes an entry off that one target. The user-level list still gives the entry to every other session, so removing it there is the way to take it away from all of them.

## What pi cannot do

pi has no channel of its own. Its equivalent is the extension list on its launch line, which `-e` adds one extension at a time, and Bellwether treats an `extension:` entry the same way it treats a channel.

pi also loads the extensions its own settings list, in `extensions` or in a package it installed, whatever a launch line names. No launch flag switches one of those off: `--no-extensions` disables every extension at once, and `-e` can only add. A removal here changes only what the launch line names, and an extension pi's own settings load comes back anyway. The reply to `bellwether restart --remove-channel` says that, and `pi remove <source>` is the way to stop one of those, which changes every pi session on the machine.

## The channel plan on the record

The child record holds what its own command line reported as `channels`, and what Bellwether decided as `channelPlan`. In the plan, `added` lists the entries a restart added and `removed` lists those a restart removed. `listed` holds the user-level entries of the last launch, which lets a later launch tell an entry the list gave from one the session's own line named, so an entry taken out of the list goes away and an entry the session named stays. [recovery.md](recovery.md#restarting-an-agent) gives the restart around it.
