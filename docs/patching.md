# Patching an agent

`agent_patch` changes an agent's metadata in one call. Name the fields you change, and an omitted field keeps its value. A field sent as `null` loses its value, where the schema allows it. The design is [agent-metadata.md](design/agent-metadata.md).

| Field | What it holds | `null` |
| -- | -- | -- |
| `depth` | a parent's answer to its child's depth request, or a freed agent's raise of its own ceiling: `levels`, with `request` and `reason` when you need them. A bare number is `levels` alone. [Depth](depth.md#depth) gives the rule | refused, because a ceiling never comes down. `levels: 0` refuses an open request |
| `knowledge` | the four parts of the paragraph a reader finds later. [knowledge.md](knowledge.md#writing-the-paragraph) gives the rules | clears the paragraph and keeps the entry |
| `watch` | `stuck_minutes` and `inactive_minutes`. [Watching a child closely](#watching-a-child-closely) gives what each means | restores both defaults. A threshold sent as `null` restores its own |

`agent` names the target, by the name you gave a child, its id or its pane. Leave it out, or give this session's own name, to patch this session itself.

| Field | This session, about itself | A parent, about its child | A parent, about a child on another machine |
| -- | -- | -- | -- |
| `depth` | refused: ask with `agent_request_depth`. A freed agent raises its own ceiling, as [A freed agent's ceiling](depth.md#a-freed-agents-ceiling) gives | allowed | allowed, over the relay link to that machine |
| `knowledge` | allowed | allowed, and the entry says the parent wrote it | refused: that machine's daemon stores the entry |
| `watch` | refused: the thresholds are your parent's record of you | allowed | allowed, because the thresholds are on the parent's record |

`agent_patch` has no `name` field yet, and it refuses `name` and any other field by name. It checks every field before it writes any, so a refused call doesn't change the record, and the refusals of one call arrive together. It then applies depth, knowledge and watch in that order. The reply opens with one line that gives the target and what each field did. A call with no field reports the target's depth, knowledge and watch, and doesn't change them.

`agent_patch` took over `agent_grant_depth`, `agent_watch` and `knowledge_write` in 0.1.36, and none of the three is in the tool list from that release. An adapter older than 0.1.36 still calls them. The daemon translates each such call into the patch and keeps the old meaning, so a threshold that an old `agent_watch` sent as `null` keeps its value. An adapter from 0.1.36 on that sends one of the three names gets a refusal that gives the field to use.
## Watching a child closely

A turn end is already an event. herdr numbers each finished turn, and `idle` follows within about five seconds, so a parent hears every turn boundary without setting anything. [One event per turn](events.md#one-event-per-turn) gives the cases. A child that stops on a dialog gives `blocked` after three seconds.

`stuck` and `inactive` cover the spells that produce none of those events. Bellwether reads both from what the child's turn records, not from its screen. A pi child's extension tells the daemon when a turn starts and ends, when a tool call starts and returns, and when the model answers. For a Claude Code child, Bellwether reads the same facts from the session's transcript, starting where its last read stopped. A spinner, an elapsed-time counter or any other redraw on the screen leaves both clocks as they were.

`stuck` fires in two cases. In the first, the child's record shows one tool call open for longer than the stuck threshold, 10 minutes unless something sets another, and the event gives the tool, the call's command and how long it has run, whatever herdr reports. Each call gets one event. The child record keeps the call's id, so a daemon that starts again reports each call once. In the second, herdr has no status for a child and its turn has been quiet for the stuck threshold. A working child outside any call is mid-turn, and its quiet reaches its parent as an `inactive` notice. `inactive` fires when a child has neither changed status nor produced anything for its inactivity threshold, 5 minutes by default. A model message, a call, a result, a new turn and a report each count. The shortest inactivity threshold is one minute, and no call switches the notice off, so a quiet child still reaches its parent.

A turn that starts resets the clock. Bellwether never counts the wait of a child that waited at its prompt, or that ended its turn to sleep on a watch until the watch woke it.

A full test tier or a build writes nothing for minutes while the screen shows the command and its elapsed time. The `inactive` event quotes the open call, with its command and how long it has run, from the child's record and not from the screen. Bellwether sends it at the earlier of the child's inactivity threshold and its stuck one, so a parent that set inactivity high hears about a long command at the point it would have heard a stall. Once the call returns, the clock starts again.

A child on another machine keeps the screen-only rule for now, because its transcript and its adapter's events stay on that machine. Codex, OpenCode, Kilo and Cline children move their clock by a step stamp their own store keeps, and their events quote no call.

`agent_spawn` and `agent_adopt` set both at the start. The `watch` field of `agent_patch` changes them on a live child and changes nothing else: the next watcher pass reads the new values, and nothing restarts.

| Call | What it sets |
| -- | -- |
| `agent_spawn` | `stuck_minutes` and `inactive_minutes` for the child it starts |
| `agent_adopt` | `stuck_minutes` and `inactive_minutes` for the child it takes on |
| `agent_patch` with `watch` | either threshold, on a child that already runs. A threshold sent as `null` goes back to its default, and `watch: null` restores both |

The child record keeps both. `agent_list` names each child whose thresholds differ from the defaults, and a daemon that starts again keeps them. On a child that has exited, the patch records the values for when it runs again.

Lower a threshold on one child when you need that child's quiet turns to reach you sooner, and leave the others at the default. Set a low threshold and you promise to wake for it. With a dozen children at a tight value, each quiet spell produces a message, and the child that matters arrives among eleven others. Watch one child closely. Watch every child closely, and no child stands out.
