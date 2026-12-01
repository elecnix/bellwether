# An agent's knowledge entry

An agent that retires leaves its transcript on disk and little else. The registry forgets an exited child after seven days of archive. Which of a hundred old sessions to open, nobody can say.

A knowledge entry fixes that. Bellwether keeps one per harness session, and no prune removes it. The agent writes a paragraph that says when to resume it, and the entry around that paragraph keeps what a resume needs once every record about the child has gone: harness, session, machine, folder, repository, branch, route and model pair.

It works as an index, and the session is the archive: reading it means resuming the agent and talking to it.

## The key

The key is the harness kind and the session id, joined by a colon, as in `pi:0190a3f2-0e63-7c40-bd3e-000000000000`.

A resume as a new child, an adoption and a teleport each give the agent another child id, and a name can collide with another agent's. The harness reopens the session, so the entry goes by the session. It also remembers every name and every child id the agent went by.

## The entry's fields

An entry records a resume card, which gives the harness, the session, the machine, that machine's id, the working directory, the repository, the branch, the launcher route and the model pair.

A description keeps the four parts joined into one paragraph, with the writer and the time written.

Recency is `knownAsOf`, the end of the last working turn, plus the token count of the context at that turn.

The transcript fields give its path and whether the last check found the file.

The lineage keeps the last ten stages of the agent's life, newest first.

## The description

Each part answers one question a reader asks, and they come in the order of those questions. `worked_on` says what the agent worked on, in one clause. `can_answer` says what it can answer from memory. `would_reread` says what it would read again before answering. `do_not_resume` says when a reader should not resume it.

Bellwether joins them into one paragraph of at most 600 characters, and it refuses a longer one. Truncation would cut the last clause, and that clause saves a reader a resume they did not need.

The paragraph is a claim. Bellwether checks its structure and never its truth.

Beside it, a reader weighs the date of the last working turn and the size of the context that a resume would load.

An agent may leave the description empty. A search then finds it by the lineage, the names, the repository, the branch and the folder, and sorts it below every agent that wrote one.

## Writing the paragraph

`knowledge_write` takes the four parts as `worked_on`, `can_answer`, `would_reread` and `do_not_resume`.

The daemon finds the calling session by the child record it holds, or by the session's own registry when it is a top-level session. An environment variable plays no part in it. Writing a child's paragraph goes through the `child` argument, by the name, id or pane the parent gave it, and the entry marks it with `writtenBy: parent`, the parent's address in `writtenFor`, and a claim a reader weighs differently from an agent's own.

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

The entry keeps the ten newest, and a hello that repeats a stage fills no slot.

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
