# An agent's knowledge entry

An agent that retires leaves its transcript on disk and little else. The registry forgets an exited child after seven days of archive. Which of a hundred old sessions to open, nobody can say.

A knowledge entry fixes that. Bellwether keeps one per harness session, and no prune removes it. The agent writes a paragraph that says when to resume it, and the entry around that paragraph keeps what a resume needs once every record about the child has gone: harness, session, machine, folder, repository, branch, route and model pair.

It works as an index, and the session is the archive: reading it means resuming the agent and talking to it.

## The key

The key is the harness kind and the session id, joined by a colon, as in `pi:0190a3f2-0e63-7c40-bd3e-000000000000`.

A resume as a new child, an adoption and a teleport each give the agent another child id, and a name can collide with another agent's. The harness reopens the session, so the entry goes by the session. It also remembers every name and every child id the agent went by.

## The entry's fields

An entry records a resume card, which gives the harness, the session, the machine, that machine's id, the working directory, the repository, the branch, the launcher route and the model pair.

A description keeps the four parts joined into one paragraph, with the writer and the time written. Recency is `knownAsOf`, the end of the last working turn, plus the token count of the context at that turn. The transcript fields give its path and whether the last check found the file, and the lineage keeps the last ten stages of the agent's life, newest first.

The handle is a session's signature. A session signs with it on a commit, a pull request or a card. Bellwether reads it only from the identity line Claude Code or pi injects at the start of the transcript. A missing or unreadable transcript, or one without the line, leaves the field out, and no name or label replaces it.

## The description

Each part answers one question a reader asks, and they come in the order of those questions. `worked_on` says what the agent worked on, in one clause. `can_answer` says what it can answer from memory. `would_reread` says what it would read again before answering. `do_not_resume` says when a reader should not resume it.

Bellwether joins them into one paragraph of at most 600 characters, and it refuses a longer one. Truncation would cut the last clause, and that clause saves a reader a resume they did not need.

The paragraph is a claim. Bellwether checks its structure and never its truth.

Beside it, a reader weighs the date of the last working turn and the size of the context that a resume would load.

An agent may leave the description empty. A search then finds it by the lineage, the names, the repository, the branch and the folder, and sorts it below every agent that wrote one.

## Writing the paragraph

`agent_patch` takes the four parts in its `knowledge` field, as `worked_on`, `can_answer`, `would_reread` and `do_not_resume`. Send all four, because Bellwether checks the paragraph they make as a whole. `knowledge: null` clears the paragraph and keeps the entry, so a search still finds the agent. [Patching an agent](patching.md#patching-an-agent) gives the rest of the call.

The daemon finds the calling session by the child record it holds, or by the session's own registry when it is a top-level session. An environment variable plays no part in it. Writing a child's paragraph goes through the `agent` argument, by the name, id or pane the parent gave it, and the entry marks it with `writtenBy: parent`, the parent's address in `writtenFor`, and a claim a reader weighs differently from an agent's own.

A session whose Bellwether adapter never loaded cannot call a tool, so its shell writes the entry instead:

```sh
bellwether knowledge write --child <child id> \
  --worked-on 'the relay between two machines' \
  --can-answer 'why a link waits for a drain' \
  --would-reread 'src/daemon/relay-links.ts' \
  --do-not-resume 'for a change to the CLI'
```

That command takes the child id the record goes by, and this machine's registry or its relay record finds the session under it. For a child on another machine, the entry stays there, because only that machine knows the id of the machine that ran the session.

The command checks that child id and checks no caller, so any process of the same user can rewrite an entry it can name. An entry is a file of mode 0600 on the machine that wrote it.

## A push from outside

Another tool that learned something about a session, such as a keyword index, pushes that session's entry into Bellwether. Bellwether stores what the push gives it and nothing else: the push supplies every field, and Bellwether's code stays unaware of the tool that sends it. `bellwether knowledge put` reads one JSON object per line on standard input and prints one JSON outcome per line. The command sends lines to the daemon, the only writer of entries, 200 at a time.

```sh
bellwether knowledge put --if-absent yes <<'LINES'
{"pushedBy":"example-index","kind":"pi","session":"0190a3f2-0e63-7c40-bd3e-000000000000","cwd":"/work/repo","repo":"example/repo","branch":"main","handle":"cc-example-heron-09","knownAsOf":"2026-12-01T12:00:00.000Z","workedOn":"the relay between two machines","canAnswer":"why a link waits for a drain","wouldReread":"the transcript","doNotResume":"for a change to the CLI"}
LINES
```

A line gives the harness `kind` and its `session`, the folder `cwd`, and when known the repository, the branch, the route, the signing `handle`, the end of the last working turn as `knownAsOf`, and the transcript path. `pushedBy` labels the pusher, in at most 60 characters. The paragraph comes as `workedOn`, `canAnswer`, `wouldReread` and `doNotResume`. A line without those four records the session's facts and leaves its paragraph as it was. Bellwether stamps each entry with its own machine's host name and machine id.

Every line prints one outcome with the entry's key:

- `written`: the entry now contains the paragraph from the line. A push never replaces a paragraph that the agent or its parent wrote. It can replace a paragraph that an earlier push wrote, so better keywords make a better paragraph. With `--if-absent yes`, every existing paragraph stands, whoever wrote it. The flag defaults to `no`.
- `kept`: an existing paragraph stood, and `by` names its writer, `agent`, `parent` or `pushed`. The line still fills in a field missing from the entry, such as the signing handle, and never replaces a value already present.
- `noted`: the line gave no paragraph, so the entry gained only the facts from the line.
- `refused`: the line failed the rule set, and the outcome lists every finding. A refused line leaves the store untouched, its facts included, and a line that isn't a JSON object also gets `refused`. When any line gets `refused`, the command exits with status 1.

In a pushed paragraph, `writtenBy: pushed` and `pushedBy` names the pusher's label. Because a search result shows the label, a reader can weigh that paragraph below one an agent wrote about its own work. As with `knowledge write`, the command checks no caller, so any process of the same user can push entries.

## The rule set

`src/core/knowledge-shape.ts` holds the rules, and they run before the store writes anything:

- a part that is missing, quoted by its tool name;
- a paragraph the four parts join past 600 characters;
- a status report, which is two or more pull request or issue references, or a checklist, or a status line, or a list whose lines say how things stand;
- a credential, such as a private key, a GitHub token, an AWS key id or a bearer token. A finding states the kind of credential, and it never repeats the value.

`bellwether knowledge check` runs the same rules over the stored entries. Each description keeps the `rules` count it passed, so an entry written before a rule changed comes back as a finding for its author to repair. No rule rewrites a paragraph on its own.

No pattern finds a private repository name. An entry stays on its machine with mode 0600, and the tool's description tells a caller not to quote one into a pull request.

## The entry a spawn or an adoption makes

The daemon makes an entry when herdr first reports a session for a child: at a spawn, and at an adoption whose pane already ran one. So the resume card exists before anyone writes a paragraph, and a search finds the agent months after the parent record, the archive and the worktree have gone.

A far child's entry is its own machine's to write. The parent's daemon writes none for it, because only the other machine knows its own machine id, and the mirror that passes entries between machines comes with a later pull request.

Each spawn brief ends with one line asking the child for its paragraph. Without that line most entries never exist, because nothing else reminds an agent to write one.

## The lineage

A relation records one stage of the agent's life: spawned, adopted, freed, resumed or consulted. It gives the other side, its address, the machine and the time.

A freeing adds the peer address the agent answers to afterwards, so a reader can tell a child of a parent that still runs from a freed agent that answers to nobody.

A resume on a plugin's request adds a `resumed` stage, and its address says where the session came back. A child gets its parent's or adopter's address, a freed session its peer address, and a session with no holder the word `root`. Its `by` reads `inbox` when a person's answer asked, or gives the plugin otherwise, and `card` gives the card that answer was for ([authority](authority.md#the-landing-of-a-resume-on-request)).

The entry keeps the ten newest, and a hello that repeats a stage fills no slot.

## Search

Case does not matter.

`bellwether knowledge search` answers with the entries that contain every term it receives.

Matching covers the four parts of the description, every name the agent went by, its child ids, its signing handle, the harness and session, the repository, the branch, the folder, the machine and its id, and each stage of the lineage.

At its next start, the daemon backfills entries written before this field existed when their transcript remains on disk. The command does the same with no daemon.

No term lists every entry. `--json` prints the entries themselves, and `--limit` caps how many the text form shows.

Each result leads with the paragraph. It then gives the date of the last working turn, the date and writer of the description, the context a resume would load, the harness with its route and model pair, the repository and branch, the machine, the newest stage of the lineage, and the command that resumes the agent.

Ranking comes from the store, not a backend, so every reader of a home's entries answers alike.

Described entries whose transcript a check found come first. Next come described entries whose transcript has gone. An entry nothing describes comes last, whatever its date: a paragraph that says when to skip an agent helps a reader more than a recent session that states nothing. Inside a group, the newest working turn comes first, then the newest description, then the key.

Search prints an entry whose transcript has gone as not resumable, and it leaves out the command that would resume it. A search promises only what a check found.

The paragraph still tells a reader what that agent knew.

## A consultation

A consultation resumes a retired agent so a session can put questions to it. `bellwether knowledge consult` takes the key a search printed, or the session, a name the agent went by, or a child id it answered to. It starts the harness on the session in a tab of its own, in the card's folder, on the route and model the card keeps.

The entry records one more stage, `consulted`, with the address of the session that asked, its machine and the time. That stage tells a reader how a consultation differs from a normal resume of the same session. A resume brings the agent back as a child of the session that resumes it and records `resumed`. A consultation starts a session that reports to nobody, and records `consulted`.

A consultation changes nothing else on the entry.

A consultation never takes a card's answer. Its harness starts with `YOUR_ATTENTION_DELIVER=off`, and a your-attention client there adds `deliver=off` to its stream, so the inbox keeps the answers meant for the work away from it. While the session runs as a consultation, a plugin's resume request gets `consulted now`, and nothing starts ([#596](https://github.com/elecnix/bellwether/issues/596)).

The description stays as its author wrote it, and the last working turn stays where the work ended: the answers an agent gives now are not the work a reader wants.

Bellwether refuses such a start for a session that already runs. It also refuses a machine other than this one, a folder that no longer exists, a harness other than pi or claude, and a transcript that no check has found.

A session that [may still be starting](recovery.md#a-session-with-no-pane) has to wait too.

## A consultation from a session

With `resume` set to an entry key, `agent_spawn` brings that session back as a consulting child of the calling session, rather than as a session that reports to nobody. The child reads a notice that gives the session that asked and says its answers are not work. When a copy moved it, the notice also says that its worktree has gone, so the task becomes a conversation about the work, and it should keep the files as they are.

That notice enters the session as a message, and Bellwether never types it into a pane. `accept_undescribed` lets an entry with no paragraph start, so the agent can write one.

The entry records the same `consulted` stage. While the consultation runs, the entry keeps `consulting` too, with the time, the session that asked and the child id. That marker keeps the consultation's turns out of `knownAsOf`, because a reader buys the work an agent did rather than the answers it gives now. An exit or a stop ends the consultation and drops the marker. A daemon that starts and finds such a marker for a child the registry has forgotten clears it, so a daemon that stopped cannot leave a consultation running on paper. The next turn of work moves `knownAsOf` again.

The resume refuses in one order, and one reply gives every failing check. It refuses an entry with no paragraph, unless `accept_undescribed` came, a transcript that has gone, a harness this machine cannot start, a machine that does not answer, a folder that has gone with no `cwd` from the caller, and a session that already runs. With a `cwd` and a folder that has gone, Bellwether copies the session there with the step a move uses, then reads every file back byte for byte. A start that fails removes the copy.

A consultation takes no `owns_worktree` claim, because it only reads and replies in a directory it didn't make. When a call passes the argument, `true` or `false`, Bellwether refuses the resume before it runs those checks or writes anything. Omit it.

The consultation runs on the machine whose entry describes the session. When the card points at another machine, the caller's daemon sends one `relay-knowledge-resume` request. That machine's daemon reads its own entry and marks it consulting, then starts the child and answers with the pane. For a machine whose Bellwether predates the request, the refusal gives the machine, the version it runs and the release that serves it, and neither machine changes anything.

## Storage

An entry goes through the store interface in `src/core/store/interface.ts`.

The interface offers `knowledge`, `knowledgeEntries`, `putKnowledge`, `updateKnowledge` and `removeKnowledge`.

The files backend writes one file per entry at `~/.bellwether/knowledge/<digest>.json`, with mode 0600, by a temp file and a rename. A digest encodes the key, because a colon in a filename is not portable. SQLite keeps the same entries in a table, behind that same interface, and a home chooses between the two backends with `store.json`.

Those calls are the only way an entry changes.

Ranking and matching live in `src/core/store/rules.ts`, so both backends order a search alike, and the conformance suite covers each call. One case reads an entry after its parent's record, the archive and the prune have all gone.

## Removal

No prune removes an entry. The archive keeps an exited child for a week so that a resume by name finds it. The entry answers for the life of the agent and after it. A person removes one when the agent no longer matters.

## A transcript that has gone

Each entry states when a check last read the transcript and whether the file was there. When the transcript has gone, a search marks the entry as no longer resumable, and it promises no resume it has not verified. The paragraph still tells a reader what that agent knew.
