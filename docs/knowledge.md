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
