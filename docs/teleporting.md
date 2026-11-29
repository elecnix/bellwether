# Teleporting a child to another machine

`agent_teleport` carries a child to another machine and restarts it there under the same child id, whether the child is live or stopped. Use it when a child needs more memory or CPU than its machine has, or when its machine is about to go down and the child's work should carry over instead of starting again.

```text
agent_teleport child=worker machine=hawthorne cwd=/home/me/Source/repo/main reason="needs more memory"
bellwether teleport worker --to hawthorne --cwd /home/me/Source/repo/main --reason "needs more memory"
```

Leave out `machine` when the parent's machine knows exactly one other machine. `local` refers to the parent's own machine. Leave out `cwd` when the child resumes at the same path it runs in now, which must exist at the destination.

## The model a pi child runs on

A pi child runs on a provider and model pair. A destination may not offer that pair.

The caller then chooses which pair the child runs on there, and `model_map` is the table that says so. Every key is a pair a session runs on, and every value is a pair chosen for that session at the destination. One entry reads `{"example-a/example-large": "example-a/example-small"}`: a session on `example-a/example-large` runs there on `example-a/example-small`.

```text
agent_teleport child=worker machine=hawthorne model_map={"example-a/example-large": "example-a/example-small"}
bellwether teleport worker --to hawthorne --model-map example-a/example-large=example-a/example-small
```

A model id may hold slashes, so the pair splits at the first one. Bellwether substitutes nothing on its own, because a session on a model nobody chose may cost more or answer worse with nothing to say so. With no entry for the session's pair, the destination must offer that pair exactly, and its refusal lists every pair it offers.

Each key is the pair itself, so no entry applies to a session that changed model after the request.

A teleport that runs later, once a turn ends or a daemon returns, reads the model again and refuses when no entry names that pair.

The child's record keeps each change under `modelChanges`, and each teleport entry keeps its pair under `model`. `agent_list` appends `mapped from` to the child's kind and prints the changes below its table. `teleport.log` holds the pair on its line. The notice gives both pairs, so a session that continues on another model knows why.

On a route, the launcher picks the model at the destination, so Bellwether refuses `model_map` for a child that runs through one.

## What Bellwether does

Bellwether performs three steps and no others.

1. At the destination, the child starts in a directory that already exists there and resumes its session. Bellwether copies the harness session and checks every byte of the copy, as [agent_move](moving.md) does.

2. Proof of life is the child's model reading the notice and starting a turn. When no turn follows, Bellwether falls back to herdr detecting the harness on the same session in the new pane, and the record labels that weaker proof `detected`.

3. Before its first turn, the child hears about the teleport. The notice arrives as a message in the child's session, never as keystrokes in its pane. It gives both machines and both directories, who asked and why, and what didn't cross.

## Preparing the destination

Whoever asks for the teleport prepares the destination before the child arrives, including any folder, worktree or assets the child needs. Bellwether never copies a worktree or creates a directory, and it moves only the conversation. Shell jobs and files outside the session stay on the source machine, and so does the worktree.

## A child that teleports itself

A child Bellwether started can teleport itself. It calls `agent_teleport` with no `child`, naming `machine` and `cwd`. The reply comes first and says where the child goes. Then the daemon waits for the turn to end, within the 5 minutes a self-restart waits, because a teleport never cuts a turn short and the child is mid-turn when it asks.

After herdr reports the turn over, the daemon teleports the child as its parent would, and the notice says the child asked: `at your own request`. On the record, `self` is the teleport's `by`. A child stays where it is when its turn doesn't end within the bound, or when the daemon refuses its teleport at run time. Its record keeps the reason under `teleportStalled`, and `bellwether doctor` prints a `warn` line.

If the daemon stops during the wait, the request stays on the record, and the child's session arms it again when it reconnects.

A child whose parent runs on another machine teleports itself the same way. Its machine's daemon doesn't keep its record, so the request crosses the relay to the parent's daemon, as a report does. The answer comes back to the child. [Children on another machine](remote-machines.md#teleporting-itself-from-there) lists the three replies a child can receive.

## Live and stopped children

- Bellwether carries a live, idle child the way `agent_move` does. It copies the session, then stops the child's tab on the source. If the session grew, it copies again. Finally, it starts the child at the destination.
- Bellwether also moves a stopped child, which `agent_move` refuses. The source machine must still answer the copy. Bellwether starts the child at the destination at once, because a child has to run to read its notice.
- Bellwether refuses a working or blocked child, because a teleport never cuts a turn short.

## The notice

The resumed session reads the notice as its first input, after Bellwether answers its startup dialogs. When the child has a brief it never read, that brief follows the notice in the same message, so nothing lands between them. A parent message sent during the teleport waits behind the notice.

When the session receives the notice but its model never starts a turn on it, the child keeps running at the destination, because the session is intact and stopping it would lose more than it saves. The reply's first line says the child wasn't told. Bellwether keeps the reason under `notice.undelivered`, logs `teleported-untold` in `teleport.log`, and the daemon offers the notice again when the child's session next connects. It never types the notice.

## What it refuses

Bellwether checks every condition below before it changes anything on either machine. Each refusal says what failed, and every reason arrives in one reply.

The reply orders them by kind. Authority over the child comes first, then the place it runs and its route. The session, the machines and the harness version follow, then the directory, the model and the notice. Work left behind comes last. One list means one repair. Where Bellwether cannot move the harness at all, no further fact has meaning, and that refusal arrives by itself.

- a destination directory that doesn't exist. Bellwether doesn't create it.
- a destination harness older than the one that wrote the session, as `agent_move` refuses it
- a destination with no inbound path for the notice, such as a machine whose Bellwether predates `relay-message`. Bellwether refuses to teleport a child it cannot notify. This refusal is separate from the one for an older harness, because the repair differs.
- an adopted child. Its parent's record and the daemon that watches its pane can disagree about it ([#219](https://github.com/elecnix/bellwether/issues/219)), and a teleport would carry that disagreement along.
- a pi pair the destination doesn't offer, with no `model_map` naming another. The refusal lists every pair the destination offers and points at `model_map`.
- every other refusal of `agent_move` (see [moving.md](moving.md)), including a move to the same machine, a missing recorded session and a route that the destination's own routes file does not define

## A harness that cannot run

Before it copies anything, Bellwether reads both machines. One read asks each machine which harness it has, at which version. Another checks that the directory exists and, for pi, lists the models on offer.

Sometimes the harness is present and cannot run. One install starts with `env node`, and node is not on the `PATH` that the daemon's commands receive, so `pi --version` exits 127 with `env: node: No such file or directory`.

That is a failed probe, and the refusal says as much. It gives the binary and the program it could not run. Alongside the repair, it quotes what the binary printed: put that program on `PATH` for the daemon, or point the binary at a harness that runs without it. It also says that Bellwether never read the harness version, so it compared no session. A failed probe is not an old harness and not a model the destination lacks, so no second refusal about the session follows.

## Recovering from a failed start

A daemon that stops in the middle of a teleport leaves a mark on the record, and the next daemon finishes or undoes the teleport, as [moving.md](moving.md#recovering-a-move-after-the-daemon-stops) describes. When it finishes one, the record keeps the notice as undelivered, because the daemon that sent it stopped before it saw the notice taken.

When the destination can't start the child, Bellwether removes the copy there. It restarts a live child on its source, from the session still there. A stopped child keeps its record as it was and stays stopped.

## The record

Each child record keeps a `teleports` list, newest last. An entry gives the time, who asked and why, whether the child was live or stopped, the source and destination with their directories and panes, the session file and its size, how the notice arrived, and the proof that the child is alive. Bellwether writes one line per outcome to `teleport.log` in the Bellwether home.

`bellwether doctor` prints an `info` line for a teleport in the last day. Until the child reads its notice, doctor prints a `warn` line instead, with the reason Bellwether recorded.

## Limits

A parent session teleports itself with `agent_teleport` and no child. Its registry, spool, outbox and relay connections belong to the daemon on its own machine, and the crossing moves them to the destination. The move runs once the session's turn ends, and the session resumes at the destination with its history. [Parent teleport](parent-teleport.md) gives the order, what a stop leaves behind, and the model ([#235](https://github.com/elecnix/bellwether/issues/235)).
