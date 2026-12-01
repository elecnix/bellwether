# A session's names

A session's name shows up in more places than any other fact about it. herdr writes it on a tab and in the pane title. Bellwether writes it in `agent_list`, in `doctor`, in the outbox a parent reads, in the topology an observer reads, and in the knowledge entry a search returns. Its harness writes it in the prompt and in the footer.

On 2026-12-01 one session showed these values at once:

| Place | Value |
|---|---|
| the herdr tab label, set when the spawn made the tab | `drop-intercom-mac` |
| the herdr pane title, drawn from pi's session name | `π - ancient-panda-80: design the rename` |
| the Bellwether child record, and the sender line of its `parent_report` | `drop-intercom-mac` |

The session then renamed itself. Only the pane title followed. The other two kept the spawn's name.

Each writer handles a different fact.

- pi writes the pane title, because pi composes its session name and sets the terminal title from it. `/name` and `session_rename` change it at once.
- herdr writes the tab label when a tab opens, and nothing writes it again until a caller runs `tab rename`.
- Bellwether writes the child record from what herdr reports about the pane, and from what the session's adapter sends at its hello. The adapter sends the identity alone, so a rename sends the same string again and the record stays as it was.

## Terms

An **identity** is the name pi generates for a session, such as `ancient-panda-80`, kept in `PI_AGENT_NAME` and in the session file. It stands for the life of a session, and a commit trailer and a signature show it. `pi-agent-name` generates it.

The **display name** is what a person sees as the session title at a moment: `ancient-panda-80`, then `ancient-panda-80: design the rename`. The harness sets it as the session name, so `/name` and `session_rename` change it. herdr draws the pane title from it.

A **handle** is the name a parent gives a child at a spawn, such as `drop-intercom-mac`, and it is an address that `agent_send child=…`, `agent_stop child=…`, the parent's tree and the sender line of a report all use. The child record keeps it as `ChildRecord.name`, and a spawn or a resume writes it once. A rename never changes it, because a parent that renamed a task would break the calls it made by name, and the tree it reads.

Herdr's **agent name** is the `name` field on its agent record, which `herdr agent get NAME` and `herdr-spawn.sh send --agent NAME` resolve. herdr takes a lowercase letter first, then lowercase letters, digits, `-` and `_`, to 32 characters, so a rendering of a display name must fit those limits.

A **tab label** is the `label` on a herdr tab, which herdr also calls the custom name. `tab create --label` sets it, and `tab rename` replaces it. herdr 0.9.5 refuses an empty label, so a caller can replace a tab label but cannot remove it.

A pane has a label of its own. `pane.rename` sets it and can clear it, and herdr shows it in place of the terminal title until a caller clears it.

Finally, a **rendering** is a value derived from a name by a rule, to fit the limits of a place that shows it.

## The authoritative name

The readable name comes from the harness's session name, because nothing else observes the rename. It is an act of the session: the model calls `session_rename`, or a person calls `/name`. pi then sets the terminal title, and a person reads that title on the pane.

herdr and Bellwether both miss the act. pi writes its session name, and herdr records what it receives as the pane's `terminal_title`. The tab label, the pane label and the agent name are herdr's own, and a rename of the session touches none of them. herdr pushes a `tab_renamed` event and a `pane_updated` event, and Bellwether subscribes to neither. The watcher reads a name from the agent's `name` field (`agentNameOf` in `src/core/transcript.ts`), and a pi pane has none until something calls `agent.rename`. So the record keeps the older name until a party writes the newer one.

Other names answer other questions, and each keeps its own author:

- The identity answers who wrote a commit. It must not follow a task slug, or one session would show a different identity in each day's history.
- The handle answers which child the parent means. A parent that renamed a task would break its own calls by name.

A record with one string for the three answers loses two of them.

| Place | It shows | Writer |
|---|---|---|
| the harness's session name | the display name | the session, through its harness |
| the terminal title and herdr's pane title | the display name | the harness, from the session name |
| the herdr agent name | the rendering of the display name, or the handle while the session has none | the session's own process |
| the herdr tab label | the same rendering | the same writer |
| `ChildRecord.name` | the handle | a spawn or a resume, once |
| `ChildRecord.agentName` | the identity, or the name herdr gives the agent | the session's adapter, or the watcher |
| a new `ChildRecord.title` and `ParentRecord.title` | the display name | the session's adapter, through the daemon |
| `KnowledgeEntry.names` | each name the agent went by | the daemon, as it learns each one |
| the sender line of `parent_report` | the handle, with the display name beside it when they differ | the daemon, from the record |

## Who writes which name

A pane's name belongs to the session in that pane, and a writer proves that the pane belongs to its session before it writes.

Bellwether already checks that proof when it adopts a session (`src/core/adopted-session.ts`, `src/core/pane-claims.ts`). An adapter says hello for pane `P` with session `S`, or a later call gives both. herdr, on that pane's machine, reports `S` as the session in `P`. A subagent inherits `HERDR_PANE_ID`, `HERDR_TAB_ID` and the `BELLWETHER_*` variables from its parent, and it fails the second fact: it runs its own session, and the pane reports the parent's.

In the dotfiles, `herdr-tab-name` applies the same rule another way, comparing the pane's foreground pid with its own. Bellwether keeps the pane-and-session proof, because it asks nothing of the pane's process table and the daemon already reads it.

An inherited environment variable never proves ownership. That was the whole of the defect on 2026-12-01, where a subagent renamed its parent's tab because the extension trusted `HERDR_PANE_ID`.

| Act | Who does it | What refuses it |
|---|---|---|
| rename itself | the session, through its harness | another party hears no rename, so none can perform one |
| generate an identity | the machine's naming extension, once, before the session has a name of its own | a second identity for one session splits its attribution |
| rename a child's handle | the handle keeps the spawn value for the life of the child | the handle is the parent's address for the child |
| write a live session's agent name and tab label | the session's own process, after the proof above, or nobody when herdr derives them | another session in that pane fails the proof |
| write the agent name of a session that has none yet | Bellwether, at a spawn it created, and only while herdr has no name for the pane | a second write after the harness has given the session its own name overwrites what that party chose |
| write `title` and a knowledge name | the daemon, through the owner module of that field | the field-owner gates in `test/unit/` |
| write a peer's pane or a parent's | never | the pane belongs to another session |

An adopted session gets the same treatment. Its own process writes herdr's names when it has a renderer, and the record takes the display name in the same way. Bellwether types nothing into that pane, and an adopted session's dialogs stay its own.

## The rename path

A rename changes the record, the knowledge entry, the agent name and the tab label. The first two belong to Bellwether.

### The session's call

The adapter reports the session's name through one daemon call, `session_name`. `src/integrations/tools.ts` answers it by writing the session's record (`parentNamed` in `src/core/placement.ts`). The call also sends the display name, under `title`:

```text
session_name { name: "ancient-panda-80", title: "ancient-panda-80: design the rename" }
```

The identity stays in `name`. A daemon that predates this change reads that argument into `agentName`, so the identity is the only value such a daemon understands, and a newer adapter sends `title` only to a daemon whose hello declares the feature (`src/daemon/features.ts`). Against an older daemon the adapter sends the identity alone, and the record reads as it does today. A session whose harness gives it no identity sends `title` alone.

A child renames itself the way it does now: the harness sets the name, and the adapter sends it to the daemon. From now on the value is the display name, and the record shows what the session calls itself wherever a reader takes it.

After a reconnect the adapter re-sends the display name it last saw, through the same call. That heals a rename the daemon missed, and the hello stays as it is.

### Bellwether's part

Its owner module writes these for one call:

1. `ParentRecord.agentName` keeps the identity, as today, and a new `ParentRecord.title` takes the display name.
2. A child record under the session's parent takes `title`. The daemon finds it by the caller's pane and session, as `src/core/report.ts` finds a caller, and never by an environment variable.
3. `KnowledgeEntry.names` gains the display name once, newest first.
4. An observer sees a name change, so a viewer need not wait for the session's next status.

A live pane's herdr name belongs to another writer. It writes the placeholder at a spawn, before any harness has a name, and it records what it hears afterwards.

### The writer for herdr's two names

A daemon that wrote a live pane's names would conflict with the extension that writes them today, and a pi session with no Bellwether adapter would lose its renderer. Route A and Route B answer the question.

Whichever party writes the names, it derives them with one pure function. The function lowercases the title, and it replaces each run of characters herdr refuses with one `-`. A leading or trailing separator goes, and the result stops at 32 characters. `agent rename PANE RENDERED` goes first, then `tab rename TAB RENDERED`, so a tab always shows a name that herdr can resolve. `herdrName` in the dotfiles extension is that function today, and its copy in another writer must state the same rule, or the two places disagree again.

**Route A: the session's extension writes.** The session's own process keeps the job. For pi that process is `herdr-tab-name`, which writes both names after its ownership proof, comparing the pane's foreground pid with its own. A pi session gets this with or without Bellwether, and each party works on its own. Claude Code has no renderer, because Claude Code keeps its session unnamed.

**Route B: herdr writes from the terminal title.** herdr already receives the terminal title, which the harness sets from the session name (`terminal_title` and `terminal_title_stripped` in its agent entry). A herdr that derived a tab label from that title would remove the need for the extension and the daemon call. It would also work for each harness that sets a title, which a pi-only extension cannot do.

Route B is the better route, and it belongs to herdr.

One thing is missing: a tab label that herdr can clear, as `pane.rename` already clears a pane label. A person who pins a label with `tab rename` must keep it. An unpinned label must fall back to the terminal title. So herdr would keep a derived label and a pin, beside the label a caller asked for. Until herdr draws that distinction, Route A supplies the label.

A derive from the terminal title also drops the harness's own decoration, because `π - ` and the colon fall outside herdr's charset and the sanitising turns them into the separator or drops them at the front.

This page does not patch herdr. Its follow-up appears under [Follow-ups](#follow-ups).

### One side missing

The record is the party of record. A renderer does not roll it back.

- **The tab refuses, or herdr does not answer.** The writer makes the agent call, then the tab call, and it reports the call that failed and its reason. The records keep the title. The tab keeps its older label, and the next rename, restart or resume tries again. `doctor` prints one `name:` line for a live child whose tab label differs from the rendering of its title.
- **The daemon does not answer.** The pane title still changes, because the harness writes it without asking. The adapter sends the display name at its next connection, through the same call, and the record takes it then. An older name would be wrong, so the daemon sends the current one alone.
- **The child runs on another machine.** The daemon on that machine keeps the pane's record, and the writer there renders the names. The parent's record takes the title through the relay, as it takes a report, so a parent gives a far child the same name it gives a local one. That addition merges with its `FEATURES` entry.

## The knowledge entry

An entry keeps a history of names, newest first, in `KnowledgeEntry.names`, through `rememberName` in `src/core/knowledge.ts`. Adding a rename costs one string, and it rewrites nothing, so a search by an older name still finds the agent. Search results show the newest name.

Each kind of name goes into the same list. `learnChild` records the handle at a spawn or an adoption. The adapter or herdr supplies the identity, and the display name arrives with each rename.

The list grows when an agent takes a new name. A rename that repeats one leaves the list as it was, and a name the list already knows moves to the front. A reader who looks for `drop-intercom-mac` finds the agent that now calls itself `ancient-panda-80: design the rename`.

A rename leaves the description, the card and the lineage stages alone. Those describe what the agent did, and a task slug says nothing about that.

## A session with two names

`pi -n <label>` sets a session name at the command line while `pi-agent-name` generates an identity at `session_start`. Today the identity replaces the label: `agent-name/index.ts` calls `pi.setSessionName(agentName)` on every start. It goes before the first turn, and every place that shows a name then shows the generated identity.

The label is the name to show, because a person chose it. A generated identity fills a gap for a session that nobody named, and a fallback must not replace a choice.

- **A generated name fills an empty name.** `pi-agent-name` generates the identity, and it sets the session name only when the session has none. With a label, the session keeps the label, and the identity stays for attribution: `PI_AGENT_NAME`, the footer, the commit trailer and the knowledge entry.
- **`session_rename` composes around the current name.** With a label, the tool renames the task part of the label. Without one, it composes `<identity>: <task>`, which is what it does today.
- **An unattended session publishes nothing.** A `pi -p` run in a pane of its own, or a subagent in its parent's pane, generates an identity for attribution, while the tab keeps whatever it had. The ownership proof refuses a session that the pane does not report.

The session that generated `lucid-okapi-50` and would have published it had it opened a tab is this case. With a label it shows the label. Without a label the generated identity is the name, which is the ordinary case for a session a person started and left unnamed.

## Follow-ups

Each follow-up merges on its own, and this order matters.

1. **bellwether: record the display name.** A field named `title` on `ParentRecord` and on `ChildRecord`, owned by `src/core/placement.ts` with a transition and a gate case. `session_name` sends `title` behind a `FEATURES` entry, the adapter re-sends its current name after a reconnect, and the knowledge entry remembers that name. The topology reports it beside `agentName` (`src/core/topology.ts`), and the sender line of a report shows the handle with the display name beside it (`src/core/report.ts`). A field on a record is a mutation, so this merges with the model change it needs, and the field-owner scan covers it.
2. **pi-agent-name: a generated name fills an empty name.** `session_start` sets the session name only when the session has none, and `session_rename` composes around the current name. That work is `agent-name/session-name.ts` plus the start handler in `agent-name/index.ts`.
3. **herdr: a derived tab label.** A tab label that herdr derives from the terminal title, and a label that `tab rename` can clear, as `pane.rename` clears a pane label. A derive must leave a person's pin alone. An event for the derive would let a reader hear it without polling, and herdr already pushes `tab_renamed`. This one belongs to herdr, and no part of it merges here.
4. **dotfiles: the extension under Route A.** The extension keeps the job and must stop filtering the display name through the identity, as Bellwether's `ownAgentName` does today. Once herdr carries Route B, the extension retires, and its pid proof goes with it.

A session whose harness has no title, such as Claude Code, keeps the handle on its tab until Route B. Its adapter gives it a name in the fleet view when follow-up 1 merges.

## Scope

The change in this repository is this page and one line in the site's withheld list, because the fix is not a change to one or two files here.

- Two of the three places belong to another application. herdr writes the tab label and draws the pane title, and `pi-agent-name` decides whether a generated identity may replace a label. One rename changes three places, and two of them lie outside this repository, so no test here can check the whole path.
- Keeping the three names apart needs a new record field. Folding the display name into `agentName` would lose the identity that a commit trailer and a signature show. `name` with the display name would break every call a parent makes by handle. A new field is a mutation, so it merges with a model change, a verdict row and the placement gate.
- The writer of herdr's two names is a decision about another repository. A daemon write would conflict with the extension, and a pi session with no adapter would lose its renderer. This page answers it, and herdr and dotfiles each have a part of the work.

The diff adds a page and changes nothing else, so the model files stay as they are, and the pull request takes `release-note: none`.

## Alternatives rejected

- **The child record as the source.** It records what a parent sent, and herdr says nothing about the session's rename. A record that chose the name would keep the spawn name for each child, and the tab would need a writer with no pane of its own.
- **The tab label as the source.** herdr refuses a colon, a space and anything past 32 characters, so a label cannot show a display name. It is a rendering, and a rendering that chose would cut each task slug to 32 characters for the record too.
- **One field for the three names.** `agentName` with the display name would lose the identity after the first rename. A commit trailer, a signature and `herdr agent get` all use that identity. `name` with the display name would break `agent_send child=<handle>` and the parent's tree.
- **The daemon writing each pane's name.** It would conflict with the extension for a pi pane. A pi session with no Bellwether adapter would lose its renderer, because the tab would then have no writer. The daemon and the extension would also have to agree at each start about which of them writes.
- **A poll of herdr for renames.** Bellwether never polls herdr for status, and herdr's own events say nothing about a session rename, so the poll would spend a call per child per tick to learn a fact the session already knows.
- **A second name in the hello.** The daemon hello stays outside this design, and it is the wrong place: a rename happens at any time during a session, and a connection event is only the start of one. The same call sends the rename, and a reconnect sends the current value.
