# Routes

Some harnesses run behind a launcher: a wrapper that starts the harness and routes its requests, such as through a model router or under another tenant's key. A route tells Bellwether about one such launcher on one machine. `agent_spawn` with `via` then starts a child behind it, and `agent_restart` or `agent_spawn` with `resume` moves a live child onto a route or off it while keeping its conversation.

The machine that runs the child resolves the route, against its own file. `agent_spawn` with `machine` sends the route's name to that machine, and an operator installs the route there. A launcher's definition never crosses between machines, so a parent starts only a launcher that the child's own machine defines.

```text
agent_spawn kind=claude name=worker via=example-router model=example-fast
agent_restart target=worker via=none
```

## The routes file

Routes live in `~/.config/bellwether/routes.json`, or in the file that `BELLWETHER_ROUTES` names. A route describes a launcher on the machine that reads the file, so it belongs with that machine's other settings, outside the Bellwether home. A wipe of that home leaves it in place. Edit it by hand. The home under `~/.bellwether` holds state that the daemon writes and prunes, and no person edits it.

Each machine keeps its own file, and every parent may use the routes that machine defines. Bellwether reads the route for a child there from that machine's file, so the same name can mean a different launcher on each machine.

```json
{
  "routes": {
    "example-router": {
      "launcher": ["example-router", "--yes"],
      "tierArgs": ["--model", "{tier}"],
      "tiers": ["example-deep", "example-fast"],
      "defaultTier": "example-deep",
      "key": { "env": "EXAMPLE_ROUTER_KEY" },
      "harnesses": ["claude", "pi", "codex"],
      "description": "Its requests go through the example router, which picks the provider."
    }
  }
}
```

| Field | Meaning |
| --- | --- |
| `launcher` | The argv prefix that runs in front of the harness. Required. |
| `tierArgs` | The arguments that pass the tier, placed after the launcher and before the harness name. Each `{tier}` becomes the tier. Defaults to `--model {tier}`. |
| `tiers` | Tier names the launcher accepts. When listed, Bellwether refuses any other `model` on this route. |
| `defaultTier` | The tier for a child whose spawn names none. |
| `key` | How the launcher receives a key file. `{ "env": "NAME" }` has the pane's shell read the file into that variable, and `{ "flag": "--some-flag" }` passes the file's path with that flag. A route without `key` refuses `key_file`. |
| `harnesses` | The harness kinds the launcher runs. Defaults to claude, pi and codex. |
| `harnessArgs` | Arguments a harness needs on this route, by kind, placed right after the harness name. Bellwether starts every child past the shell's functions and aliases, so a flag that a `claude` function adds arrives at no child, and the route lists such flags itself. A `--settings` here is a settings document the harness takes: it merges into the child's own file, so the harness gets one flag ([settings for a harness on a route](#settings-for-a-harness-on-a-route)). |
| `description` | One line on what a child on this route sees that a bare one does not. `bellwether doctor` prints it. |

Bellwether reserves `via none` for a bare start, so no route can take that name.

## Launching a routed child

A child on a route runs the launcher, then the tier, then the harness name and the harness's own arguments, which the launcher hands on unchanged:

```text
example-router --yes --model example-fast claude --mcp-config=… --dangerously-load-development-channels=server:bellwether
```

On a route, `model` names a tier and goes to the launcher, so Bellwether passes no `--model` to the harness. A pi child starts the same way. The launcher and the tier come first, then `pi -e <extension>`. The brief arrives as a message once the harness runs. The route's tier picks the model, so a pi child doesn't inherit a provider and model pair from its parent, and the spawn refuses `provider` on a route.

Bellwether types the launch line at the shell prompt of the tab it has just created, then waits for herdr to detect the harness in that pane and gives the agent its name.

## Launching a bare child

A bare child starts the same way, with no launcher. Its line puts the shell's `command` builtin in front of the harness:

```text
command claude --mcp-config=… --dangerously-load-development-channels=server:bellwether
```

herdr's `agent.start` would type the bare name `claude`, and a shell function or alias of that name would run in its place. With `command`, the shell finds the harness on its `PATH` and skips both. The operator's startup files can't add channels or flags to a child.

Restarting a parent session is different. That session belongs to the operator and still starts through `agent.start`. A shell function of the harness's name applies to it, just as when the operator starts it by hand.

## Settings for a harness on a route

Claude Code keeps the last `--settings` on its command line and drops every other one without saying so. A launcher that supplies a credential or model aliases through a `--settings` of its own, and a child that needs Bellwether's settings file, would each lose the other side. A child on a route gets one `--settings`, and it points at one document with both.

A route supplies that document through `harnessArgs`, in either spelling:

```json
"harnessArgs": { "claude": ["--settings", "{\"apiKeyHelper\": \"/usr/local/bin/example-token\"}"] }
```

```json
"harnessArgs": { "claude": ["--settings=/etc/example/launcher-settings.json"] }
```

Bellwether merges each document into the child's own settings file, then starts the harness with one `--settings` that points at that file. Inline JSON stays in the route. Bellwether reads a path on the machine that runs the child, so a child there merges a document that machine keeps. Both sides arrive. Objects under one key merge, a list both documents state keeps every entry of both, and a value both state comes from the route. Every key Bellwether writes is an object, so its dialog hook, its read set and the plugin it turns off always arrive. A route may supply several documents, and a later one overrides a key an earlier one states.

When a route supplies `--settings` for a harness whose launch takes no settings document, Bellwether refuses the spawn before it writes a record, because nothing would read that document. The refusal gives the route, the harness and the file.

### A launcher that supplies its own settings

The merge covers the documents a route supplies. A launcher that builds a `--settings` of its own after the harness name, without one in `harnessArgs`, builds the one document itself. It reads the harness's own settings document from that line, merges its own keys into that document, then passes one flag. A launcher that puts its document beside the harness's leaves Claude Code with two, and Claude Code keeps the last one. The child then starts, takes its brief and cannot think. Its screen shows `Please run /login · API Error: 401 Invalid API key.` Where both documents state one key, the launcher's own value overrides the other, so its credential and model aliases keep working.

## Key files

`key_file` gives a file that contains a key, such as another tenant's, and the launcher runs under that key. Only the path travels. Bellwether turns that path into an absolute one against the filesystem of the machine that runs the child, then checks that the file is there. A record keeps the path that machine found, so a child on another machine reads a file that exists there.

With an `env` key, the line reads `EXAMPLE_ROUTER_KEY="$(cat /path/to/key)" example-router …`, and the pane's shell reads the file when it runs that line. Neither a command line, a herdr request, a record nor a log ever holds the key.

`agent_list` marks the route with `(key file)`. Someone debugging routing can then tell that two children ran under different keys.

## Refusals

Each refusal happens before Bellwether writes a record or opens a tab, and names the flag to add or drop.

| Request | Refusal |
| --- | --- |
| A tier of some route, passed as `model` without `via` | names the route that has the tier, and says to add `via` |
| `via` a route, with a `model` that is not one of its tiers | names the route's tiers, and says to drop `model` or drop `via` |
| `via` a route, with no routes file at all | names the file, and says to create it with that route or pass `via none` |
| `via` a route, with a routes file that defines none | names the file, and says to add the route there or pass `via none` |
| `via` a name the routes file does not define | lists the defined routes, and offers `via none` for a bare start |
| `key_file` that does not exist or is empty | names the file |
| `key_file` without `via`, or on a route with no `key` | says to add `via`, or to add `key` to the route |
| `provider` on a route | says to drop `provider`, because the tier picks the model |
| `via` a name that the child's machine does not define | names the routes that machine does define, or the file to create there |
| `via` a route whose `harnessArgs` supply `--settings` for a harness whose launch takes no settings document | gives the route, the harness and the file |

## A route on another machine

`agent_spawn` with `machine` starts a child where `via` gives a route of that machine. The route resolves there, before Bellwether writes the child's record, and the reply says which file answered. Bellwether refuses a name that the machine does not define, and gives the routes that machine has:

```text
worker was not started: route example-router is not defined on machine hawthorne; its routes are example-plain. Add example-router to /home/op/.config/bellwether/routes.json on hawthorne, or pass via none for a bare start.
```

A child that starts bare on another machine doesn't read any routes file. A `model` that matches a tier of a route here starts the same child, whether or not its own machine has that route. Bellwether contacts that machine only when `via` gives a route.

`agent_spawn` with `resume`, `agent_restart`, `agent_move` and `agent_teleport` follow the same rule. A restart on another machine resolves the child's route there. A move and a teleport do the same at the destination, whose own file decides whether it defines the route.

## Changing route on a live child

`agent_restart` with `via` restarts a child on the same session behind another route, or bare with `via none`. `agent_spawn` with `resume` does the same for a child that has exited. Each passes the harness its resume flag, so the conversation continues: `--resume <session id>` for Claude Code and `--session <file>` for pi. Only the launcher in front of the harness changes. A restart or resume that omits `via` leaves the child on its current route, with its tier and key file, because the record keeps how Bellwether launched the child. A resume never drops a route unless it passes `via none`, and `via none` always starts the harness bare, with no launcher and none of the launcher's variables.

A pi session records its provider, so a pi child that leaves a route needs `model` and `provider` for the bare start, and the restart refuses without them.

Bellwether refuses a resume with `via` for a child that is still alive, because a resume only messages a live child and cannot change its route. Call `agent_restart` with `via` instead.

`agent_move` and `agent_teleport` ask the destination whether its own routes file defines the child's route. A destination that defines it resumes the child behind that launcher. Otherwise Bellwether refuses the carry and gives the routes that machine has. The child stays where it runs.

## Doctor

`bellwether doctor` names this machine's routes file and lists the routes it defines. Each route then gets one line. That line gives the launcher a child on the route runs under, the tiers and the default tier, and how the launcher receives a key file, followed by the route's own `description`.

The line also shows the live children on that route. A child here whose route the file no longer defines fails the check, because a restart here could not start it behind that route again. A child on another machine gets an `info` line instead, because that machine's own file answers for the route, which this file may not define at all.

```text
ok    routes: /home/op/.config/bellwether/routes.json defines example-router
info  route example-router (here): a child on route example-router runs under … there (on machine hawthorne) also runs on it, and that machine's own routes file answers for the route.
info  route example-only-there: elsewhere (on machine hawthorne) runs on it on another machine, and that machine's own routes file answers for the route.
```

## A machine older than routes on another machine

Bellwether asks another machine for a route over SSH, with `bellwether relay-route`. A Bellwether there from before that command prints its usage instead, and the refusal then gives the release that brings it. Bellwether contacts a machine only for a call that gives a route, and a bare child on another machine starts as before, so an older machine still runs every child that starts without a launcher.

## An older daemon

A daemon from before routes would ignore `via` and `key_file` and start the child bare. So when the daemon's hello does not list routes, the client refuses any call with either argument and names the release that brings them. `bellwether doctor` reports the same gap.
