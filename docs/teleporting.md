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

## The route a child runs on

A child keeps its launcher route across a teleport. At the destination, the harness starts behind the launcher that the local routes file defines for that route. You can read the route on the child record, on the teleport entry and in the notice.

Bellwether refuses before it touches the child when that file lacks the route, and the refusal gives its name. This applies to a teleport back to this machine too. For a record without a route, Bellwether reads the launcher of the live pane, so a child that a person started behind a launcher keeps it.

## A child that has children

A child that spawned or adopted its own children takes their list with it, and each keeps its child id.

- The session starts at the destination.
- The source writes a relay record for each child it runs, and releases its copy of the list.
- The destination takes the list, and each child machine learns where to send reports.
- A child that already runs at the destination counts as local there.

The destination must contact each machine that runs one of those children, the source included when the source runs one. When it can't, Bellwether refuses before anything moves, and gives the machine and the child.

A failed handover gives the list back to the source, and the child starts there again. A source on an older Bellwether can't say whether the child has children. Bellwether then refuses unless you pass `accept_loss`. A move does the same.

## What Bellwether does

Bellwether performs three steps and no others.

1. At the destination, the child starts in a directory that already exists there and resumes its session. Bellwether copies the harness session and checks every byte of the copy, as [agent_move](moving.md) does.

2. Proof of life is the child's model reading the notice and starting a turn. When no turn follows, Bellwether falls back to herdr detecting the harness on the same session in the new pane, and the record labels that weaker proof `detected`.

3. Before its first turn, the child hears about the teleport. The notice arrives as a message in the child's session, never as keystrokes in its pane. It gives both machines and both directories, who asked and why, and what didn't cross.

## Preparing the destination

Whoever asks for the teleport prepares the destination before the child arrives, including any folder, worktree or assets the child needs. Bellwether never copies a worktree or creates a directory, and it moves only the conversation. Shell jobs and files outside the session stay on the source machine, and so does the worktree.

A worktree claim from `owns_worktree` follows [the rule for a move](moving.md). When the destination is a main worktree, or nobody could check it, the teleport goes on without the claim. Retirement then leaves that directory in place. The reply says why. So does the notice in the child's session. For a teleport that waited for the child's turn, the parent reads it in the message that says how the teleport ended.

## A working child

A crossing cuts a turn short, so a child that works cannot move straight away. Its teleport waits for the turn to end instead, and the tool answers before anything moves, whichever side asks.

**The child's own call, which leaves out `child`.** It names `machine` and `cwd`, and its reply says where the child goes. Its daemon waits for the turn in which the child asked, then teleports the child as its parent would. The notice says the child asked: `at your own request`. On the record, `self` is the request's `by`. If the daemon stops during the wait, the child's own session arms the request again when it reconnects.

**The parent's call, which names `child`, on one that is working or blocked.** It answers first. The daemon runs the preflight before it writes the record, so the reply refuses a missing destination directory, a harness that is too old and unsent text in an adopted child's input box. The daemon of the parent's machine then waits, wherever the child runs. A `close_adopted: true` the call passes stays on the request while it waits, so the crossing that runs later still lifts the unsent-text refusal (issue [#858](https://github.com/elecnix/bellwether/issues/858)). When herdr reports the turn over, that daemon runs the whole preflight again and carries the child. The record keeps `parent` as the request's `by`, and the notice says `at your parent's request`. If the daemon stops during the wait, the parent's service arms the request again when the child reconnects, and the new wait gets a full bound.

Both waits give up at the 5 minutes a self-restart waits under. No one knows how long the turn has left.

Each child has one teleport at a time. While one waits, a second request gets a refusal that gives the wait, the bound and the command that cancels it. A parent can cancel the teleport it asked for until the crossing claims it:

```text
agent_teleport child=worker cancel=true
```

A cancel ends the wait and leaves the child where it runs, with nothing copied. Once herdr reports the turn over and the crossing claims the request, the tool refuses a cancel by name, because the crossing has stopped the child and is carrying it or putting it back. A child that asked for its own teleport withdraws the ask after the wait, so that refusal tells the parent to message the child.

The parent hears how the wait ended. A teleport that lands leaves the reply of a direct teleport on the parent's next event. A turn that never ends, a preflight that refuses the destination when the crossing would start, and a crossing that fails each record the reason under `teleportStalled`. The parent reads it once, as an event about the child: `The teleport of worker you asked for at ... did not run: ...`. A cancel leaves nothing to tell.

## Live and stopped children

- Bellwether carries a live, idle child the way `agent_move` does. It copies the session, then stops the child's tab on the source. If the session grew, it copies again. Finally, it starts the child at the destination.
- Bellwether also moves a stopped child, which `agent_move` refuses. The source machine must still answer the copy. Bellwether starts the child at the destination at once, because a child has to run to read its notice.
- Bellwether does not refuse a live child because it is working or blocked. Its teleport waits for the turn, as above. The crossing itself still refuses a working child, because a wait that ended is what a crossing expects.

## The notice

The resumed session reads the notice as its first input, after Bellwether answers its startup dialogs. When the child has a brief it never read, that brief follows the notice in the same message, so nothing lands between them. A parent message sent during the teleport waits behind the notice.

When the session receives the notice but its model never starts a turn on it, the child keeps running at the destination, because the session is intact and stopping it would lose more than it saves. The reply's first line says the child wasn't told. Bellwether keeps the reason under `notice.undelivered`, logs `teleported-untold` in `teleport.log`, and the daemon offers the notice again when the child's session next connects. It never types the notice.

## An adopted child

Bellwether adopted this child in a pane the person opened, and the adoption recorded that pane's whole tab. A teleport takes the session to the destination like any child's, then closes that pane alone, by `pane.close`, after it has copied and verified the session at the destination. It never closes the tab, and it leaves the person's other panes alone. The reply says which pane closed and how many panes of its tab remained open.

Before that close, Bellwether checks the source pane. Each check refuses by name while the pane remains open and the child is unchanged:

- the pane still runs this child's session, as herdr's agent list reports it. herdr reuses pane ids, so a record can point at a pane that runs another session now.
- the harness is the pane's foreground program. A shell at its prompt, or a command line that is neither the harness binary nor a launcher from the routes file, such as a terminal multiplexer, means the close ends that program and can leave the harness alive beside the copy at the destination.
- the input box doesn't hold unsent text. The refusal quotes the pane and leaves the text to its owner, because Bellwether never types into a box that shows text. `close_adopted: true` lifts this one refusal, and the reply quotes what the close discarded.
- nothing else runs in the pane's tree beside the harness and its servers, which [moving.md](moving.md#work-left-behind) describes. The refusal specifies each process and says that the close ends it. `accept_loss` lifts this refusal, and the reply specifies each process that the close ended. The reply and every refusal about the pane say whether the close ends the tab or only its pane.

A missing transcript or a failed destination preflight refuses the teleport for every child, and no flag lifts it. When the destination cannot start the child, Bellwether starts it again on the source, in a new tab under the same child id.

An adopted session that asks for its own teleport meets the same checks. It cannot pass a flag, so unsent text in its box stalls that teleport, and the refusal points at the parent's call.

## What it refuses

Bellwether checks every condition below before it changes anything on either machine, and runs the same checks again when a deferred teleport fires. Each refusal says what failed, and every reason arrives in one reply.

The reply orders them by kind. Authority over the child comes first, then the place it runs, the pane it leaves and its route. The session, the machines and the harness version follow, then the directory, the model and the notice. Work left behind comes last. One list means one repair. Where Bellwether cannot move the harness at all, no further fact has meaning, and that refusal arrives by itself.

- a destination directory that doesn't exist. Bellwether doesn't create it.
- a destination harness older than the one that wrote the session, as `agent_move` refuses it
- a destination with no inbound path for the notice, such as a machine whose Bellwether predates `relay-message`. Bellwether refuses to teleport a child it cannot notify. This refusal is separate from the one for an older harness, because the repair differs.
- the source pane of an adopted child that fails the checks above, each with its own repair (see [An adopted child](#an-adopted-child))
- a pi pair the destination doesn't offer, with no `model_map` naming another. The refusal lists every pair the destination offers and points at `model_map`.
- a second teleport while one waits on the same child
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

A request that waits for a turn stays on the record under `teleportRequest`. Its `by` says whether the child asked or its parent did, and `takenAt` records when the crossing claimed it. A teleport that never ran keeps its reason under `teleportStalled`. A parent's own reading of that reason stays under `teleportTell` until the parent's next event carries it.

`bellwether doctor` prints an `info` line for a teleport in the last day. It prints one line for each request in flight, with that request's bound and owner, and a `fail` line once one passes its bound. Until the child reads its notice, doctor prints a `warn` line instead, with the reason Bellwether recorded. A child waiting on a turn also shows in this list.

## Limits

A parent session teleports itself with `agent_teleport` and no child. Its registry, spool, outbox and relay connections belong to the daemon on its own machine, and the crossing moves them to the destination. The move runs once the session's turn ends, and the session resumes at the destination with its history. [Parent teleport](parent-teleport.md) gives the order, what a stop leaves behind, and the model ([#235](https://github.com/elecnix/bellwether/issues/235)).

A cancel goes to the daemon whose service holds the wait. So a request waiting on a stopped daemon has no wait to end, and the record keeps it until a service arms it again. That service reads the record when it arms, so a cancel sent after the restart removes the request before a new wait begins.
