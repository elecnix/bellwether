// Measure what the registry costs today and what a SQLite store would cost
// for the same work, on this machine and in a directory the caller gives.
//
// It exists for `docs/storage.md`: every number there that this script can
// take is taken here, on a home copied from the live one or on a synthetic
// scale-up of it. It reads and writes only the home it is given, so copy the
// live home first, and never point it at ~/.bellwether.
//
//   node --disable-warning=ExperimentalWarning scripts/storage-bench.ts --home DIR [--records N] [--parents N] [--outbox N] [--iterations N]
//
// `--records N` clones the largest parent record's children up to N, in place,
// to stand for the record vandenberg ran with: 358 children in 1.4 MB (issue
// #448). `--parents N` copies every record until the home holds N of them,
// which is how a fleet 100 times this one looks on paper. `--outbox N` writes
// N outbox entries for the widest record's parent, each about 2 KB, to stand
// for an outbox that has held every event a session's children ever sent. The
// rewrites land in DIR, so give each run a copy of the copy, or a fresh copy.
//
// The SQLite side is the schema `docs/storage.md` proposes, with each full
// record in its `doc` column, so its sizes are comparable at a glance.
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { ChildRecord, OutboxEntry, ParentRecord } from '../src/core/types.ts';

function take(name: string): string | undefined {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

function number(name: string, fallback = 0): number {
  const value = Number.parseInt(take(name) ?? '', 10);
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

const home = take('home');
if (!home) {
  console.error('storage-bench: --home DIR is required, and it must be a copy');
  process.exit(2);
}
const resolved = path.resolve(home);
const live = path.resolve(process.env['HOME'] ?? '', '.bellwether');
if (resolved === live || resolved.startsWith(`${live}${path.sep}`)) {
  console.error(`storage-bench: ${resolved} is the live home; copy it first`);
  process.exit(2);
}
process.env['BELLWETHER_HOME'] = resolved;

const { listParents, updateChild } = await import('../src/core/registry.ts');
const { Outbox } = await import('../src/core/outbox.ts');
const { topologyDelta, topologyOf } = await import('../src/core/topology.ts');
const { outboxDir, outboxPath, parentsDir, spoolDir, spoolPath } = await import('../src/core/paths.ts');

function recordFiles(): string[] {
  return fs.readdirSync(parentsDir()).filter((file) => file.endsWith('.json'));
}

function readRecord(file: string): ParentRecord {
  return JSON.parse(fs.readFileSync(path.join(parentsDir(), file), 'utf8')) as ParentRecord;
}

function widest(): { record: ParentRecord; file: string } {
  let best: { record: ParentRecord; file: string } | undefined;
  for (const file of recordFiles()) {
    const record = readRecord(file);
    if (!best || (record.children?.length ?? 0) > (best.record.children?.length ?? 0)) best = { record, file };
  }
  if (!best) throw new Error(`no parent record under ${parentsDir()}`);
  return best;
}

function sizes(): { parents: number; children: number; live: number; bytes: number } {
  let bytes = 0;
  let children = 0;
  let running = 0;
  for (const file of recordFiles()) {
    bytes += fs.statSync(path.join(parentsDir(), file)).size;
    const record = readRecord(file);
    children += record.children?.length ?? 0;
    running += (record.children ?? []).filter((child) => !child.exitedAt).length;
  }
  return { parents: recordFiles().length, children, live: running, bytes };
}

/** Grow the widest record to `count` children, cloning a child that has exited. */
function widen(count: number): void {
  const { record, file } = widest();
  if (record.children.length >= count) {
    console.log(`the widest record already holds ${record.children.length} children`);
    return;
  }
  const template = record.children.find((child) => child.exitedAt) ?? record.children[0];
  if (!template) throw new Error('the widest record holds no child to clone');
  let n = 0;
  while (record.children.length < count) {
    n += 1;
    // The record fields are readonly, and updateChild and incarnation.ts are
    // their writers; a bench clone stands in for what those wrote.
    const bulk = structuredClone(template) as unknown as Record<string, unknown>;
    const clone = bulk as unknown as ChildRecord;
    bulk['id'] = `${template.id}-bench-${n}`;
    bulk['name'] = `${template.name}-bench-${n}`;
    bulk['paneId'] = `bench:${n}`;
    bulk['exitedAt'] = new Date(Date.parse(template.exitedAt ?? template.startedAt) - n * 60_000).toISOString();
    // A child of a long-lived session carries its messages, briefs and answered
    // dialogs, about 3.8 KB each in the record vandenberg ran (1,415,571 bytes
    // over 358 children). A clone of a small child would understate the cost.
    const at = clone.startedAt;
    bulk['messages'] = Array.from({ length: 6 }, (_, i) => ({ id: `bench-m-${n}-${i}`, from: 'parent', at, text: 'm'.repeat(120) }));
    bulk['briefs'] = [{ n: 1, file: `/tmp/bench/${clone.id}.md`, at }];
    bulk['decisions'] = [{ name: 'trust', question: 'q'.repeat(60), answer: 'Yes', keys: ['Enter'], outcome: 'accepted', decided: 'trusted the folder' }];
    record.children.push(clone);
  }
  fs.writeFileSync(path.join(parentsDir(), file), `${JSON.stringify(record, null, 2)}\n`);
  console.log(`widened one record to ${record.children.length} children`);
}

/** Copy every record until the home holds `count` parents. */
function multiply(count: number): void {
  const originals = recordFiles();
  let copy = 0;
  while (recordFiles().length < count) {
    copy += 1;
    let index = 0;
    for (const file of originals) {
      if (recordFiles().length >= count) break;
      const record = readRecord(file);
      index += 1;
      record.id = `${record.id}-bench-${copy}-${index}`;
      fs.writeFileSync(path.join(parentsDir(), `${record.id}.json`), `${JSON.stringify(record, null, 2)}\n`);
    }
  }
  console.log(`multiplied the home to ${recordFiles().length} parents`);
}

/** Rewrite one parent's outbox as `count` entries of a realistic size. */
function fillOutbox(parent: string, count: number): void {
  const at = new Date().toISOString();
  const template: Omit<OutboxEntry, 'receipt'> = {
    childId: 'bench',
    name: 'bench',
    kind: 'claude',
    paneId: 'w1:p1',
    event: 'report',
    text: 'x'.repeat(1800),
    at,
    read: true,
  };
  const entries: OutboxEntry[] = [];
  for (let i = 0; i < count; i += 1) entries.push({ ...template, receipt: `bench-${i}`, at: new Date(Date.parse(at) - (count - i) * 60_000).toISOString() });
  fs.mkdirSync(outboxDir(), { recursive: true });
  fs.writeFileSync(outboxPath(parent), `${JSON.stringify(entries, null, 2)}\n`);
  console.log(`filled ${parent}'s outbox with ${count} entries, ${(fs.statSync(outboxPath(parent)).size / 1024).toFixed(0)} KiB`);
}

/** Make a spool file of `count` report lines of a realistic size. */
function fillSpool(parent: string, count: number): void {
  fs.mkdirSync(spoolDir(), { recursive: true });
  const at = Date.now();
  const lines: string[] = [];
  for (let i = 0; i < count; i += 1) lines.push(JSON.stringify({ parentId: parent, childId: 'bench', childName: 'bench', status: 'progress', text: 'y'.repeat(1800), at: new Date(at - (count - i) * 60_000).toISOString(), seq: at - (count - i) * 60_000 }));
  fs.writeFileSync(spoolPath(parent), `${lines.join('\n')}\n`);
  console.log(`filled ${parent}'s spool with ${count} reports, ${(fs.statSync(spoolPath(parent)).size / 1024).toFixed(0)} KiB`);
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? (sorted[middle] as number) : (((sorted[middle - 1] as number) + (sorted[middle] as number)) / 2);
}

interface Timing {
  min: number;
  median: number;
  max: number;
}

function timed(fn: () => void, iterations: number): Timing {
  fn();
  const runs: number[] = [];
  for (let i = 0; i < iterations; i += 1) {
    const before = performance.now();
    fn();
    runs.push(performance.now() - before);
  }
  return { min: Math.min(...runs), median: median(runs), max: Math.max(...runs) };
}

function ms(value: number): string {
  return `${value.toFixed(2)} ms`;
}

function spread(timing: Timing): string {
  return `${ms(timing.median)} (${ms(timing.min)} to ${ms(timing.max)})`;
}

function kib(bytes: number): string {
  return `${(bytes / 1024).toFixed(0)} KiB`;
}

// The SQLite side: the schema docs/storage.md proposes.
const SCHEMA = `
CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT;
CREATE TABLE parents (
  id TEXT PRIMARY KEY, live_updated_at TEXT NOT NULL, data TEXT NOT NULL,
  spool_read_to INTEGER NOT NULL DEFAULT 0
) STRICT, WITHOUT ROWID;
CREATE TABLE children (
  parent_id TEXT NOT NULL, child_id TEXT NOT NULL, name TEXT NOT NULL, kind TEXT NOT NULL,
  host TEXT NOT NULL, pane_id TEXT, state TEXT NOT NULL, started_at TEXT NOT NULL, exited_at TEXT,
  gen INTEGER NOT NULL DEFAULT 0, data TEXT NOT NULL,
  PRIMARY KEY (parent_id, child_id)
) STRICT, WITHOUT ROWID;
CREATE INDEX child_by_name ON children (parent_id, name);
CREATE INDEX child_by_host_state ON children (host, state);
CREATE TABLE outbox (
  parent_id TEXT NOT NULL, receipt TEXT NOT NULL, child_id TEXT NOT NULL, event TEXT NOT NULL,
  at TEXT NOT NULL, read INTEGER NOT NULL DEFAULT 0, seq INTEGER NOT NULL, data TEXT NOT NULL,
  PRIMARY KEY (parent_id, receipt)
) STRICT, WITHOUT ROWID;
CREATE INDEX outbox_pending ON outbox (parent_id, read, at);
CREATE TABLE journal (
  id INTEGER PRIMARY KEY AUTOINCREMENT, parent_id TEXT NOT NULL, child_id TEXT, at TEXT NOT NULL,
  kind TEXT NOT NULL, data TEXT NOT NULL
) STRICT;
CREATE INDEX journal_pending ON journal (parent_id, id);
CREATE TABLE changes (
  seq INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT NOT NULL, parent_id TEXT, child_id TEXT
) STRICT;
CREATE TABLE relay (
  child_id TEXT PRIMARY KEY, parent_id TEXT NOT NULL, retired_at TEXT, data TEXT NOT NULL
) STRICT, WITHOUT ROWID;
`;

function openStore(file: string): DatabaseSync {
  for (const suffix of ['', '-wal', '-shm']) fs.rmSync(`${file}${suffix}`, { force: true });
  const db = new DatabaseSync(file, { timeout: 5000 });
  db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA foreign_keys = ON;');
  db.exec(SCHEMA);
  return db;
}

function importHome(db: DatabaseSync): void {
  const parentRow = db.prepare('INSERT INTO parents (id, live_updated_at, data) VALUES (?, ?, ?)');
  const childRow = db.prepare('INSERT INTO children (parent_id, child_id, name, kind, host, pane_id, state, started_at, exited_at, data) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
  const outboxRow = db.prepare('INSERT INTO outbox (parent_id, receipt, child_id, event, at, read, seq, data) VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
  db.exec('BEGIN');
  try {
    for (const file of recordFiles()) {
      const record = readRecord(file);
      const { children, ...own } = record;
      parentRow.run(record.id, record.updatedAt, JSON.stringify(own));
      for (const each of children ?? []) childRow.run(record.id, each.id, each.name, each.kind, each.host ?? 'local', each.paneId ?? null, each.exitedAt ? 'exited' : each.moving ? 'moving' : 'live', each.startedAt, each.exitedAt ?? null, JSON.stringify(each));
      const file2 = outboxPath(record.id);
      if (!fs.existsSync(file2)) continue;
      const entries = JSON.parse(fs.readFileSync(file2, 'utf8')) as OutboxEntry[];
      entries.forEach((each, index) => outboxRow.run(record.id, each.receipt, each.childId, each.event, each.at, each.read ? 1 : 0, index, JSON.stringify(each)));
    }
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

const iterations = number('iterations', 20);
const burst = number('burst', 0);
const widenTo = number('records');
const parentsTo = number('parents');
const outboxTo = number('outbox');
if (widenTo) widen(widenTo);
if (parentsTo) multiply(parentsTo);
const widestBefore = widest().record;
if (outboxTo) fillOutbox(widestBefore.id, outboxTo);
if (outboxTo) fillSpool(widestBefore.id, outboxTo);

const measured = sizes();
console.log(`home ${resolved}`);
console.log(`registry: ${measured.parents} parents, ${measured.children} children (${measured.live} live), ${kib(measured.bytes)}`);

// 1. One child update, through today's whole-record read, parse, write and rename.
const wide = widest();
const wideBytes = fs.statSync(path.join(parentsDir(), wide.file)).size;
console.log(`the widest record is ${wideBytes} bytes and ${wide.record.children.length} children`);
const liveChild = wide.record.children.find((child) => !child.exitedAt) ?? wide.record.children[0];
if (!liveChild) throw new Error('the widest record holds no child');
const setStatus = (child: ChildRecord, status: string): void => {
  (child as unknown as Record<string, unknown>)['lastStatus'] = status;
};
const todayUpdate = timed(() => updateChild(wide.record.id, liveChild.id, (child) => setStatus(child, 'idle')), iterations);

// 2. listParents, which parses every record.
const todayList = timed(() => void listParents(), iterations);

// 3. What one registry write triggers: the daemon's topology flush, built twice,
//    because topologyDelta reads the before and the after (src/core/topology.ts).
const input = { parents: listParents(), links: [], sessions: [] };
const todayTopology = timed(() => void topologyDelta({ ...input, parents: listParents() }, { ...input, parents: listParents() }), Math.max(3, Math.floor(iterations / 2)));

// 4. The outbox save, which rewrites the file on every event offered.
const outboxFiles = fs.existsSync(outboxDir()) ? fs.readdirSync(outboxDir()).map((name) => path.join(outboxDir(), name)).sort((a, b) => fs.statSync(b).size - fs.statSync(a).size) : [];
const outboxFile = outboxFiles[0];
let todayOutbox: Timing | undefined;
let outboxBytes = 0;
if (outboxFile) {
  outboxBytes = fs.statSync(outboxFile).size;
  const id = path.basename(outboxFile, '.json');
  todayOutbox = timed(() => {
    const box = Outbox.load(id);
    box.offer({ childId: 'bench', name: 'bench', kind: 'pi', paneId: 'w1:p1', event: 'idle', text: 'bench', at: new Date().toISOString() });
    box.prune();
    box.save(id);
  }, Math.max(5, Math.floor(iterations / 2)));
}

// 5. The watcher's spool tail, which reads and parses the whole file on every pass.
const spoolFiles = fs.existsSync(spoolDir()) ? fs.readdirSync(spoolDir()).map((name) => path.join(spoolDir(), name)).sort((a, b) => fs.statSync(b).size - fs.statSync(a).size) : [];
const spoolFile = spoolFiles[0];
let todaySpool: Timing | undefined;
let spoolBytes = 0;
if (spoolFile) {
  spoolBytes = fs.statSync(spoolFile).size;
  todaySpool = timed(() => {
    const content = fs.readFileSync(spoolFile, 'utf8');
    for (const line of content.split('\n')) {
      if (!line.trim()) continue;
      JSON.parse(line);
    }
  }, Math.max(5, Math.floor(iterations / 2)));
}

// The SQLite side, on the same records.
const storeFile = path.join(resolved, '.storage-bench.sqlite');
const importCost = timed(() => {
  const db = openStore(storeFile);
  importHome(db);
  db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  db.close();
}, 3);
const store = openStore(storeFile);
importHome(store);
const status = store.prepare("UPDATE children SET data = json_set(data, '$.lastStatus', ?), gen = gen + 1 WHERE parent_id = ? AND child_id = ?");
const changeChild = store.prepare('INSERT INTO changes (kind, parent_id, child_id) VALUES (?, ?, ?)');
const sqliteUpdate = timed(() => {
  const db = store;
  db.exec('BEGIN');
  status.run('idle', wide.record.id, liveChild.id);
  changeChild.run('child-changed', wide.record.id, liveChild.id);
  db.exec('COMMIT');
}, iterations);
const summaries = store.prepare("SELECT id, data, (SELECT count(*) FROM children c WHERE c.parent_id = p.id AND c.state = 'live') AS live_count, (SELECT count(*) FROM children c WHERE c.parent_id = p.id) AS total FROM parents p ORDER BY id");
const sqliteList = timed(() => {
  for (const row of summaries.all()) JSON.parse(String(row['data']));
}, iterations);
// The same topologyOf the daemon builds, over records assembled from rows.
const snapshot = store.prepare('SELECT id, data FROM parents ORDER BY id');
const snapshotChildren = store.prepare('SELECT parent_id, data FROM children ORDER BY parent_id, name, child_id');
const sqliteTopology = timed(() => {
  const below = new Map<string, ChildRecord[]>();
  for (const each of snapshotChildren.all()) {
    const parentId = String(each['parent_id']);
    const list = below.get(parentId) ?? [];
    list.push(JSON.parse(String(each['data'])) as ChildRecord);
    below.set(parentId, list);
  }
  const rebuilt = snapshot.all().map((row) => {
    const own = JSON.parse(String(row['data'])) as Omit<ParentRecord, 'children'>;
    return { ...own, children: below.get(String(row['id'])) ?? [] };
  });
  void topologyOf({ parents: rebuilt, links: [], sessions: [] });
}, Math.max(3, Math.floor(iterations / 2)));
let lastSeq = 0;
const delta = store.prepare('SELECT seq, kind, parent_id, child_id FROM changes WHERE seq > ? ORDER BY seq');
const sqliteDelta = timed(() => {
  const rows = delta.all(lastSeq);
  if (rows.length) lastSeq = Number(rows[rows.length - 1]?.['seq']);
}, iterations);
const outboxInsert = store.prepare('INSERT INTO outbox (parent_id, receipt, child_id, event, at, read, seq, data) VALUES (?, ?, ?, ?, ?, 0, ?, ?)');
const outboxMark = store.prepare("UPDATE outbox SET read = 1, data = json_set(data, '$.read', 1) WHERE parent_id = ? AND receipt = ?");
let receiptSeq = Date.now();
const sqliteOutbox = timed(() => {
  const receipt = `bench-${(receiptSeq += 1)}`;
  store.exec('BEGIN');
  outboxInsert.run(wide.record.id, receipt, 'bench', 'idle', new Date().toISOString(), receiptSeq, JSON.stringify({ receipt, childId: 'bench', text: 'z'.repeat(1800) }));
  outboxMark.run(wide.record.id, receipt);
  store.exec('COMMIT');
}, Math.max(5, Math.floor(iterations / 2)));
const journalAppend = store.prepare('INSERT INTO journal (parent_id, child_id, at, kind, data) VALUES (?, ?, ?, ?, ?)');
const journalTail = store.prepare('SELECT id, data FROM journal WHERE parent_id = ? AND id > ? ORDER BY id LIMIT 100');
let readTo = 0;
const sqliteJournal = timed(() => {
  journalAppend.run(wide.record.id, 'bench', new Date().toISOString(), 'report', JSON.stringify({ text: 'z'.repeat(1800), seq: Date.now() }));
  const rows = journalTail.all(wide.record.id, readTo);
  for (const row of rows) JSON.parse(String(row['data']));
  if (rows.length) readTo = Number(rows[rows.length - 1]?.['id']);
}, Math.max(5, Math.floor(iterations / 2)));
// A burst of status changes, the way a watcher pass or a fleet's exits arrive:
// today each one rewrites its whole record and the daemon's flush rebuilds the
// topology twice; here each one is a row, and the flush reads what changed.
if (burst) {
  const pool = wide.record.children.filter((child) => !child.exitedAt).length >= burst ? wide.record.children.slice(0, burst) : listParents().flatMap((parent) => parent.children.slice(0, 1)).slice(0, burst);
  const todayBurst = timed(() => {
    for (const child of pool) updateChild(wide.record.id, child.id, (each) => setStatus(each, each.lastStatus === 'idle' ? 'working' : 'idle'));
    void topologyDelta({ ...input, parents: listParents() }, { ...input, parents: listParents() });
  }, 1);
  const burstUpdate = store.prepare("UPDATE children SET data = json_set(data, '$.lastStatus', ?), gen = gen + 1 WHERE parent_id = ? AND child_id = ?");
  const burstChange = store.prepare('INSERT INTO changes (kind, parent_id, child_id) VALUES (?, ?, ?)');
  const burstDelta = store.prepare('SELECT seq, kind, parent_id, child_id FROM changes WHERE seq > ? ORDER BY seq');
  const todayFirst = performance.now();
  for (const child of pool) updateChild(wide.record.id, child.id, (each) => setStatus(each, each.lastStatus === 'idle' ? 'working' : 'idle'));
  const todayWrites = performance.now() - todayFirst;
  const first = performance.now();
  store.exec('BEGIN');
  for (const child of pool) {
    burstUpdate.run('idle', wide.record.id, child.id);
    burstChange.run('child-changed', wide.record.id, child.id);
  }
  store.exec('COMMIT');
  const rows = burstDelta.all(lastSeq);
  if (rows.length) lastSeq = Number(rows[rows.length - 1]?.['seq']);
  const sqliteBurst = performance.now() - first;
  console.log('');
  console.log(`${pool.length} status changes: today ${ms(todayWrites)} to write, then one flush of ${ms(todayBurst.median)} over the whole fleet; SQLite ${ms(sqliteBurst)} for every write and the ${rows.length} changes the flush reads`);
}

store.exec('PRAGMA wal_checkpoint(TRUNCATE)');
const storeBytes = fs.statSync(storeFile).size;
const outboxRows = Number(store.prepare('SELECT count(*) AS n FROM outbox').get()?.['n'] ?? 0);
store.close();

console.log('');
console.log('| operation | today, JSON files | SQLite, WAL, synchronous=NORMAL |');
console.log('| --- | --- | --- |');
console.log(`| one child update | ${spread(todayUpdate)} | ${spread(sqliteUpdate)} |`);
console.log(`| listParents | ${spread(todayList)} | ${spread(sqliteList)} |`);
console.log(`| the topology a write triggers | ${spread(todayTopology)}, built twice | ${spread(sqliteTopology)}, built once; a delta read is ${spread(sqliteDelta)} |`);
if (todayOutbox) console.log(`| outbox, offer one event | ${spread(todayOutbox)} over ${kib(outboxBytes)} | ${spread(sqliteOutbox)} as one row |`);
if (todaySpool) console.log(`| spool, read what is new | ${spread(todaySpool)} over ${kib(spoolBytes)} | ${spread(sqliteJournal)} as rows past a watermark |`);
console.log(`| importing the home | n/a | ${spread(importCost)} for ${measured.parents} parents and ${measured.children} children |`);
console.log('');
console.log(`at rest: ${kib(storeBytes)} in one SQLite file for ${measured.parents} parents, ${measured.children} children and ${outboxRows} outbox rows; the JSON registry is ${kib(measured.bytes)}, the largest outbox ${kib(outboxBytes)} and the largest spool ${kib(spoolBytes)}`);
