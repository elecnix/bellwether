// Tier 1: a job a session sets for itself or for one of its own children
// (docs/design/scheduled-spawns.md, "A job an agent sets for itself", issue
// #809). The group's jobs share one current agent, a tick starts a replacement
// only with proof that it ended, and without respawn that proof ends the job.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type { HerdrClient } from '../../src/core/herdr-client.ts';
import { addJob, checkDraft, groupJobs, recordTick, jobsVisibleTo } from '../../src/core/schedules.ts';
import { emptyParent, readParent, saveParent, updateChild, upsertChild } from '../../src/core/registry.ts';
import { runJobTick, type TickDeps, type SpawnRequest } from '../../src/core/schedule-tick.ts';
import { endOwnedJobs } from '../../src/core/schedule-end.ts';
import { respawnLine } from '../../src/core/schedule-leave.ts';
import { openStore } from '../../src/core/store/index.ts';
import type { Store } from '../../src/core/store/interface.ts';
import type { JobDraft, JobRecord } from '../../src/core/schedule-types.ts';
import type { ChildRecord, ParentRecord } from '../../src/core/types.ts';
import type { Liveness } from '../../src/core/ancestry.ts';

const AT = Date.parse('2026-12-04T15:00:00.000Z');
const HOUR = 3_600_000;

let serial = 0;
function record(extra: Partial<ParentRecord> = {}): ParentRecord {
  serial += 1;
  return saveParent({ ...emptyParent('pi', `group-owner-${serial}`, '/work', { host: 'local', herdrSocket: '/scratch/herdr.sock' }), ...extra });
}

function child(id: string, extra: Partial<ChildRecord> = {}): ChildRecord {
  const at = new Date(AT).toISOString();
  return { id, name: id, kind: 'pi', harness: 'pi', paneId: `w1:${id}`, host: 'local', origin: 'spawn', startedAt: at, lastStatus: 'idle', statusChangedAt: at, lastBusyAt: at, depth: 1, session: { kind: 'path', value: `/sessions/${id}.jsonl` }, ...extra };
}

interface World {
  store: Store;
  deps: TickDeps;
  spawns: SpawnRequest[];
  sends: { to: string; id: string }[];
  connected: { parentId: string; childId?: string; connectedAt: string }[];
  transcripts: Set<string>;
}

function world(): World {
  const store = openStore(fs.mkdtempSync(path.join(os.tmpdir(), 'bellwether-group-')));
  const out: World = { store, spawns: [], sends: [], connected: [], transcripts: new Set(), deps: undefined as unknown as TickDeps };
  out.deps = {
    store,
    now: () => AT,
    parents: () => listed(),
    liveness: (): Liveness => ({ connected: out.connected, watched: [] }),
    clientFor: async () => ({ paneList: async () => [], agentList: async () => [], workspaceList: async () => [] }) as unknown as HerdrClient,
    archived: () => undefined,
    transcriptExists: (ref) => out.transcripts.has(ref.session),
    spawn: async (request) => {
      out.spawns.push(request);
      const id = `c-new-${out.spawns.length}-${serial}`;
      upsertChild(request.owner.id, child(id, { name: request.name }));
      out.connected.push({ parentId: request.owner.id, childId: id, connectedAt: new Date(AT).toISOString() });
      return { childId: id, session: `/sessions/${id}.jsonl` };
    },
    send: async (request) => {
      out.sends.push({ to: request.child?.id ?? '', id: request.id });
      return 'pushed';
    },
    notify: () => undefined,
  };
  return out;
}

const records = new Set<string>();
function listed(): ParentRecord[] {
  return [...records].map((id) => readParent(id)).filter((entry): entry is ParentRecord => Boolean(entry));
}

function known(entry: ParentRecord): ParentRecord {
  records.add(entry.id);
  return entry;
}

function draft(owner: string, name: string, extra: Partial<JobDraft> = {}): JobDraft {
  return { name, owner, schedule: { every: '1h' }, until: 'never', spawn: { kind: 'pi', cwd: '/work' }, brief: 'Do the task again.', retireWhen: 'it is done', tickText: `Do ${name}.`, ...extra };
}

/** A session that is a child of `holder`, with its own record, which set `names` as self jobs. */
function selfSession(w: World, names: string[], options: { respawn?: boolean; exited?: boolean } = {}): { holder: ParentRecord; own: ParentRecord; jobs: JobRecord[] } {
  const holder = known(record());
  const self = `c-self-${serial}`;
  upsertChild(holder.id, child(self, options.exited ? { exitedAt: new Date(AT - 1000).toISOString() } : {}));
  const own = known(record({ childId: self }));
  const jobs = names.map((name) =>
    addJob(w.store, draft(own.id, name, {
      target: 'self',
      group: own.id,
      ...(options.respawn ? { respawn: true } : {}),
      self: { harness: 'pi', kind: 'pi', session: `/sessions/${self}.jsonl`, cwd: '/work' },
      current: { childId: self, holder: holder.id, spawnedAt: new Date(AT - HOUR).toISOString(), tick: 0 },
    }), AT - HOUR),
  );
  return { holder, own, jobs };
}

async function tick(w: World, job: JobRecord): Promise<JobRecord> {
  const due = w.store.job(job.id) as JobRecord;
  const outcome = await runJobTick(w.deps, due, { dueAt: AT, covers: 1 });
  return w.store.job(job.id)?.state === 'active' ? recordTick(w.store, job.id, { ...outcome, now: AT + HOUR }) : (w.store.job(job.id) as JobRecord);
}

test('a job may be permanent, and a dated end may be any future date', () => {
  assert.equal(checkDraft({ until: 'never', schedule: { every: '1h' } }, AT).until, Number.POSITIVE_INFINITY);
  assert.ok(checkDraft({ until: '2030-01-01T00:00:00.000Z', schedule: { every: '1h' } }, AT).until > AT);
  assert.throws(() => checkDraft({ until: '2020-01-01T00:00:00.000Z', schedule: { every: '1h' } }, AT), /already past/);
  assert.throws(() => checkDraft({ until: 'never', schedule: { every: '1m' } }, AT), /under five minutes/);
});

test('while the session that set three jobs runs, each job ticks it and nothing spawns', async () => {
  const w = world();
  const { own, jobs, holder } = selfSession(w, ['hourly', 'daily', 'weekly']);
  w.connected.push({ parentId: own.id, childId: jobs[0]!.current!.childId, connectedAt: new Date(AT).toISOString() });
  for (const job of jobs) assert.equal((await tick(w, job)).history.at(-1)?.action, 'delivered', job.name);
  assert.equal(w.spawns.length, 0);
  assert.equal(groupJobs(w.store, own.id).length, 3);
  assert.equal(readParent(holder.id)?.children.length, 1);
});

test('without respawn, proof that the session ended ends the job and starts nothing', async () => {
  const w = world();
  const { jobs } = selfSession(w, ['hourly'], { exited: true });
  const after = await tick(w, jobs[0]!);
  assert.equal(after.state, 'ended');
  assert.equal(after.endedBy, 'agent-ended');
  assert.equal(w.spawns.length, 0);
});

test('with respawn, three jobs due together start one replacement, and every job names it', async () => {
  const w = world();
  const { holder, own, jobs } = selfSession(w, ['hourly', 'daily', 'weekly'], { respawn: true, exited: true });
  await Promise.all(jobs.map((job) => tick(w, job)));
  assert.equal(w.spawns.length, 1, 'one start');
  const current = groupJobs(w.store, own.id).map((job) => job.current?.childId);
  assert.equal(new Set(current).size, 1);
  assert.equal(w.spawns[0]!.owner.id, holder.id, 'held by the session that held the predecessor');
});

test('the replacement resumes the first session when its transcript exists, and starts from the brief when it does not', async () => {
  for (const exists of [true, false]) {
    const w = world();
    const { jobs } = selfSession(w, ['hourly'], { respawn: true, exited: true });
    if (exists) w.transcripts.add(jobs[0]!.self!.session);
    await tick(w, jobs[0]!);
    assert.equal(Boolean(w.spawns[0]?.resume), exists);
    if (exists) assert.equal(w.spawns[0]?.resume?.session, jobs[0]!.self!.session);
  }
});

test('with no session to hold it, the job record holds the replacement', async () => {
  const w = world();
  const own = known(record({ paneId: 'w1:gone' }));
  const job = addJob(w.store, draft(own.id, 'hourly', {
    target: 'self', group: own.id, respawn: true,
    self: { harness: 'pi', kind: 'pi', session: '/sessions/root.jsonl', cwd: '/work' },
    current: { childId: own.id, root: true, spawnedAt: new Date(AT - HOUR).toISOString(), tick: 0 },
  }), AT - HOUR);
  await tick(w, job);
  assert.equal(w.spawns.length, 1);
  const holder = w.spawns[0]!.owner;
  assert.equal(holder.holder, 'schedule');
  records.add(holder.id);
  assert.equal(w.store.job(job.id)?.current?.holder, holder.id);
});

test('a job on the caller\'s child starts a fresh agent from the brief, and ends without respawn', async () => {
  for (const respawn of [true, false]) {
    const w = world();
    const owner = known(record());
    upsertChild(owner.id, child(`c-t-${serial}`, { exitedAt: new Date(AT - 1000).toISOString() }));
    const job = addJob(w.store, draft(owner.id, 'watch', { target: `c-t-${serial}`, ...(respawn ? { respawn: true } : {}), current: { childId: `c-t-${serial}`, spawnedAt: new Date(AT - HOUR).toISOString(), tick: 0 } }), AT - HOUR);
    const after = await tick(w, job);
    assert.equal(w.spawns.length, respawn ? 1 : 0);
    assert.equal(w.spawns[0]?.resume, undefined);
    assert.equal(after.state, respawn ? 'active' : 'ended');
  }
});

test('the owner\'s retirement ends its jobs, except a self job with respawn', async () => {
  const w = world();
  const { own, jobs } = selfSession(w, ['once'], {});
  const again = addJob(w.store, draft(own.id, 'again', { target: 'self', group: own.id, respawn: true, self: jobs[0]!.self!, current: jobs[0]!.current! }), AT);
  await endOwnedJobs(w.deps, own.id, AT);
  assert.equal(w.store.job(jobs[0]!.id)?.state, 'ended');
  assert.equal(w.store.job(again.id)?.state, 'active');
});

test('a leaving agent\'s reply names each respawn job, and the replacement sees the group', () => {
  const w = world();
  const { own, jobs } = selfSession(w, ['hourly', 'daily'], { respawn: true });
  const line = respawnLine(w.store, { childId: jobs[0]!.current!.childId });
  assert.match(line, /hourly/);
  assert.match(line, /daily/);
  assert.match(line, /cron_remove/);
  assert.equal(respawnLine(w.store, { childId: 'c-none' }), '');
  assert.equal(jobsVisibleTo(w.store, { registryId: 'pi-other', childId: jobs[0]!.current!.childId }).length, 2);
  assert.equal(jobsVisibleTo(w.store, { registryId: own.id }).length, 2);
  assert.equal(jobsVisibleTo(w.store, { registryId: 'pi-other' }).length, 0);
});
