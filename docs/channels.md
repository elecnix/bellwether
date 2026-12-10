# Channels

A channel lets a Claude Code session take a message from somewhere beside its own prompt. Bellwether's own server is one, and it carries child events and the answers to a session's questions. An inbox plugin is another. Since a session loads a channel only through its launch line, the one that started with Bellwether's server alone can never gain a second channel by itself.

Bellwether is not the only channel in the world. The machine's channel configuration and a per-restart change give a session another one, and they work together.

## The machine's channel config

Each harness has its own list, in `~/.config/bellwether/config.json` on the machine that starts the session, or in the file `BELLWETHER_CONFIG` names:

```json
{
  "harnesses": {
    "claude": {
      "channels": ["server:example-inbox", "plugin:example-inbox@example-marketplace"]
    },
    "pi": {
      "channels": ["extension:npm:example-tools"]
    }
  }
}
```

A harness key is the harness's `kind`, the same word `agent_spawn` takes: `pi`, `claude`, `codex`, `opencode`, `kilo`, `cline` or `omp`. Each section is an object, so a later per-harness setting can join `channels` without a new file.

The file lives beside `routes.json`, because a setting a person writes once per machine belongs where a wiped home leaves it alone. [routes.md](routes.md) gives the same reason for the launcher file.

Every session Bellwether starts or restarts loads its own harness's list, so an entry added once arrives in every future session of that harness:

```sh
bellwether channels add claude server:example-inbox
bellwether channels add pi extension:npm:example-tools
bellwether channels list
bellwether channels list claude
bellwether channels remove claude server:example-inbox
```

`add` and `remove` take the harness first, in the order of the path `harnesses.claude.channels`. `add` refuses an entry the harness cannot load, and its sentence gives the command that works instead. `remove` matches the exact text the section contains.

`list` prints the file, then each harness section, and marks every entry its harness cannot load with the reason. With a harness argument it prints that section alone. It exits 1 when it marked an entry, which makes it a gate a person can put in front of a script that reads the list.

An entry keeps the text it uses everywhere else: `server:<name>`, `plugin:<name>@<marketplace>` or `extension:<source>`. That is what `agent_restart` takes as `add_channels`, what the child record keeps in `channelPlan`, what a restart reply prints in its launch line, and what this file contains, so one string works in all of those places. A person copies an entry from `doctor` into a restart without translating it, and a record written before this release keeps a value this release still reads.

## The inbox channel

A session that never loads an inbox channel is online and mute: its connection keeps it present in the inbox, and the session discards every answer pushed to it. So Bellwether puts the inbox plugin's channel on every Claude Code launch line itself, beside its own server, whenever this machine's Claude Code has `your-attention@elecnix-plugins` enabled in `enabledPlugins`. The person turns the plugin on once, in Claude Code's settings, and every session Bellwether starts or restarts from then on loads `plugin:your-attention@elecnix-plugins`. No caller passes it, and no list has to name it.

A channel list that names it, or a session whose own line reported it, reaches the same line once. `remove_channels` takes it off one target like any other entry, and the record keeps that removal. `add_channels` puts it back. Turning the plugin off in Claude Code's settings takes it off every session Bellwether starts next.

A machine that runs a Bellwether from before 0.1.27 cannot read its own list. Bellwether then names the inbox channel itself, from this machine's settings, and the spawn or resume reply says that machine could not confirm the entry it never named.

`bellwether doctor` names every connected Claude Code session whose command line never loads an inbox channel while this machine has the plugin on, because that session is online and mute until it restarts.

## The entry forms

The form follows the harness, because the harnesses load a channel in different ways.

| Harness | Entry | What it loads |
| --- | --- | --- |
| Claude Code | `server:<name>` | An MCP server of that name, which Claude Code already knows from its settings or its `--mcp-config` |
| Claude Code | `plugin:<name>@<marketplace>` | A plugin's channel from a marketplace |
| pi | `extension:<source>` | A pi extension, such as `extension:builtin:mcp`, `extension:npm:example-tools` or `extension:/path/to/extension.ts` |

An entry belongs to the section a person put it in. From the text alone Bellwether never guesses a harness, so it skips `extension:builtin:mcp` under `claude` and names it rather than moving it to `pi`. A harness whose registry entry has no channel form, such as `codex`, takes none at all, and `doctor` says so for a section it finds there.

Bellwether refuses a relative pi source, because pi reads it from the directory it runs in and the next session may run elsewhere: write the path in full, or as an `npm:`, `git:` or `builtin:` source.

Its own channel goes on every session Bellwether starts, so it refuses an entry that names Bellwether itself, with the reason. That covers `server:bellwether` and `plugin:bellwether@…` for Claude Code, and Bellwether's own pi package for pi.

## A line the file cannot use

A launch never fails because of this file. Bellwether skips a misfiled entry, a refused form, an unknown key, and every line of a document that will not parse, and the reply of the spawn or restart that skipped them gives each line. `bellwether doctor` prints the same lines with their place in the file:

```text
fail  harnesses.claude.channels: extension:builtin:mcp reads as a pi entry, and Claude Code takes `server:<name>` or `plugin:<name>@<marketplace>`. Run `bellwether channels remove claude extension:builtin:mcp` and `bellwether channels add pi extension:builtin:mcp`.
fail  harnesses.codex.channels: Codex takes no channel on its launch line, so no launch loads these 2 entries. Remove the section.
fail  harnesses.cluade: Bellwether knows no cluade harness. The kinds it knows are pi, claude, codex, opencode, kilo, cline, omp.
```

A document that will not parse changes more than one entry. Each launch ignores the whole file and says which one it ignored, and the session then starts as it would with an empty list. `channels add` and `channels remove` refuse to write over such a file and give the parser's position, because a fresh document would throw away what a person was in the middle of typing.

Bellwether never moves or fixes an entry by itself. It prints the command to type, and `doctor` reports.

## Upgrading from the text file

Release 0.1.25 kept the list in `~/.bellwether/channels.txt`, one entry per line, and filtered it at each launch by its form. The 0.1.26 daemon moves that file into the config at its first start, at the hand-over to the new daemon, without waiting for a command.

Each entry goes under every harness whose launch loaded it in 0.1.25. A `server:` or `plugin:` line lands under `harnesses.claude.channels`, and an `extension:` line under `harnesses.pi.channels`, so every session loads the same channels on the day of the upgrade as the day before. Every other line lands under a top-level `unattributed` list exactly as a person wrote it. That covers a comment, a typo, an entry in no harness's form, Bellwether's own entry and a relative pi source. `doctor` fails on each of those lines until a person files or deletes it. A launch reads only the harness sections.

The migration waits for the next start.

It writes the config, reads it back, and only then deletes the text file. A crash between the two leaves both files, and the next run finds every line already filed. Only the daemon deletes the old file, because a 0.1.25 daemon still reads it at every launch. `bellwether channels add` and `channels remove` hand a running daemon over first, and move the file themselves when no daemon runs.

Once the migration finishes, the machine has one file, and `~/.bellwether/channels.txt` has left the disk. `doctor` and `channels list` print the config's path. A downgrade to 0.1.25 finds the text file missing, so its sessions load only the channels their launch lines name until a person writes one again, and the 0.1.26 release note says so.

## Channels for one spawn or restart

`agent_spawn` takes `add_channels` for the child it starts, and so does `agent_restart`, which takes `remove_channels` too. `bellwether restart TARGET` takes `--add-channel` and `--remove-channel`:

```sh
bellwether restart reaper --add-channel server:example-inbox
bellwether restart reaper --remove-channel server:example-inbox
```

The child's record keeps the result, so every later restart of that child loads the same entries. The reply prints the launch line it built. A removal of an entry the launch line did not have fails the restart, and nothing changes.

A removal takes an entry off that one target. The machine's list still gives the entry to every other session, so removing it there is the way to take it away from all of them.

## What pi cannot do

pi has no channel of its own. Its equivalent is the extension list on its launch line, which `-e` adds one extension at a time, and Bellwether treats an `extension:` entry the same way it treats a channel.

pi also loads the extensions its own settings list, in `extensions` or in a package it installed, whatever a launch line contains. `--no-extensions` disables every extension at once, and `-e` can only add, so a launch can switch off every extension or none. A removal here changes only what the launch line names, and an extension pi's own settings load comes back anyway. The reply to `bellwether restart --remove-channel` says that, and `pi remove <source>` is the way to stop one of those, which changes every pi session on the machine. A launch leaves off its line every entry that pi's user settings, or the project's `.pi/settings.json`, already load. Another copy from `-e` registers the same tools twice, and pi exits. Bellwether's reply names the settings file that matched. The record keeps the entry, so the line lists it again once those settings drop it.

## The channel plan on the record

The child record keeps two things: what its own command line reported as `channels`, and what Bellwether decided as `channelPlan`. In the plan, `added` lists the entries a restart added and `removed` lists those a restart removed. `listed` records the machine's entries of the last launch, which lets a later launch tell an entry the list gave from one the session's own line named, so an entry taken out of the list goes away and an entry the session named stays. [recovery.md](recovery.md#restarting-an-agent) gives the restart around it.

## A child on another machine

Channels resolve on the machine that runs the child, as routes do. A child this machine starts takes the list here. One it starts elsewhere takes that other machine's list, and the answer becomes the launch line. `bellwether relay-register` asks there at a spawn or a resume, and a restart asks over the relay. The child record's plan and `agent_list` then say what that machine loaded, so a parent reads the child's real line rather than this machine's intention.

`add_channels` on `agent_spawn` and `agent_restart` sends a name and nothing else. The machine that will run the child resolves each name against its own settings. A name it cannot load stops the spawn before the tab opens, or leaves a restart as it was, with a sentence giving the entry, the machine, and what to install there. For Claude Code, a `server:` must be one that machine defines in a server scope or that one of its plugins provides, and a `plugin:` must appear in its Claude Code plugin record. On a pi child's machine, the `extension:` path must exist. Bellwether checks a form and not an install for two entries. pi resolves an `npm:`, `git:` or `builtin:` source itself at every start, so no check on that machine can say whether it loads. A machine with no Claude Code state file gives Bellwether nothing to read, so it refuses nothing.

The flag for each Claude Code entry comes from the same machine. Its managed settings list the plugins that load on `--channels`. Every other entry goes on `--dangerously-load-development-channels`, behind the dialog Bellwether answers. The reply of `bellwether relay-register` lists the entries that load on `--channels` there. The parent's machine does not consult its own settings for that line.

Before issue #714 it did. A child on a machine without managed settings then got a plugin on `--channels` whenever its parent's allowlist named that plugin. Claude Code refuses such an entry without a word, so the child came up mute on that channel. A machine on 0.1.27 through 0.1.35 doesn't return that list. Its child loads every entry on the development flag, which works under any settings, and the spawn or resume reply says why.

A child on this machine keeps the rule it had. It loads the list here, and a name the caller adds goes on its line, which Bellwether leaves unchecked. When the other machine runs a Bellwether older than 0.1.27, that install cannot read its own list, and cannot read a named entry either. The launch line Bellwether builds still names the inbox channel when this machine has that plugin enabled, and the spawn reply says that machine could not confirm it. A launch with an entry of its own cannot go on there. Bellwether refuses it, and names the release that brings the flag. [remote-machines.md](remote-machines.md) describes the connection that sends the question.
