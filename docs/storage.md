# The store under the home

Bellwether keeps what it knows in one directory, `~/.bellwether`, in JSON files. A parent session has its record, its outbox and its children's brief files. That layout took the tool to where it is today. Anyone can read it with `cat`, and an older release still understands it. No reader ever opens a half-written file. The layout suited a fleet of a few machines and a few dozen agents.

At a hundred times today's agent population, this layout is the limit. A child's status change rewrites its parent record, and that record grows with every child its session ever spawned until the prune archives them, an hour after each exits. On the machine that ran the widest record, a status change on 1.4 MB took a median 20.42 ms (issue [#448](https://github.com/elecnix/bellwether/issues/448)). Each write of that record also rebuilt the fleet topology twice.

A home of twelve thousand sessions, which is what a hundred-fold fleet looks like if its sessions concentrate, costs 617 ms per `listParents` and 1.4 s per topology rebuild while writes keep arriving.

This page declares a storage interface for the daemon. A file backend and a SQLite backend both serve that interface, and the page measures what each costs. The first backend is the JSON layout this fleet runs now, unchanged in what a person observes. The second is one SQLite database per home. A later backend can take a place behind the same interface.

## The storage interface

The daemon keeps state and every backend keeps the same state, so the daemon talks to one declared interface and nothing else. `src/core/store/` holds that interface, one directory per backend, and a conformance suite that runs the same cases against every backend. A shortcoming found behind the interface becomes a change to the interface, never a special case inside one backend. That rule keeps a future backend from inheriting a workaround that only one of them needed.

### The operations

The table lists each call the daemon makes, with what it does. The backend serves every call.

| Group | Call | What it does |
| --- | --- | --- |
| Registry | `parent(id)`, `parents()`, `allParents()` | one parent record, the live records, or every record including the tombstones a crossing leaves |
| Registry | `saveParent(record)`, `mutateParent(id, change)`, `updateChild(parentId, childId, change)`, `upsertChild`, `removeChild` | a change to one record, applied to the record as it stands at the call |
| Archive | `archiveChild(parentId, child)`, `archived(parentId)`, `findArchived(parentId, target)`, `forgetArchived(parentId, childId)`, `expireArchived(parentId, now)` | an exited child moved out of the record and into its parent's archive, with the entry and the index that names it |
| Knowledge | `knowledge(key)`, `knowledgeEntries()`, `putKnowledge(entry)`, `updateKnowledge(key, change)`, `removeKnowledge(key)` | one agent's knowledge entry, keyed by harness and session, which no prune removes (issue [#501](https://github.com/elecnix/bellwether/issues/501)) |
| Outbox | `outbox(parentId)`, `offerOutbox(parentId, entry)`, `readdressOutbox(parentId, childId, to)`, `markOutboxRead(parentId, receipt)`, `pruneOutbox(parentId, now)` | one pending entry per child, a newer state replacing an older unread one, and a read receipt kept beside it |
| Reports | `appendReport(report)`, `reportsSince(parentId, id)`, `markReportsRead(parentId, id)` | a child's report kept once, in arrival order, and read forward from a cursor |
| Relay | `relayRecord(childId)`, `saveRelayRecord`, `removeRelayRecord`, `relayParentList`, `saveRelayParentList`, `forwards()`, `saveForward`, `removeForward` | this machine's records for children of parents elsewhere, and the reports waiting for those parents |
| Schedules | `job(id)`, `jobs()`, `putJob(record)`, `updateJob(id, change)`, `removeJob(id)` | one scheduled job's record, kept in `schedules/<job id>.json` with mode 0600 in a directory mode 0700 ([docs/design/scheduled-spawns.md](design/scheduled-spawns.md)) |
| Workflows | `workflow(id)`, `workflows()`, `putWorkflow(record)`, `updateWorkflow(id, change)`, `appendJournal(id, entry)`, `journal(id)`, `removeWorkflow(id)` | one workflow's record and its journal, which only grows, kept in `workflows/<workflow id>/` with mode 0600 in a directory mode 0700 ([docs/design/workflows.md](design/workflows.md)) |
| Topology | `changesSince(seq)`, `snapshot()` | what changed since a sequence number, and the whole fleet as one read |
| Metadata | `meta(kind, key)`, `putMeta(kind, key, value)`, `listMeta(kind)`, `removeMeta(kind, key)` | a small named record, such as a peer book, an observer, the machine id or the last prune |
| Lifecycle | `open(home, selection)`, `close()`, `check()` | open the chosen backend, close it, and run its own integrity check |

### Promises

The promise is the contract a backend signs. The conformance suite tests each promise on every backend, and `model/Store.tla` states the promises a crash tests.

- **Ordering.** The daemon is the only writer, so calls apply in the order it issues them, and a read returns the effect of every call before it.
- **Atomicity.** One call is one outcome. No reader observes half of a call, and a call that changes two records changes both or neither.
- **Visibility to a second reader.** A process that opens the backend directly, such as `doctor`, sees the state as of the last completed call, and it never opens a file that a write has left half done.
- **Crash mid-call.** A process that stops inside a call leaves the before-state or the after-state. A backend whose storage cannot give that for a call that spans two files must leave a state its own recovery read repairs, and it must say so in its section here. The repair runs on the next `open`, before any read.
- **One application.** A call with a receipt, a version or a key applies once. A retry after a crash returns what the first attempt would have returned rather than applying twice.
- **No stale write.** A call never writes a record that a later call has already changed. The interface takes a change function, and the backend runs it against the record as it stands.

### Rules for the daemon

- Open, read, write, rename or delete a backend's files. Every change of state goes through a call.
- Hold a record across an `await` and write it back afterwards. The mutation calls run a function inside the call.
- Use two backends for one logical act, or copy state between them outside `migrate`.
- Pass a path from a backend to another program. A harness reads its brief and its settings, and those are files the interface does not own.
- Let another process write the home. `relay-register`, `relay-cleanup` and the CLI's `saveParent` move behind the daemon socket, which is the `SoleWriter` condition in the model.
- Treat a backend's file layout as part of the interface. A backend may store one file or many, with any names.

The interface does not own the files another program opens. A child's brief, its MCP configuration, its harness settings and a granted secret remain files, with the modes they have, and the store keeps only their metadata. The harness keeps its own session store in files too. The daemon lock and the child locks remain files, because they decide which process may open the backend, so the backend cannot contain them.

### Choosing a backend

One field decides. A home records its choice in `store.json`, beside the files already there: `{"interface": 1, "backend": "files", "format": 1}`. The `backend` field names the backend, and `format` is that backend's own layout version. `BELLWETHER_STORE` overrides the file for a test or a drill.

The daemon reads the selection when it opens the home and records what it serves in `daemon.lock` and in `daemon.log`. `bellwether doctor` prints one `store:` line with the backend, its format and the interface version. A backend never converts another backend's state on start. When a daemon meets a backend it lacks, or an interface version it does not know, it exits before it writes anything. Its error gives the selection. It also states this release and the release that serves it. A daemon from an older release that meets a newer backend refuses the same way.

## Backend 1: the files

Every process on a machine shares the home. Ownership splits along process lines: the daemon writes the registry, the outbox and the relay outbox. The child's own adapter writes the files of its session. On the command line, two verbs write relay records directly. For each file, the map below gives its writer and how often that writer runs. It also gives the readers, the way a write avoids leaving a half-written file, and whether a second process ever writes it.

| What | Where | Writer, and how often | Readers | How a write avoids a half-written file | Other writers |
| --- | --- | --- | --- | --- | --- |
| Parent record, with its children | `parents/<parent id>.json` | the daemon, on every change to any child | every tool call and the topology flush | temp file, then rename (`saveParent`, `src/core/registry.ts:94`) | one CLI path (`src/cli.ts:135`), and a parent crossing (`src/core/parent-crossing.ts:498`) |
| Archive of exited children | `parents/<parent id>/exited/<child id>.json` and `index.json` | the daemon's prune, hourly | resume by name, `resolve`, the child-file verdict | temp file, then rename, mode 0600 (`writeAtomic`, `src/core/exited.ts:70`) | none |
| Knowledge entry | `knowledge/<digest>.json` | the daemon, when it first sees a session and when an agent writes a description | a search, and a resume that reads the card | temp file, then rename, mode 0600 (`putKnowledge`, `src/core/store/files/store.ts`) | none |
| Outbox | `outbox/<parent id>.json` | the daemon, on every event offered and every receipt read | the parent's adapter, through the daemon | the daemon writes a temp file, then renames it over the whole file (`Outbox.save`, `src/core/outbox.ts:69`) | none |
| Spool | `spool/<parent id>.jsonl` | the daemon | the watcher, on every pass (`tailSpool`, `src/core/watcher.ts:1602`) | one appended line | none |
| Relay record, one per far child | `relay/children/<child id>.json` | the daemon, on each report pushed and receipt read | the far machine's relay, the claim lookup | temp file, then rename (`writePrivate`, `src/core/relay-records.ts:168`) | none: `bellwether relay-register` and `relay-cleanup` send the record to the daemon ([#486](https://github.com/elecnix/bellwether/issues/486)) |
| Relay outbox, one file per report | `relay/outbox/<receipt>.json` | the daemon | the parent's daemon, once per collection | temp file, then rename | none |
| Each parent's child list on the far machine | `relay/parents/<parent id>.json` | the daemon, on each subscription | the daemon that serves the parent's record | temp file, then rename | none |
| What each remote host last did | `relay/hosts.json` | the daemon, on each link event | `doctor`, the next daemon | the daemon writes a temp file, then renames it over the whole file (`writeMemory`, `src/daemon/relay-links.ts:1178`) | none |
| Workflow record and journal | `workflows/<workflow id>/workflow.json` and `journal.jsonl` | the daemon, at each step a workflow marks, spawns or settles | the daemon, when it replays or resumes a workflow | temp file, then rename, mode 0600, for the record; one appended line for the journal, and a line a crash left half written reads as nothing | none |
| Peer books, one per address | `peers/<address>.json` | the daemon, on a freeing or an `agent_peer` link | `peer_send`, the daemon that serves the address | temp file, then rename, mode 0600 | none |
| Observer records | `observers/<name>.json` | a person's `observer add`; the daemon reads each push | the daemon | temp file, then rename, mode 0600 | the CLI, while a daemon runs |
| Locks | `locks/<key>.lock` | any process, for the length of one act | resume, restart, move, retire | `open` with `O_EXCL`, mode 0600 (`src/core/child-lock.ts:65`) | any process |
| Daemon lock and start marker | `daemon.lock`, `daemon.starting` | a client starting a daemon | every client | `open` with `O_EXCL`, then a rewrite (`src/daemon/lock.ts:169`) | any client |
| Drain record | `drained.json` | `bellwether drain` | the next client | temp file, then rename | one process |
| Last prune, machine id | `hygiene.json`, `machine-id` | the daemon; a first start | `doctor`; every daemon | temp file, then rename; one write | none |
| Briefs, MCP configurations, Claude settings | `prompts/`, `mcp/`, `claude-settings/` | the spawn or resume that starts a child | the harness and the model | a plain write, mode 0600 | none |
| Append-only logs | `daemon.log`, `retire.log`, `move.log`, `restart.log`, `teleport.log`, `logs/ssh/` | the daemon and its acts | a person, `doctor` | one appended line, rotated at 1 MiB | each daemon |
| Granted secrets | `secrets/<child id>/<NAME>` | the child's adapter | the child's shell | a plain write, mode 0600 | none |
| Session files a move copies | `move-imports/<child id>.json` | the daemon at a crossing's destination | the same crossing's rollback | temp file, then rename | none |

### Promises backend 1 already keeps

For every call that changes one file, the temp-file-and-rename write keeps the atomicity and visibility promises. Most calls do. One outbox is a file rewritten whole, which keeps the same two promises at a cost the next section measures. A report goes to the spool as one appended line, which gives ordering. When an append stops partway, it can leave a line without its newline. The next append starts with a newline when the file lacks a final one, so that half line stays on a line of its own and never joins the next report ([#485](https://github.com/elecnix/bellwether/issues/485)). A peer book, an observer record and the machine id are single files with a rename each. Each keeps the same promises.

A workflow's journal is one appended line per entry, and a line a crash left half written reads as nothing, so the next entry starts a line of its own.

No call of backend 1 asks the disk to sync, so a machine that loses power in the middle of a write can lose that write in any family of records. Backend 2 changes that, because SQLite with `synchronous = FULL` keeps every acknowledged commit through a power loss ([#448](https://github.com/elecnix/bellwether/issues/448)).

The archive writes its entry and then its index. A crash between the two leaves the index short of an entry, and the next read repairs it. So the call promises repairability rather than atomicity, and the recovery read in `exitedIndex` already performs it. A resume writes the record and then drops the archive entry, which leaves a child in both places after a crash, where every reader prefers the record.

### The extraction step

The interface is a module boundary, and the JSON files keep their format and their names. Inside the boundary, three things change. `relay-register` and `relay-cleanup` move behind the daemon, so one process writes the home. `doctor` and the child-file verdict read through the interface rather than opening files themselves. Its cursor counts bytes instead of UTF-16 characters, which closes the first spool defect below. The second, a torn append that joins the next report, had its own entry in [#485](https://github.com/elecnix/bellwether/issues/485), because a reader that halts at an incomplete line leaves it there for that join. The writer now repairs it.

This backend keeps two costs that matter at scale. A whole file remains the unit of a write. A child's status change parses the parent record and serialises it again, so its cost grows with every other child in that record, live or not. Second, one act that writes two files can leave them disagreeing after a crash. Each two-file act carries its own repair rule, reasoned about by hand.

## The cost of each backend

These figures come from `scripts/storage-bench.ts`, run on a MacBook against a copy of a real home and a synthetic scale-up of that copy. Any reader can take the same numbers on another machine, because the repository contains that script.

Repeat runs of the same setup differ by a few tenths of a millisecond, and each figure below is the median of twenty.

The benchmark commits with `synchronous = NORMAL`, which is what its table says. Backend 2 specifies `FULL`, which takes 0.06 ms per commit instead of 0.02 ms and keeps every acknowledged commit through a power loss.

| Measure | Backend 1, the files | Backend 2, SQLite | At a hundred times the parents |
| --- | --- | --- | --- |
| One child update, on the widest record (1.5 MB, 358 children) | 5.83 ms | 0.02 ms | 0.02 ms |
| `listParents`, 122 parents and 396 children | 4.40 ms | 0.69 ms | 131 ms, against 617 ms |
| The topology a write triggers, 122 parents | 9.89 ms, built twice | 3.74 ms, built once | 774 ms, against 1.4 s |
| A change delta for the topology, read from the store | not applicable | under 0.01 ms | under 0.01 ms |
| One outbox event offered, over a 987 KiB outbox | 1.72 ms | 0.04 ms | 0.06 ms |
| Reading what is new in a 969 KiB spool | 0.65 ms, and the reader loads the whole file | 0.04 ms, reading only new rows | 0.04 ms |
| 50 status changes and the flush that follows | 359 ms of writes, then 1.77 s for the flush | 0.35 ms for all fifty, and the flush reads their ids | not measured |
| Importing the home on first start | not applicable | 17 to 34 ms | 2.1 s |

That column at a hundred times the parents also puts every session of the larger fleet on one machine, which is the pessimistic case. Note that this machine writes faster than the one behind issue [#448](https://github.com/elecnix/bellwether/issues/448), where the same record took a median 20.42 ms, so read the ratios between a whole-record write and a row write rather than the absolute figures. With 130 machines at 133 agents each, every machine stays near today's size.

A faster backend does not remove two costs on that table. A whole topology snapshot still walks every child, and at a hundred times the parents it takes 774 ms. A change log means the daemon builds a snapshot only when a session's first hello asks for one, and each write instead flushes a few entries of the log.

Storage grows too: 4.8 MB against 1.6 MB of registry in the benchmark, because backend 2 contains the outbox rows and stores each document whole.

### The fleet at a hundred times the agents

The 133 herdr agents of today's fleet run on six machines, and one machine holds 131 of them. Across the fleet, only 13 of its 535 child records still run. A hundred times that is 13,300 agents.

One machine's store does not grow with that number. It grows with the sessions and children that machine runs, plus a week of archive, which the prune bounds.

One graph does grow with it, and the storage engine meets a limit there that belongs to another design. For each machine that runs a live child of a local parent, the relay opens one connection, and the topology view reads every peer. On 100 machines at 133 agents each:

- A mesh of connections from every machine to every machine is 4,950 links. A link whose children have all exited still costs 70 to 86 MB today (issue [#446](https://github.com/elecnix/bellwether/issues/446)), so the mesh costs 340 to 425 GB.
- Connection by live work rather than by record, which is [#446](https://github.com/elecnix/bellwether/issues/446)'s decision, is about 400 links at four live children per machine whose parent sits elsewhere, so 28 to 34 GB.
- A view that fetches every peer's full snapshot every second at 133 agents per machine moves about 22 MB per second into one collector, and about 2.8 GB per second across the fleet.
- A view built from deltas moves what changes. This fleet showed 418 changes in 9.4 hours, about 0.012 per second, so a hundred times the agents still produces a few kilobytes per second.

The store this page declares is what makes those deltas cheap, because each change goes into a log as it commits. The link count stays [#446](https://github.com/elecnix/bellwether/issues/446)'s to decide.

## Backend 2: SQLite

`store.sqlite` is one SQLite database per home, in WAL mode. The daemon opens a connection when it starts and keeps it, and writes happen in short transactions. Every other process reads through the daemon, and the daemon alone opens the file for writing.

SQLite gives a file that contains a write-ahead log, transactions across several rows, an indexed schema, and a documented recovery from a crash at any instruction. A person can copy that file. The `sqlite3` command opens it, and the standard tooling backs it up. Node 22.18, which this package already requires, includes SQLite as `node:sqlite`, so the store runs from Node itself, with nothing extra to install. On this machine it reports SQLite 3.51.3.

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

CREATE TABLE knowledge (                  -- what an agent leaves behind (issue #501)
  key TEXT PRIMARY KEY,                   -- the harness kind and the session id
  harness TEXT NOT NULL, session TEXT NOT NULL, host TEXT NOT NULL,
  described_at TEXT, known_as_of TEXT,    -- the sort a search answers in
  data TEXT NOT NULL
) STRICT, WITHOUT ROWID;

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

That writes about 13 KB, whatever else the record contains, where the file layout writes 1.5 MB. The topology flush reads `changes` past its last sequence number, so an observer hears each event at a cost that does not grow with the fleet. A session's first hello asks for a snapshot, and one query builds it:

```sql
SELECT parent_id, child_id, name, kind, host, pane_id, state, started_at, exited_at
  FROM children ORDER BY parent_id, name, child_id;
```

### What stays a file

A path that another program opens is not state the store owns. A brief that a harness reads, the MCP configuration Claude Code takes on its command line, a child's settings file and a granted secret all stay files, with the modes they have. Metadata a reader needs, such as which brief a child has read, stays in the store.

A spawn or a resume writes these files once, and a retirement or a prune removes them. No path rewrites them in place. A later release can move a brief into the store and give it to the harness on standard input, and that belongs to a change of its own.

The daemon lock stays a file too, because it decides which process may open the store at all, and a client takes it before the store opens.

### Crash and recovery

A commit is atomic, so a crash leaves the home at the last commit, with no halfway state, and the next open replays the write-ahead log. The same transaction covers each sequence that today writes two files.

- The archive writes an entry, its index and the removal of the child's row in one commit (`archiveChild`, `src/core/exited.ts:172`).
- A resume that writes a child back into the record drops its archive entry in the same commit. `model/Retention.tla` orders the current two writes so a crash leaves the child in both places, where every reader prefers the record and the entry expires.
- A spawn commits its record, its child row and the outbox entry that waits for it together. The brief and the MCP configuration remain earlier writes, because the harness needs both files at its start.

`model/Store.tla` states backend 2's protocol and checks four properties. One daemon writes a home at a time, the rows of one change agree after a crash, the backend being served contains every committed change, and a daemon with an unknown selection in `store.json` serves nothing.

## Switching backends

The file backend stays a backend. A person changes the selection, and the store does not convert on its own. The switch has a fixed order, and `bellwether store migrate --to sqlite` runs it.

1. Stop the daemon with `bellwether drain --stop`, which leaves the next start to a client.
2. Copy every record, outbox, journal entry and relay record from the selected backend into the target, in one target transaction, and leave the source untouched.
3. Read the copies back, and compare their counts and their contents with the source.
4. Write `store.json` with the target as `backend` and the target's own `format`.
5. Start the daemon, which records the new backend in its lock and its log.

A crash before step 4 leaves the old selection, and the daemon starts on the source, which the copy never touched. A crash after step 4 leaves the target selected and already verified. The source stays on disk, complete, until a person removes it. A switch back runs the same steps with the backends reversed. `model/Store.tla` shows that a switch without the verified copy loses commits, so the interface fixes the order, and `bellwether store migrate` runs it.

Retiring the file backend, or the SQLite one, is a person's call and happens only if someone asks. Until then both stay, both pass the conformance suite, and `store.json` decides which one a home runs.

## Backup, restore and inspection

For backend 2, run `VACUUM INTO '<path>'` on a connection the daemon opens for it. With the daemon stopped, a copy of both `store.sqlite` and `store.sqlite-wal` serves the same purpose, and a copy of `store.sqlite` alone misses the log. That mistake silently loses the last commits. For backend 1, a copy of the home with the daemon stopped is the backup, which is what a person does today.

`bellwether store check` opens the selected backend through the interface. On backend 2 it runs `PRAGMA integrity_check`, and on backend 1 the archive-index repair. It prints the counts `doctor` reports today.

## The alternatives, and why not

**An append-only log with an index.** Each change is a line, and a reader replays the log. Writes go to the end of the file, and a crash loses at most an incomplete last line. A file of lines reads as easily as the spool does. Everything else is missing. Any reader that wants one child's row must build an index and maintain it. When a change touches several rows, it becomes several lines that a crash can split, so the log needs commit records of its own. The log also grows without bound, so it needs compaction, and compaction is a second writer.

A log with an index, commit records and compaction is a database with less documentation. It suits the spool, which is what the journal table is, and it does not suit the registry.

**A server the daemon talks to.** Postgres or a server process on the machine puts a socket and a service between a status change and its record. Bellwether's design says a machine works on its own, with nothing else running beside it, and a remote store departs from that further. It makes a child's record depend on a network the child's machine may lack, in a system whose relay exists because one machine contacts another only when someone asks.

**One store for the fleet.** The relay's design, and [#446](https://github.com/elecnix/bellwether/issues/446)'s first decision, put the registry of record on the machine that runs the child. A shared store would put every session and every child of one fleet in one database. Every daemon's write would then wait on a network round trip, and that machine would become one point of failure for a fleet whose parts work alone. Each home keeps its own file.

**An index over the JSON files.** A side index removes the scan and leaves the write. Every change would rewrite the record and then update the index. A crash between those two writes leaves the index wrong. The benchmark's row update takes 0.02 ms because it replaces about 4 KB, and a 1.5 MB rewrite would still take a whole-record write with the index in place.

**A separate daemon for storage.** The daemon already is the only writer. A second process would add a socket and a protocol, and it would open a crash window between the two. The number of writes would remain the same.

## Decisions

Nicolas decided these on 2026-11-30. He added the interface above, and the work starts there. Each entry gives what the answer requires and what it rules out.

1. **SQLite through `node:sqlite` for backend 2.** Yes. It runs inside Node, with no separate service to run, and it gives the transactions and recovery that the file layout lacks. Under this answer, the store module follows an API that is still experimental in Node 22, where a minor release can change it, so the module takes that churn. Treating the API as frozen stops being an option, and so does releasing the store without a check of the Node version. A later release can still put `better-sqlite3` behind the same module, so the answer does not rule out leaving SQLite.
2. **The daemon as the home's only writer**, with `relay-register`, `relay-cleanup` and the CLI's `saveParent` moved onto the socket. Yes. The daemon alone then opens the store for writing, and no process writes the home beside it, which the interface requires. Under this answer, three command-line paths need a daemon request, and they fail when no daemon answers. The direct file write stops being a fallback for a machine whose daemon is down.
3. **The declared interface, with two selectable backends.** Yes, and it supersedes the earlier plan to keep the JSON layout as an export written on a drain. Under this answer, the file backend stays a real backend behind the interface, `store.json` selects it, and a home can run either. The interface extraction comes first, and a shortcoming found behind the interface becomes a change to the interface rather than a workaround in one backend. The answer requires a conformance suite that runs against both backends, and it requires `relay-register` and `relay-cleanup` to move behind the daemon before either backend can claim the sole-writer promise. Retiring the file backend stops being part of the plan, and so does writing the JSON layout as an export on a clean stop.
4. **Backups.** Document `VACUUM INTO` for backend 2 and a stopped-daemon copy of the home for backend 1. Whether Bellwether runs backups itself, and how often, is a person's call. Under this answer, a backup needs the running daemon, or a stopped daemon and the backend's own files. The one-file copy that a JSON home allows stops being a backup for backend 2.
5. **Retention.** The archive keeps a week and the outbox a day. I recommend the same week for the journal, since a store makes a longer horizon cheap and the journal grows with each report. The constant belongs in `hygiene.ts` with the others. Under this answer, a week of report text remains on disk. An unbounded history, which is what the spool keeps today, stops, and the default horizon becomes a week.
6. **Where the state goes.** `~/.bellwether/store.json` carries the selection, and the selected backend keeps its state in the same home: `parents/`, `outbox/`, `spool/` and `relay/` for backend 1, and `store.sqlite` for backend 2. Both honour `BELLWETHER_HOME`. XDG or `Library/Application Support` would split the home in two for no gain, and every path in the codebase and in a person's habits already points at the home. Under this answer, a database shares a directory that also holds briefs and logs. The XDG split stops being an option, and so does any tooling that expects a database outside the home.
7. **Order of work.** Work starts with the interface over the files, and that step leaves behavior as it is. Under this answer, five pull requests come before the store shows its first measured gain, and the interface exists before SQLite does. A single-step replacement stops being an option, and so does quoting the row timings as measured before step 2 merges.
8. **The defects this survey found.** File them as issues of their own rather than fix them inside the interface extraction, except the spool's byte offset, which the extraction fixes because the interface's report cursor requires it. The torn append that joins the next report needs a repair at the writer, and [#485](https://github.com/elecnix/bellwether/issues/485) records it. Under this answer, six issues need triage, and four defects keep biting on backend 1 until someone repairs them. Relay records still have two writers. The outbox is still rewritten whole per event. The spool is still read whole per pass. [#487](https://github.com/elecnix/bellwether/issues/487) has since made the records private. One pull request that both repairs the defects and changes the backend stops being an option.

## Defects found in the survey

1. **The spool offset counts characters and the check compares bytes.** `tailSpool` records `content.length`, a count of UTF-16 code units, as `spoolOffset` (`src/core/watcher.ts:1612`), and `parentFacts` compares that number with the file's size in bytes (`src/core/hygiene.ts:238`). Every parent record here that records an offset stands 2 to 766 characters short of its spool's byte size. A parent whose spool contains any character outside ASCII keeps `spoolUnread` set for as long as the record exists, and the prune cannot remove that record. The mismatch also moves the point where the next read begins.
2. **A torn append takes the next report with it.** The daemon both writes and reads the spool, in one process and synchronously, so a read cannot fall inside an append. An append that stops partway still leaves its bytes without a newline. The next report appends after them, and one line then contains both reports. `tailSpool` cannot parse that line. It logs `ignored an unreadable spool line` and moves past it, so neither report reaches the parent. The sender of the second report can believe it arrived, because the error from the failed append went to the caller that made it. `spoolHasReceipt` cannot parse the joined line either, so it would accept a retry, and a sender told the report arrived has no reason to make one. [#485](https://github.com/elecnix/bellwether/issues/485) records the mechanism with the code reading. Since that repair, an append to a file without a final newline writes one first. The half line then sits on a line of its own, and the next report reads whole. A retry under the same receipt goes through, because nothing parses a receipt out of half a line. For each line it cannot parse, `daemon.log` gives the spool file and byte range, and the child, status and receipt that the line still names.
3. **A relay record can lose a write.** `bellwether relay-register` and `relay-cleanup` read a record, change it and rewrite it whole (`src/cli.ts:933`, `:999`), and the daemon does the same for pushed messages and grants. A cleanup that runs while the daemon records a message loses one of the two writes. [#486](https://github.com/elecnix/bellwether/issues/486) moved both verbs behind the daemon socket, so the daemon is now the record's only writer, and `model/RelayRecord.tla` shows how the old code let a cleanup undo an acknowledgement.
4. **The outbox rewrites its whole file on every event.** One outbox here is 1 MB, and the daemon writes it again each time an event arrives or a receipt comes back, at 1.72 to 4.16 ms a write.
5. **The spool grows without bound.** No pass compacts it, and the watcher reads all of it on every pass. One spool here is 686 KB, and a pass reads that in 0.65 ms.
6. **Parent records, outboxes and spools are world readable.** `saveParent` and `Outbox.save` take the default mode, 0644 on this machine, and the directories do too. These files contain report texts and messages between sessions. The archive and the relay records already use 0600, so the intent exists. [#487](https://github.com/elecnix/bellwether/issues/487) repaired it. The store now writes a parent record, an outbox and a spool at 0600 in a 0700 directory whatever the umask, and each write narrows the file it replaces or appends to. A file nothing writes again keeps its old mode, so the daemon narrows the home, those three directories and every file and directory in them at its start, and logs how many paths it changed.

## The plan

1. **The interface, over the files.** `src/core/store/` declares the calls, the promises and the backend selection, and backend 1 serves them over today's JSON files. `doctor`, the relay verbs and the CLI's `saveParent` come behind the daemon. The spool cursor counts bytes. A reader that halts at an incomplete line does not close the torn append, so [#485](https://github.com/elecnix/bellwether/issues/485) repairs it at the writer. Its behavior matches today's, and every test passes with the same expectations.
2. **Backend 2, behind the interface.** The SQLite backend serves the same calls, with the schema above, and passes the same conformance suite. Targeted reads and writes, and the change log for the topology, arrive inside it.
3. **Migration.** `bellwether store migrate` copies a home into the selected target and verifies the copy. It then writes the selection, in the order this page gives.
4. **The switch.** A machine runs backend 2 by default for new homes, and an existing home switches with `bellwether store migrate --to sqlite`. Backend 1 stays selectable and complete.
5. **The fleet.** Roll the switch across the machines, one at a time, with `doctor` showing the backend each one serves.

Steps 1 and 2 leave the wire between a session and the daemon as it is. Step 1 adds daemon requests for the three paths that wrote files, so it brings `FEATURES` entries with its pull request.
