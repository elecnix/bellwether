# The store under the home

Bellwether keeps what it knows in one directory, `~/.bellwether`, in JSON files. A parent session has its record, its outbox and its children's brief files. That layout took the tool to where it is today. Anyone can read it with `cat`, and an older release still understands it. No reader ever opens a half-written file. The layout suited a fleet of a few machines and a few dozen agents.

At a hundred times today's agent population, this layout is the limit. A child's status change rewrites its parent record, and that record grows with every child its session ever spawned until the prune archives them, an hour after each exits. On the machine that ran the widest record, a status change on 1.4 MB took a median 20.42 ms (issue [#448](https://github.com/elecnix/bellwether/issues/448)). Each write of that record also rebuilt the fleet topology twice.

A home of twelve thousand sessions, which is what a hundred-fold fleet looks like if its sessions concentrate, costs 617 ms per `listParents` and 1.4 s per topology rebuild while writes keep arriving.

This page maps what the home stores and reports what that costs. It also proposes a storage engine for a fleet a hundred times this one. It closes with the decisions that are a person's to make, each with a recommendation.

## Every file in the home

Every process on a machine shares the home. Ownership splits along process lines: the daemon writes the registry, the outbox and the relay outbox. Files of a child's session come from that child's adapter. On the command line, two verbs write relay records directly. For each file, the map below gives its writer and how often that writer runs. Readers come next, then the way a write avoids leaving a half-written file, and whether a second process ever writes it.

| What | Where | Writer, and how often | Readers | How a write avoids a half-written file | Other writers |
| --- | --- | --- | --- | --- | --- |
| Parent record, with its children | `parents/<parent id>.json` | the daemon, on every change to any child | every tool call and the topology flush | temp file, then rename (`saveParent`, `src/core/registry.ts:94`) | one CLI path (`src/cli.ts:135`), and a parent crossing (`src/core/parent-crossing.ts:498`) |
| Archive of exited children | `parents/<parent id>/exited/<child id>.json` and `index.json` | the daemon's prune, hourly | resume by name, `resolve`, the child-file verdict | temp file, then rename, mode 0600 (`writeAtomic`, `src/core/exited.ts:70`) | none |
| Outbox | `outbox/<parent id>.json` | the daemon, on every event offered and every receipt read | the parent's adapter, through the daemon | the daemon writes a temp file, then renames it over the whole file (`Outbox.save`, `src/core/outbox.ts:69`) | none |
| Spool | `spool/<parent id>.jsonl` | the daemon | the watcher, on every pass (`tailSpool`, `src/core/watcher.ts:1602`) | one appended line | none |
| Relay record, one per far child | `relay/children/<child id>.json` | the daemon, on each report pushed and receipt read | the far machine's relay, the claim lookup | temp file, then rename (`writePrivate`, `src/core/relay-records.ts:168`) | `bellwether relay-register` and `relay-cleanup`, which run as processes of their own (`src/cli.ts:933`, `:999`) |
| Relay outbox, one file per report | `relay/outbox/<receipt>.json` | the daemon | the parent's daemon, once per collection | temp file, then rename | none |
| Each parent's child list on the far machine | `relay/parents/<parent id>.json` | the daemon, on each subscription | the daemon that serves the parent's record | temp file, then rename | none |
| What each remote host last did | `relay/hosts.json` | the daemon, on each link event | `doctor`, the next daemon | the daemon writes a temp file, then renames it over the whole file (`writeMemory`, `src/daemon/relay-links.ts:1178`) | none |
| Peer books, one per address | `peers/<address>.json` | the daemon, on a freeing | `peer_send`, the daemon that serves the address | temp file, then rename, mode 0600 | none |
| Observer records | `observers/<name>.json` | a person's `observer add`; the daemon reads each push | the daemon | temp file, then rename, mode 0600 | the CLI, while a daemon runs |
| Locks | `locks/<key>.lock` | any process, for the length of one act | resume, restart, move, retire | `open` with `O_EXCL`, mode 0600 (`src/core/child-lock.ts:65`) | any process |
| Daemon lock and start marker | `daemon.lock`, `daemon.starting` | a client starting a daemon | every client | `open` with `O_EXCL`, then a rewrite (`src/daemon/lock.ts:169`) | any client |
| Drain record | `drained.json` | `bellwether drain` | the next client | temp file, then rename | one process |
| Last prune, machine id | `hygiene.json`, `machine-id` | the daemon; a first start | `doctor`; every daemon | temp file, then rename; one write | none |
| Briefs, MCP configurations, Claude settings | `prompts/`, `mcp/`, `claude-settings/` | the spawn or resume that starts a child | the harness and the model | a plain write, mode 0600 | none |
| Append-only logs | `daemon.log`, `retire.log`, `move.log`, `restart.log`, `teleport.log`, `logs/ssh/` | the daemon and its acts | a person, `doctor` | one appended line, rotated at 1 MiB | each daemon |
| Granted secrets | `secrets/<child id>/<NAME>` | the child's adapter | the child's shell | a plain write, mode 0600 | none |
| Session files a move copies | `move-imports/<child id>.json` | the daemon at a crossing's destination | the same crossing's rollback | temp file, then rename | none |

This map shows two costs that matter at scale.

The unit of a write is a whole file. A child's status change rewrites the parent record. Parsing, changing and serialising that record all happen before the daemon renames the result into place. Its cost grows with every other child in that record, live or not. No path in the code lets one change touch less than the whole file.

Second, one act that writes two files can leave them disagreeing after a crash. An archive writes an entry, then an index, and a crash between those two writes leaves the index short of an entry until the next read repairs it. When a parent crosses to another machine, its daemon copies a list of files one by one. A spawn writes a record, a brief and an MCP configuration in an order it chose deliberately.

Its authors reasoned about each order by hand, and each order is a place where the next change can go wrong.

## What it costs

These figures come from `scripts/storage-bench.ts`, run on a MacBook against a copy of a real home and a synthetic scale-up of that copy. Any reader can take the same numbers on another machine, because the repository contains that script.

Repeat runs of the same setup differ by a few tenths of a millisecond, and each figure below is the median of twenty.

The benchmark commits with `synchronous = NORMAL`, which is what its table says. The schema below specifies `FULL`, which takes 0.06 ms per commit instead of 0.02 ms and keeps every acknowledged commit through a power loss.

| Measure | Today | Proposed store | At a hundred times the parents |
| --- | --- | --- | --- |
| One child update, on the widest record (1.5 MB, 358 children) | 5.83 ms | 0.02 ms | 0.02 ms |
| `listParents`, 122 parents and 396 children | 4.40 ms | 0.69 ms | 131 ms, against 617 ms |
| The topology a write triggers, 122 parents | 9.89 ms, built twice | 3.74 ms, built once | 774 ms, against 1.4 s |
| A change delta for the topology, read from the store | not applicable | under 0.01 ms | under 0.01 ms |
| One outbox event offered, over a 987 KiB outbox | 1.72 ms | 0.04 ms | 0.06 ms |
| Reading what is new in a 969 KiB spool | 0.65 ms, and the reader loads the whole file | 0.04 ms, reading only new rows | 0.04 ms |
| 50 status changes and the flush that follows | 359 ms of writes, then 1.77 s for the flush | 0.35 ms for all fifty, and the flush reads their ids | not measured |
| Importing the home on first start | not applicable | 17 to 34 ms | 2.1 s |

That column also puts every session of the larger fleet on one machine, which is the pessimistic case. Note that this machine writes faster than the one behind issue [#448](https://github.com/elecnix/bellwether/issues/448), where the same record took a median 20.42 ms, so read the ratios between a whole-record write and a row write rather than the absolute figures. With 130 machines at 133 agents each, every machine stays near today's size.

A faster engine does not remove two costs on that table. A whole topology snapshot still walks every child, and at a hundred times the parents it takes 774 ms. A change log means the daemon builds a snapshot only when a session's first hello asks for one, and each write instead flushes a few entries of the log.

Storage grows too: 4.8 MB against 1.6 MB of registry in the benchmark, because the store contains the outbox rows and stores each document whole.

### The fleet at a hundred times the agents

The 133 herdr agents of today's fleet run on six machines, and one machine holds 131 of them. Across the fleet, only 13 of its 535 child records still run. A hundred times that is 13,300 agents.

One machine's store does not grow with that number. It grows with the sessions and children that machine runs, plus a week of archive, which the prune bounds.

One graph does grow with it, and the storage engine meets a limit there that belongs to another design. For each machine that runs a live child of a local parent, the relay opens one connection, and the topology view reads every peer. On 100 machines at 133 agents each:

- A mesh of connections from every machine to every machine is 4,950 links. A link whose children have all exited still costs 70 to 86 MB today (issue [#446](https://github.com/elecnix/bellwether/issues/446)), so the mesh costs 340 to 425 GB.
- Connection by live work rather than by record, which is [#446](https://github.com/elecnix/bellwether/issues/446)'s decision, is about 400 links at four live children per machine whose parent sits elsewhere, so 28 to 34 GB.
- A view that fetches every peer's full snapshot every second at 133 agents per machine moves about 22 MB per second into one collector, and about 2.8 GB per second across the fleet.
- A view built from deltas moves what changes. This fleet showed 418 changes in 9.4 hours, about 0.012 per second, so a hundred times the agents still produces a few kilobytes per second.

The store this page proposes is what makes those deltas cheap, because each change goes into a log as it commits. The link count stays [#446](https://github.com/elecnix/bellwether/issues/446)'s to decide.

## The engine

`store.sqlite` is one SQLite database per home, in WAL mode. When the daemon starts, it opens a connection and keeps it, and writes happen in short transactions. Every other process reads through the daemon, and the daemon alone opens the file for writing.

SQLite gives a file that contains a write-ahead log, transactions across several rows, an indexed schema, and a documented recovery from a crash at any instruction. A person can copy that file. The `sqlite3` command opens it, and the standard tooling backs it up. Node 22.18, which this package already requires, includes SQLite as `node:sqlite`, so the store runs from Node itself, with nothing extra to install. On this machine it reports SQLite 3.51.3.

The daemon remains the one process with state, which the codebase already states as a rule. The store makes that rule strict. Today a far end's `bellwether relay-register` and `relay-cleanup` write relay records beside the daemon, and a CLI path writes a parent record. Those paths move onto the socket, and a write from any other process becomes a defect instead of a race.

### The schema

A child becomes a row. Fields a query filters on become columns. Every field of the record goes in a `doc` column as the JSON an older reader expects, so every field comes back unchanged after a round trip, including one a future release adds. Ownership gates in `incarnation.ts`, `delivery.ts` and `requests.ts` keep working on a record assembled from one row.

```sql
PRAGMA journal_mode = WAL;        -- readers do not block the writer, or each other
PRAGMA synchronous = FULL;       -- a commit survives a power loss; measured at 0.06 ms
PRAGMA foreign_keys = ON;

CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT;
-- application_id = 0x424C5748 and user_version = 1: a daemon that opens this file
-- without knowing its format exits before it writes, and names the release that does.

CREATE TABLE parents (                       -- one row per parent session
  id TEXT PRIMARY KEY,
  harness TEXT NOT NULL, session TEXT NOT NULL, host TEXT NOT NULL, machine_id TEXT,
  cwd TEXT NOT NULL, depth INTEGER NOT NULL, pane_id TEXT, workspace_id TEXT,
  live_updated_at TEXT NOT NULL,             -- moves only when this row or a child changes
  spool_read_to INTEGER NOT NULL DEFAULT 0,  -- the journal id this session has read to
  data TEXT NOT NULL                         -- every other field, as JSON
) STRICT, WITHOUT ROWID;

CREATE TABLE children (                      -- one row per child, live or exited
  parent_id TEXT NOT NULL REFERENCES parents(id) ON DELETE CASCADE,
  child_id TEXT NOT NULL, name TEXT NOT NULL, kind TEXT NOT NULL, harness TEXT NOT NULL,
  host TEXT NOT NULL, pane_id TEXT, workspace_id TEXT,
  state TEXT NOT NULL,                       -- live, moving or exited
  started_at TEXT NOT NULL, exited_at TEXT,
  gen INTEGER NOT NULL DEFAULT 0,            -- the topology reads changes by generation
  data TEXT NOT NULL,
  PRIMARY KEY (parent_id, child_id)
) STRICT, WITHOUT ROWID;
CREATE INDEX child_by_name ON children (parent_id, name);
CREATE INDEX child_by_host_state ON children (host, state);   -- one pane, one live child
CREATE INDEX child_by_pane ON children (host, pane_id);

CREATE TABLE outbox (                        -- one row per event, instead of one file per parent
  parent_id TEXT NOT NULL REFERENCES parents(id) ON DELETE CASCADE,
  receipt TEXT NOT NULL, child_id TEXT NOT NULL, event TEXT NOT NULL, at TEXT NOT NULL,
  read INTEGER NOT NULL DEFAULT 0, seq INTEGER NOT NULL, data TEXT NOT NULL,
  PRIMARY KEY (parent_id, receipt)
) STRICT, WITHOUT ROWID;
CREATE INDEX outbox_pending ON outbox (parent_id, read, at);

CREATE TABLE journal (                       -- what the spool file is today: each report, once
  id INTEGER PRIMARY KEY AUTOINCREMENT, parent_id TEXT NOT NULL, child_id TEXT,
  at TEXT NOT NULL, kind TEXT NOT NULL, data TEXT NOT NULL
) STRICT;

CREATE TABLE changes (                       -- what a topology flush reads, instead of the fleet
  seq INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT NOT NULL, parent_id TEXT, child_id TEXT
) STRICT;

CREATE TABLE relay (                         -- far children, far parents' lists, waiting reports
  child_id TEXT PRIMARY KEY, parent_id TEXT NOT NULL, retired_at TEXT, data TEXT NOT NULL
) STRICT, WITHOUT ROWID;
```

Most of the rows above hold JSON. A field added to `ChildRecord` reaches a table only as a new column, when some query needs to index it, so the layout does not fight the ownership gates. Peer books, move records and observer records keep a table of `(key, data)`, or stay files.

### A status change

The daemon builds a child's record from its row and passes it to the mutator that runs today. It then writes the row and a change entry in one transaction:

```sql
BEGIN IMMEDIATE;
UPDATE children SET data = ?, state = ?, pane_id = ?, exited_at = ?, gen = gen + 1
 WHERE parent_id = ? AND child_id = ?;
UPDATE parents SET live_updated_at = ? WHERE id = ?;
INSERT INTO changes (kind, parent_id, child_id) VALUES ('child-changed', ?, ?);
COMMIT;
```

That writes about 13 KB, whatever else the record contains, where the JSON layout writes 1.5 MB. The topology flush reads `changes` past its last sequence number, so an observer hears each event at a cost that does not grow with the fleet. A session's first hello asks for a snapshot, and one query builds it:

```sql
SELECT parent_id, child_id, name, kind, host, pane_id, state, started_at, exited_at
  FROM children ORDER BY parent_id, name, child_id;
```

### What stays a file

A path that another program opens is not state the store owns. A brief that a harness reads, the MCP configuration Claude Code takes on its command line, a child's settings file and a granted secret all stay files, with the modes they have. Metadata a reader needs, such as which brief a child has read, stays in the store.

A spawn or a resume writes these files once, and a retirement or a prune removes them. No path rewrites them in place. A later release can move a brief into the store and give it to the harness on standard input, and that belongs to a change of its own.

The daemon lock stays a file too, because it decides which process may open the store at all, and a client takes it before the store opens.

### Crash and recovery

A commit is atomic, so a crash leaves the home at the last commit, with no halfway state, and the next open replays the write-ahead log. The same transaction now covers each sequence that today writes two files.

- The archive writes an entry, its index and the removal of the child's row in one commit (`archiveChild`, `src/core/exited.ts:172`).
- A resume that writes a child back into the record drops its archive entry in the same commit. `model/Retention.tla` orders the current two writes so a crash leaves the child in both places, where every reader prefers the record and the entry expires.
- A spawn commits its record, its child row and the outbox entry that waits for it together. The brief and the MCP configuration remain earlier writes, because the harness needs both files at its start.

`model/Store.tla` states this protocol and checks three properties. One daemon writes a home at a time, the rows of one change agree after a crash, and a rollback starts on the state of the home at its last clean stop.

## Upgrades and rollbacks

A machine runs one daemon, and the lock file and the `daemon.starting` marker keep that true today. The store keeps this arrangement rather than replacing it. A client from a newer release drains the running daemon, and the new daemon opens the store after the old one has closed it.

An older release cannot read a SQLite file, and two safeguards cover that case.

- The store records its format in `application_id` and its layout in `user_version`. A daemon that does not know those values exits before it writes anything, with an error that gives this release and the command that exports the JSON layout.
- `bellwether drain`, run from the release that runs the store, writes the JSON layout an older release reads before it exits. That export makes the documented rollback work. Install the previous release and drain the newer one, and the previous release starts on a home that shows every change up to that drain.

The store keeps the JSON layout as a supported output and writes it on a clean stop, which also leaves a format a person can read when a home ends up broken. The store writes it on a clean stop and at no other time.

A release that brings the store imports the JSON layout on its first start, in one transaction, and leaves the files in place. A crash during the import leaves the JSON untouched, and the next start imports again. The import removes nothing until the first clean stop writes the layout back.

## Backup, restore and inspection

To make a backup, run `VACUUM INTO '<path>'` on a connection the daemon opens for it. With the daemon stopped, a copy of both `store.sqlite` and `store.sqlite-wal` serves the same purpose, and a copy of `store.sqlite` alone misses the log. That mistake silently loses the last commits. To restore, copy the files back with the daemon stopped. `bellwether store check` would run `PRAGMA integrity_check` and print the counts `doctor` reports today.

## The alternatives, and why not

**An append-only log with an index.** Each change is a line, and a reader replays the log. Writes go to the end of the file, and a crash loses at most an incomplete last line. A file of lines reads as easily as the spool does. Everything else is missing. Any reader that wants one child's row must build an index and maintain it. When a change touches several rows, it becomes several lines that a crash can split, so the log needs commit records of its own. The log also grows without bound, so it needs compaction, and compaction is a second writer.

A log with an index, commit records and compaction is a database with less documentation. It suits the spool, which is what the journal table is, and it does not suit the registry.

**A server the daemon talks to.** Postgres or a server process on the machine puts a socket and a service between a status change and its record. Bellwether's design says a machine works on its own, with nothing else running beside it, and a remote store departs from that further. It makes a child's record depend on a network the child's machine may lack, in a system whose relay exists because one machine contacts another only when someone asks.

**One store for the fleet.** The relay's design, and [#446](https://github.com/elecnix/bellwether/issues/446)'s first decision, put the registry of record on the machine that runs the child. A shared store would put every session and every child of one fleet in one database. Every daemon's write would then wait on a network round trip, and that machine would become one point of failure for a fleet whose parts work alone. Each home keeps its own file.

**An index over the JSON files.** A side index removes the scan and leaves the write. Every change would rewrite the record and then update the index. A crash between those two writes leaves the index wrong. The benchmark's row update takes 0.02 ms because it replaces about 4 KB, and a 1.5 MB rewrite would still take a whole-record write with the index in place.

**A separate daemon for storage.** The daemon already is the only writer. A second process would add a socket and a protocol, and it would open a crash window between the two processes.

## Open decisions

Each of these is a person's call. The recommendation is mine, and the first two questions settle whether the work starts. Each entry also gives what the choice requires and what it rules out.

1. **Adopt SQLite through `node:sqlite`?** Yes. It runs inside Node, with no separate service to run, and it gives the transactions and recovery that the file layout lacks. Under this answer, the store module follows an API that is still experimental in Node 22, where a minor release can change it, so the module takes that churn. Treating the API as frozen stops being an option, and so does releasing the store without a check of the Node version. A later release can still put `better-sqlite3` behind the same module, so the answer does not rule out leaving SQLite.
2. **Should the daemon be the home's only writer, with `relay-register`, `relay-cleanup` and the CLI's `saveParent` moved onto the socket?** Yes. The daemon alone then opens the store for writing, and no process writes the home beside it. The model names that condition `SoleWriter`. Under this answer, three command-line paths need a daemon request, and they fail when no daemon answers. The direct file write stops being a fallback for a machine whose daemon is down.
3. **Keep the JSON layout as the rollback format, written on a clean stop?** Yes, for one release cycle. That keeps the documented rollback working without a person thinking about formats. Under this answer, export code must remain correct beside the store. A drain also writes every record before it exits, which is 1.6 MB of registry on this machine. The store stops being the only layout on disk, until a later release turns the export into an explicit command.
4. **Backups.** Document `VACUUM INTO` and never copy `store.sqlite` alone. Whether Bellwether runs backups itself, and how often, is a person's call. Under this answer, a backup needs the running daemon, or a stopped daemon and both of its files. The one-file copy that a JSON home allows stops being a backup.
5. **Retention.** The archive keeps a week and the outbox a day. I recommend the same week for the journal, since a store makes a longer horizon cheap and the journal grows with each report. The constant belongs in `hygiene.ts` with the others. Under this answer, a week of report text remains on disk. An unbounded history, which is what the spool keeps today, stops, and the default horizon becomes a week.
6. **Where the file goes.** `~/.bellwether/store.sqlite`, beside the files it replaces, honouring `BELLWETHER_HOME`. XDG or `Library/Application Support` would split the home in two for no gain, and every path in the codebase and in a person's habits already points at the home. Under this answer, a database shares a directory that also holds briefs and logs. The XDG split stops being an option, and so does any tooling that expects a database outside the home.
7. **Order of work.** The staged plan below. The first stage is a refactor that doesn't change behavior, and every later stage arrives with its model row and its tests. Under this answer, five pull requests come before the store shows its first measured gain, and a module exists before SQLite does. A single-step replacement stops being an option, and so does quoting the row timings as measured before stage 2 merges.
8. **The defects this survey found.** File them as issues of their own rather than fix them inside the store change, except the outbox and spool costs, which the store removes by construction. Whether this change should also fix them is a person's call. Under this answer, six issues need triage, and two defects keep biting until someone repairs them: the byte-offset check that blocks a parent's prune, and the report lost mid-append. One pull request that both repairs the defects and changes the engine stops being an option.

## Defects found in the survey

1. **The spool offset counts characters and the check compares bytes.** `tailSpool` records `content.length`, a count of UTF-16 code units, as `spoolOffset` (`src/core/watcher.ts:1612`), and `parentFacts` compares that number with the file's size in bytes (`src/core/hygiene.ts:238`). Every parent record here that records an offset stands 2 to 766 characters short of its spool's byte size. A parent whose spool contains any character outside ASCII keeps `spoolUnread` set for as long as the record exists, and the prune cannot remove that record. The mismatch also moves the point where the next read begins.
2. **A report appended during a read can vanish.** `tailSpool` reads the whole file and parses each line. A line that the daemon is still appending parses as nothing, so the watcher logs `ignored an unreadable spool line` and moves the offset past it. The second half arrives on the next pass as a line with no start.
3. **A relay record can lose a write.** `bellwether relay-register` and `relay-cleanup` read a record, change it and rewrite it whole (`src/cli.ts:933`, `:999`), and the daemon does the same for pushed messages and grants. A cleanup that runs while the daemon records a message loses one of the two writes.
4. **The outbox rewrites its whole file on every event.** One outbox here is 1 MB, and the daemon writes it again each time an event arrives or a receipt comes back, at 1.72 to 4.16 ms a write.
5. **The spool grows without bound.** No pass compacts it, and the watcher reads all of it on every pass. One spool here is 686 KB, and a pass reads that in 0.65 ms.
6. **Parent records, outboxes and spools are world readable.** `saveParent` and `Outbox.save` take the default mode, 0644 on this machine, and the directories do too. These files contain report texts and messages between sessions. The archive and the relay records already use 0600, so the intent exists.

## The plan

1. **One module for the home.** `src/core/store/` puts the registry, the outbox and the spool behind the functions that the rest of the code already calls. The JSON files stay the engine. Behavior stays the same, and every test passes unchanged.
2. **SQLite underneath.** The module gains a SQLite engine and imports the JSON layout on its first start. `parentId`, `readParent`, `saveParent`, `mutateParent`, `updateChild`, `listParents`, `Outbox` and `tailSpool` keep their signatures, and the daemon becomes the only writer. The model's rows arrive here.
3. **Targeted reads and writes.** `listParents` answers from the parent and child columns, the watcher and `pane-claims` query by host and pane, and each mutator writes only the fields it changed.
4. **The change log.** The topology flush reads `changes` instead of rebuilding the fleet, and observers receive deltas from the log.
5. **The far-end paths move onto the socket**, and `bellwether drain` writes the JSON layout before it exits.

Only the last stage changes the wire between a session and the daemon, so it brings a `FEATURES` entry with its pull request.
