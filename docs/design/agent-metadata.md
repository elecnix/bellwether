# One tool patches an agent's metadata

A session's record has attributes that a caller changes on purpose, and each attribute has had a tool of its own. So an agent reading its tool list had to work out which verb applied to which attribute of one record. The operator asked for one verb that patches an agent's metadata, and for the same call to let a session write its own description.

This page chooses that verb and gives its schema. It also sets out which actor may write which field, and describes how the three tools retire. Issue [#593](https://github.com/elecnix/bellwether/issues/593) carries the request in the operator's words.

The work behind each field does not move. A patch calls the action that the existing tool calls, with the same arguments and the same rule check, and it writes only fields that the record already has.

## Terms

- **Field.** One attribute that a patch writes: `depth`, `knowledge` or `watch`.
- **Target.** The session that a patch is about, which is a child of the caller or the caller itself.
- **Actor.** The party that patches, which is either the target session or the target's parent. Bellwether finds the actor from the caller's identity and the records it reads, never from an environment variable.
- **Omitted.** The field is absent from the call, so the record has what it had before.
- **Cleared.** The field is present as JSON `null`, so the record loses its value.
- **Replaced name.** One of the three tool names that `agent_patch` took over: `agent_grant_depth`, `agent_watch` and `knowledge_write`. None is in the tool list from 0.1.36, and the daemon translates a call to one from an older adapter.

## The verb

`agent_patch`.

PATCH is the HTTP verb for a call that lists the fields it changes and leaves the rest. The tool follows that rule, and the name states the rule before a caller opens the schema. The inbox tools in your-attention use the same word, as `card_patch`, so the operator and the agents on this fleet read it in one sense.

`agent_update` reads as a replacement of the whole agent: a caller would expect the fields it left out to reset, which is the opposite of the rule below. `agent_set` describes one assignment, and this tool takes several. `agent_metadata` describes a resource, and the tools in this set use verbs.

## Partial edits

An omitted field keeps its value, and a cleared field loses it. The schema states which fields accept a clear, so a caller never reads a paragraph to learn it.

| Field | Accepts `null` | What a clear does |
|---|---|---|
| `depth` | no | The client's schema check refuses it. The daemon refuses it again, in words. |
| `knowledge` | yes | Removes the paragraph and its author. The entry keeps the rest of itself, so a search still finds the agent and sorts it below each agent that wrote a paragraph. |
| `watch` | yes | Restores both thresholds to their defaults: 10 minutes stuck, 5 minutes inactive. |
| `watch.stuck_minutes` | yes | Restores that default, and the other threshold keeps its value. |
| `watch.inactive_minutes` | yes | The same for the inactivity threshold. |

`depth` refuses a clear for a reason that belongs in the schema, where a caller meets it before the refusal. A ceiling runs in one direction, so a grant writes a higher value and `settle` in `src/core/depth.ts` never writes a lower one. The record itself never lowers `maxDepth`. A tool that could lower the ceiling would be a second writer under the opposite rule. To refuse a request, a parent sends `levels: 0`, which answers an open depth request and leaves the ceiling alone.

A `knowledge` field has all four parts, or none. Those parts join into one paragraph, and the 600-character cap applies to the join, so a patch that changed one part would have to check a paragraph it did not write. Send all four, as `knowledge_write` asks.

`watch` and `depth` are about a child. When the target is the calling session and the call includes either field, Bellwether refuses it, and the next section gives the sentences.

## Who may patch what

Bellwether finds the target as `resolve` in `src/integrations/tools.ts` finds a child for every other call, by the handle that the caller gave the child, or by its id or pane, or by the name that the child's harness reported.

From that lookup, the actor follows. The caller is either that child's parent or the child itself, and the table below gives what each of them may write.

A target that gives the caller's own name, id or pane patches the caller itself. The patch compares the target against the caller's record, which `childOfCaller` in `src/core/report.ts` finds, before it looks among the children.

| Field | This session, about itself | A parent, about its child | A parent, about a child on another machine |
|---|---|---|---|
| `depth` | refused (A) | allowed | allowed, over the relay (B) |
| `knowledge` | allowed | allowed | refused (C) |
| `watch` | refused (D) | allowed | allowed, because the thresholds are on the parent's record |
| `name` | refused (E) | refused (E) | refused (E) |

Any other session fails to match the target in its own registry. It gets the reply that every other tool gives: `No child of this session matches "X". Call agent_list to see them.` A name that belongs to an agent this session freed gives the freed notice instead. That notice points at `peer_send`, because a patch goes to a session, and a freed agent answers to nobody.

Each refusal gives the field and the actor:

**(A)**
```text
Field depth, from this session about itself: refused. A ceiling is a parent's grant to a child, and no session with a parent raises its own. Ask with agent_request_depth, naming the work that needs the levels, and your parent answers with agent_patch on you. Nothing changed.
```

**(B)** Issue [#610](https://github.com/elecnix/bellwether/issues/610) sends a grant of depth to a child on another machine over the relay, so this case refuses only a machine whose release predates the `relay-depth` request:
```text
Field depth, about reviewer on machine child-box: refused, because machine child-box runs bellwether 0.1.35, which does not serve relay-depth: that takes the relay-depth request, which came with bellwether 0.1.36. Update @elecnix/bellwether on machine child-box.
```

**(C)**
```text
Field knowledge, about reviewer on machine child-box: refused. That machine's daemon stores the entry, because only it knows the session id there, so its own session writes the paragraph with agent_patch. Nothing changed.
```

**(D)**
```text
Field watch, from this session about itself: refused. The watcher reads the thresholds from your parent's record of you, so only that parent writes them, and a value written here would change what it reads. Nothing changed.
```

**(E)**
```text
agent_patch has no name field yet. A session's display name comes from its own harness, and docs/design/rename-propagation.md gives the one writer of it. The handle a parent gave a child never changes, because agent_send, agent_stop and the parent's tree address the child by it. Nothing changed.
```

A `depth: null` arrives at the daemon only from a client that checks no schema. That call gets:

```text
Field depth takes an object and not null: a ceiling never comes down, and levels 0 answers an open request by refusing it. Nothing changed.
```

A field outside the three gets:

```text
agent_patch patches depth, knowledge and watch. It has no field colour, and nothing changed.
```

`watch` is the one field whose target may run elsewhere. `agent_watch` writes the thresholds on the parent's record today, and `limitsFor` in `src/core/classifier.ts` reads that record on the watcher's next pass.

The parent's watcher applies the thresholds whatever machine the child runs on, so the patch calls `changeWatch` with the same record and a far child behaves as a local one does.

The patch consults the authority table about the field that has an act there: `requireAuthority(child, 'watch')`, as `watch_add` does. Depth and knowledge have no act in `DECISIONS` in `src/core/authority.ts`, and this release adds none, because a new act is a model change and this page describes a change to the tool set.

## The schema

This is the tool as an agent reads it. Each field is optional, so a call with an empty object reports the target's metadata and leaves the record as it was.

```json
{
  "type": "object",
  "properties": {
    "agent": {
      "type": "string",
      "description": "The child to patch: the name you gave it, its id or its pane. Omit it to patch this session's own metadata, which is how a session writes its own knowledge paragraph."
    },
    "depth": {
      "type": "object",
      "description": "The child's depth ceiling, as a parent's grant: levels above the child's own depth, or 0 to refuse an open request. A patch that gives this field without agent is refused, because a ceiling is a parent's grant to its child. This field takes no null: a ceiling never comes down. A grant past the caller's own ceiling goes on to the caller's parent, and takes effect when that parent grants.",
      "properties": {
        "levels": { "type": "integer", "minimum": 0, "description": "How many generations below the child to allow: 1 lets it spawn children, 2 lets those spawn too. 0 refuses the open request." },
        "request": { "type": "string", "description": "The depth request id that the child's report gave. Defaults to the child's newest open request." },
        "reason": { "type": "string", "description": "Why, for the record, when you grant without a request. Defaults to the child's own reason." }
      },
      "required": ["levels"],
      "additionalProperties": false
    },
    "knowledge": {
      "type": ["object", "null"],
      "description": "The paragraph a reader finds months after this session has gone, in four parts that Bellwether joins into one of at most 600 characters. Omit it to keep the paragraph you have. Send null to clear it. When you send it, send all four parts, because the four join into one paragraph and Bellwether checks the whole of it.",
      "properties": {
        "worked_on": { "type": "string", "description": "What the session worked on, in one clause, such as \"the relay between two machines\"." },
        "can_answer": { "type": "string", "description": "What it can tell a reader without reading the tree now, such as \"why a link waits for a drain\"." },
        "would_reread": { "type": "string", "description": "What it would read again before answering, such as \"src/daemon/relay-links.ts\", or why no reading is needed." },
        "do_not_resume": { "type": "string", "description": "When a reader should skip it, such as \"for a change to the CLI\". Required, because it is the cheapest thing for a reader to learn." }
      },
      "required": ["worked_on", "can_answer", "would_reread", "do_not_resume"],
      "additionalProperties": false
    },
    "watch": {
      "type": ["object", "null"],
      "description": "How closely Bellwether watches a child, with no restart: the stuck threshold and the inactivity threshold. A patch that gives this field without agent is refused, because the watcher reads them from your parent's record of you. Send null to restore both defaults.",
      "properties": {
        "stuck_minutes": { "type": ["number", "null"], "description": "How long the child may be quiet in the middle of a turn before you are told it is stuck. Floor of 1 s, and it cannot be switched off. Omit it to keep the threshold the child has. Send null to restore the default of 10 minutes." },
        "inactive_minutes": { "type": ["number", "null"], "description": "How long the child may show no activity of any kind, blocked included, before you are told. Clamped between 1 and 1440 minutes, and it cannot be switched off. Omit it to keep the threshold the child has. Send null to restore the default of 5 minutes." }
      },
      "additionalProperties": false
    }
  },
  "additionalProperties": false
}
```

The type of each field states the clear rule, so a description does not have to. `depth` takes an object, and `null` is not a value that type accepts. `knowledge` and `watch` take an object or `null`, and each threshold inside `watch` takes a number or `null`, so one threshold can clear while the other keeps its value.

Both adapters pass this schema through unchanged, as `parameters` for a pi tool and as `inputSchema` for a Claude Code tool, and neither one validates a call against it. The daemon applies the rule to the arguments it receives. So the schema tells a caller what the daemon will do, and the daemon obeys the schema whatever the client checked. Each rule appears in the description that the model reads, in the same words that the refusal uses.

## Knowledge keeps its rules

A patched `knowledge` field takes the same road as `knowledge_write`, so a paragraph is the same paragraph whichever tool wrote it.

1. `knowledgeParts` in `src/core/knowledge-write.ts` reads the four arguments, and a missing part becomes the empty string.
2. `checkKnowledgeShape` in `src/core/knowledge-shape.ts` runs each rule and returns all the findings at once. A part that reads as a status report draws a refusal, and so does a credential, in the rule set's own words. The write stops there.
3. `shapeKnowledge` joins the parts and marks `writtenBy` as `agent` or `parent`. It also writes the rule count from `KNOWLEDGE_RULES`, and the store keeps the description.

`KNOWLEDGE_RULES` keeps its value, because the rules do not change: this release adds a tool and no rule. A paragraph written through `agent_patch` looks the same to `bellwether knowledge check`, to a search, and to a resume, as one written through `knowledge_write`.

The author comes from the actor, and no argument sets it. A patch with no `agent` writes `writtenBy: agent`. A patch by a parent writes `writtenBy: parent`, with the parent's address in `writtenFor`, which is what `writeChildKnowledge` does today. A patch cannot claim the other one.

## A name is not a field yet

`agent_patch` has no `name`, and the reason is the question that [#593](https://github.com/elecnix/bellwether/issues/593) asks. A name here would be a third writer of a string that two parties already write wrongly.

[docs/design/rename-propagation.md](rename-propagation.md) answers it. The readable name comes from the harness's session name, because nothing else sees a rename. Its adapter reports that name through `session_name`, and `parentNamed` in `src/core/placement.ts` writes it onto the record, in a new `title` field. A write of herdr's agent name and tab label happens only after the ownership proof: herdr reports the caller's own session in that pane. That work is follow-up 1 of that page and has not merged, so `ChildRecord` and `ParentRecord` have no `title` yet.

A field here would have to write the pane's names itself, and the record with them. That is the third path which that design exists to prevent, and it would be wrong about which name it wrote. `ChildRecord.name` is the handle, the address that a parent's tool calls and its own tree use, and no rename changes it. The display name is a different string.

The harness sets that string.

Once follow-up 1 merges, `name` can join this tool only as a caller of that one writer. Its adapter sends the display name, the daemon writes `title` through `parentNamed`, and the ownership proof comes with it. A parent that renames a child gets a refusal then too, because the child's display name comes from the child's harness. That change arrives as an argument on `agent_patch`, behind its own `FEATURES` entry, and it writes nothing that this page defines.

## The call

The patch finds the target, then the actor, then each field's arguments. It checks each field before it writes any of them:

- `depth` goes through a new pure `depthRefusal` in `src/core/depth.ts`. That function reports whether a grant takes effect on this session or goes up the tree. It also reports a refusal, with the sentence that `grantDepth` already writes. `grantDepth` calls the same function, so the check and the grant cannot disagree.
- `knowledge` goes through `checkKnowledgeShape`, which only reads.
- `watch` goes through `resolveStuckMs`, `resolveInactiveMs` and `minutesArg`. Those three refuse a value that is not a finite number of minutes and clamp a value that falls outside its bounds, and each clamped bound produces the note that `changeWatch` writes today.

A refusal at that stage leaves the record as it was and throws once, with the findings from each field, as `KnowledgeRefused` already does for the four parts.

Then the patch applies the fields in the order of the schema: `depth`, `knowledge`, `watch`. Depth goes first, because its answer may come from a session above the caller and a waiting child hears it from `tellChild`. Knowledge follows, and watch comes last, so a slow write never delays the grant that the child is waiting for.

The reply opens with one line that gives the target and each field's outcome, and then each action's own sentence. A field that took effect says what it now has. When a later write fails, the reply gives the fields that took effect. A patch cannot write two fields in one transaction without splitting the actions that this design reuses, so a store failure between them appears in the reply rather than behind it.

A call with an empty object reports the target's metadata and leaves the record as it was:

```text
reviewer (child blw-7f3a) has:
depth: ceiling 3, at depth 1, last raised by orchestrator at 2026-12-02T15:02:11.004Z (request dq-1a2b3c): the depth the review needs
knowledge: written by its parent at 2026-12-01T22:14:07.512Z, four parts, 412 characters
watch: stuck after 10 min, inactive after 5 min, both at the default, and the record gives no actor for them
```

An old `agent_watch child=NAME` call with no threshold gets the watch line of this read, because that call reported the thresholds and left them alone.

## Migration

`agent_patch` arrives in 0.1.36. In the same release `agent_grant_depth`, `agent_watch` and `knowledge_write` leave the tool list, so a session that starts on 0.1.36 sees `agent_patch` and none of the three.

**Older adapters.** The daemon already serves adapters older than itself, and an adapter older than 0.1.36 still calls the three names. The daemon translates such a call at its boundary, before `runBellwetherTool` runs it: `translateCall` in `src/core/agent-patch.ts` reads the adapter's version from its hello and maps the old arguments onto a field. `agent_watch child=kid stuck_minutes=2` becomes `agent=kid watch={stuck_minutes: 2}`, and `knowledge_write worked_on=… child=kid` becomes `agent=kid knowledge={…}`. The call keeps its old meaning, so an `agent_watch` threshold sent as `null` keeps its value there, as it did before. The rule has no date on it: it holds for as long as the daemon serves that adapter at all.

An adapter from 0.1.36 on that sends one of the three names gets a refusal that names `agent_patch` and the field to use, and nothing changes.

**A `FEATURES` entry.** `src/daemon/features.ts` gains `agent_patch`, kind `tool`, protocol 6, version 0.1.36. `servedTools` builds a session's tool list from that table, so a session on a new daemon gains the tool in its hello with no adapter change, and that entry is what makes the daemon serve the tool at all. `fallbackTools` in `src/integrations/tools.ts` reads the same table, so without the entry an adapter from this install that talks to an older daemon would offer a tool that the daemon refuses as unknown. The entries of the three old names stay, because each still records the release that brought it, and an older daemon still serves them.

**No protocol bump.** A tool call is a `tool` request that the daemon already parses, and its arguments are a JSON object inside that frame. A daemon without the tool replies `unknown_tool`, so the client gives that refusal a name from the table.

A new name is additive, so `PROTOCOL_HISTORY` in `src/daemon/protocol.ts` gets nothing, `DAEMON_PROTOCOL` stays at 6, and no machine hands its daemon over for this.

**The window.** The daemon sends the tool list, so the answer depends on the daemon and not on the adapter's version. A session on an older daemon never sees `agent_patch`, because that daemon's hello has no such feature and `fallbackTools` drops it, and it keeps the three names that daemon serves. A session on a newer daemon sees `agent_patch` and none of the three, even when its adapter process started under an older install, because the daemon sends the list in its hello.

- pi cannot unregister a tool. `register` in `src/integrations/pi/extension.ts` skips a name that it already registered, so a pi session that started before the hand-over keeps `agent_watch` in its list until that session restarts. Its adapter is older than 0.1.36, so the daemon translates the call.
- Claude Code replaces its list. The server declares `listChanged` and answers `tools/list` from the daemon, so a removed name leaves the list at the next connection.

**The brief line.** `KNOWLEDGE_BRIEF_LINE` in `src/core/knowledge.ts` is one line of every spawn brief, and it tells an agent which tool to call before it reports done. From 0.1.36 it gives `agent_patch` with the `knowledge` field, because the daemon that composes a brief is the daemon that serves the tool: `spawn.ts` runs inside it, so the line and the tool list come from one install.

**One behaviour change for the release note.** A JSON `null` on `agent_watch` meant "keep that threshold", because `minutesArg` read `null` as absent. On `agent_patch` it means "restore the default". The translated `agent_watch` call of an older adapter keeps the old reading.

## What this changes

This is one bounded change, and it reuses the actions behind the three tools:

- `src/core/agent-patch.ts` reads a call's fields and translates an older adapter's call. It also holds the refusal sentences.
- `src/integrations/tools.ts`: one tool definition and one `patchAgent` function, in place of the three definitions and their routes.
- `src/daemon/server.ts`: one line at the call boundary, which translates an older adapter's call to one of the three names.
- `src/core/depth.ts`: `depthRefusal`, a pure function that `grantDepth` also calls.
- `src/core/watch.ts`: `changeWatch` gains a clear, because the record already drops a threshold when the value is undefined.
- `src/core/knowledge-write.ts`: a `null` paragraph clears the description and keeps the entry.
- `src/daemon/features.ts`: one entry.
- `release-notes/0.1.36/agent-patch.md`: one note, which gives the `null` change and the three names that left.
- `docs/tools.md` for the tool table and the sections, and `docs/knowledge.md` for the paragraph.
- `src/core/knowledge.ts`: the brief line.
- Tests. The tool-name list in `test/integration/claude-channel.test.ts` changes. The feature list in `test/unit/features.test.ts` and the handover strings in `test/unit/handover.test.ts` change with it. `test/integration/agent-patch.test.ts` covers the table of actors against fields, the clear rules, the refusal of an old name and its translation for an older adapter. `test/integration/knowledge-write.test.ts` sends an old `knowledge_write` through a real daemon from an adapter that reports 0.1.24.

The patch writes only fields that the record already has, and it sends only the request type that already exists. Each of the three fields keeps the writer it has. A clear writes a field that the record already treats as absent, which `KnowledgeEntry.description` shows, and which the two watch thresholds show as well. So `model/` gets nothing: the patch interleaves no transition that the three actions do not already interleave, and each write is the call that the existing tool makes.

The wire stays as it is. The frame and the request types are the ones that exist, so this change costs a release, and every machine keeps the daemon it runs.

## Scope

The design merged before the build, as this page and one line in the site's withheld list. The build is one pull request, which adds the tool and takes the three names out of the list in the same release.

## Alternatives rejected

- **Keep the three tools and add a fourth.** That state is what the operator asked to leave. An agent still chooses between four verbs for one record, and `knowledge_write` still has a name that suggests only an agent writes about itself. The operator's request covers the other direction as well, where a parent writes its child's paragraph.
- **`agent_update`.** It reads as a replacement. A caller expects the fields it omitted to reset, and the schema then contradicts the name on its first line.
- **Flat arguments.** `levels`, `stuck_minutes` and the four parts in one object, each at the top level, keeps the argument names that the old tools use, and this page rejects it. A flat call cannot say which field a value belongs to, so the schema cannot make an omitted field differ from a cleared one, and a caller can send `levels` with no field that accepts it.
- **A clear for each field.** The record gives a cleared ceiling no meaning. A grant raises the ceiling. The record never lowers it.
- **One `metadata` object argument.** `agent_patch metadata={"depth": …}` moves the schema into a string, where a provider's tool schema cannot describe it, and a model then writes JSON inside JSON.
- **Free prose for `knowledge`.** A paragraph from outside the rule set does not answer the 600-character cap or the status-report refusal or the credential refusal, and `bellwether knowledge check` would then check a copy of a rule that the write path skipped.
- **A `field` argument.** `agent_patch field=depth levels=2` keeps one verb and gives up the schema, because each argument belongs to each field and the description has to explain which ones apply.
- **Keeping the three names as aliases for a release.** A session that starts on 0.1.36 would still choose among four verbs for one record. The daemon's own rule, that it serves adapters older than itself, already covers each session that still has the old names, so the aliases would cover no caller that the translation misses.
- **A protocol bump.** A new tool name is additive, and no older peer reads it wrongly. The bump would cost a daemon hand-over on every machine for a change that running sessions never see.
