# Running a child on pest

pest is a headless coding agent, and `agent_spawn` with `kind: "pest"` starts a child on it. A pest child has no pane. One `rattle-agent serve` process holds every pest session in a state folder, and Bellwether reaches each session through pest's own commands. herdr never hears of a pest child, so no tab opens for it.

## The binary and the state folder

Bellwether runs `rattle-agent` from `BELLWETHER_PEST_BINARY` when that variable names it. Otherwise it takes the first `rattle-agent` on the daemon's `PATH`, or else in the install directories Bellwether searches for every harness binary. On a machine with neither, the spawn fails before it writes a record. Its error gives the variable.

The state folder comes from `PEST_STATE`, or `~/.local/state/pest` when that variable is unset. The child record keeps it as `store`, and pest stores each session in `sessions/<session id>/` under it.

## The spawn

Before it calls pest, Bellwether chooses the session id: `bw-` and the child id. Suppose pest fails midway and the spawn runs again. It finds the same session, because `rattle-agent new` prints the existing id rather than creating a second session. The command is:

```sh
rattle-agent new --state <folder> --id bw-<child id> --name <name> [--model <model>] --cwd <cwd> --mcp-config ~/.bellwether/mcp/<child id>.json --prompt-file ~/.bellwether/prompts/<child id>.md
```

The brief file is the session's first prompt, so the brief never rides on a command line and Bellwether types nothing. The record keeps the brief's delivery as `launch`.

When `rattle-agent status` says no server holds the folder, the spawn starts `rattle-agent serve --state <folder>` in a process group of its own, detached from the daemon. Its output goes to `logs/pest-serve.log` under the Bellwether home. Bellwether waits up to 10 seconds for the status to report a server, and fails with the log's path when none appears. On a failure Bellwether removes the record and the child's start files. The error starts with `<name> was not started:`.

## Turns, messages and answers

The watcher sees a pest child's turns without herdr and without a timer. It watches the session's folder, and each change there makes it read `rattle-agent status` for that session. pest's status gives the turn number, the state and the messages waiting in the inbox:

- `working`, or `idle` with a message waiting, is a turn under way.
- `idle` with a new turn number ends that turn, and the parent hears the `idle` event once per turn, as for any child.
- `stopped`, or a session pest no longer knows, is the child's exit.
- A status without a server makes the watcher start one again.

`agent_send` with `text` runs `rattle-agent deliver`, with the text on its standard input, under the message's own id, so a second delivery of one id replaces the first. The record keeps the message as pushed through the harness's inbox command, and `rattle-agent received` marks it read once the session's conversation holds it. Bellwether refuses `agent_send` with `keys`, because a pest session has no pane to take keys.

`agent_read` gives the session's last answer from `rattle-agent last`, or the failure of its last turn, and refuses `lines`, because a pest session has no screen. To end the child, `agent_stop` runs `rattle-agent stop`, after which pest refuses any new message to that session, and then removes the child's files as for any child.

## Reports

pest's MCP client loads the server that `--mcp-config` names, which runs Bellwether's child server with `--child <child id> --harness pest --session bw-<child id>`. That server starts for a tool call and ends between calls. It says hello as a pest session. It takes only a tool list, since Bellwether sends messages through pest's inbox command, and because a missing connection between calls is normal for pest, the daemon doesn't call such a child mute. `rattle-agent new` lists the child's tools, `parent_report` among them.

## Refusals

The spawn refuses each of these before it writes a record:

- A child on another machine. Bellwether reads pest's server and state folder only on this machine for now.
- A spawn without `cwd`. The session's tools work in that directory.
- `via`, `provider`, `key_file`, `workspace` or `args`. pest's own configuration picks the provider and supplies its key, and nothing opens a tab or a command line for the child. `model` passes through as `--model`.

`agent_restart`, `resume`, `agent_move`, `agent_teleport` and `agent_adopt` refuse a pest child by name, because each one works on a pane. Stop the child with `agent_stop` and spawn another, or message it with `agent_send`.

A daemon from a release before 0.1.42 doesn't know this kind, and the client refuses the call with `agent_spawn.kind=pest` and the release that brings it.
