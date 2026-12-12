// Tier 2: a session schedules, lists and ends its jobs through the daemon,
// and a person does the same from the shell (issue #630). The daemon alone
// writes the job store, refuses before it writes, and tells the owner when a
// person acted on its job.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { emptyParent, readParent, saveParent, upsertChild } from '../../src/core/registry.ts';
import { parentId } from '../../src/core/paths.ts';
import type { ChildRecord } from '../../src/core/types.ts';
import { store } from '../../src/core/store/index.ts';
import { DaemonClient, daemonCron } from '../../src/daemon/client.ts';
import { startDaemon } from '../../src/daemon/server.ts';
import { startFakeHerdr } from '../fixtures/fake-herdr.ts';
import { fakeWorld } from '../fixtures/fake-world.ts';
import { isolate } from '../fixtures/isolated.ts';

function setEnv(t: test.TestContext, name: string, value: string): void {
  const saved = process.env[name];
  process.env[name] = value;
  t.after(() => {
    if (saved === undefined) delete process.env[name];
    else process.env[name] = saved;
  });
}

/** Every file under a directory, read as text, so a case can find the notice its owner was sent. */
function textUnder(dir: string): string {
  if (!fs.existsSync(dir)) return '';
  return fs.readdirSync(dir, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile()).map((entry) => fs.readFileSync(path.join(entry.parentPath, entry.name), 'utf8')).join('\n');
}

async function session(t: test.TestContext) {
  const { root, home } = isolate(t, 'bellwether-cron-tools-');
  const fake = await startFakeHerdr({ respond: (request) => fakeWorld('w1').respond(request) });
  setEnv(t, 'HERDR_SOCKET_PATH', fake.socketPath);
  t.after(() => fake.stop());
  const socketPath = path.join(home, 'daemon.sock');
  const daemon = await startDaemon({ socketPath, home, pruneEveryMs: false });
  t.after(() => daemon.close());
  const id = `parent-${path.basename(root)}`;
  saveParent(emptyParent('claude-code', id, root, { paneId: 'w1:p0', workspaceId: 'w1' }));
  const parent = await DaemonClient.connect({ harness: 'claude-code', session: id, cwd: root, host: os.hostname(), paneId: 'w1:p0', depth: 0, herdrSocket: fake.socketPath }, { socketPath, home, spawn: false });
  t.after(() => parent.close());
  const until = new Date(Date.now() + 7 * 86_400_000).toISOString();
  const job = { name: 'nightly-triage', every: '1h', until, brief: 'Triage the issues.', tick_text: 'Triage what arrived.', retire_when: 'nothing is left to triage', kind: 'claude', cwd: root };
  return { root, home, socketPath, parent, job, until };
}

test('a session adds a job, lists it, is refused the same name, replaces it, and ends it', async (t) => {
  const { parent, job, until } = await session(t);
  const added = await parent.tool('cron_add', job);
  assert.match(added, /^Scheduled job nightly-triage \(j-[0-9a-f]{8}\): every 1h, until /);
  const [record] = store().jobs();
  assert.equal(record?.spawn.kind, 'claude');
  assert.equal(record?.spawn.machine, undefined, 'a job on this machine names none');

  assert.match(await parent.tool('cron_list', {}), new RegExp(`nightly-triage \\(${record?.id}\\): active, every 1h, until ${until}, next due `));
  await assert.rejects(parent.tool('cron_add', job), new RegExp(`already has a job named nightly-triage \\(${record?.id}\\), active, on every 1h until ${until}\\. Pass replace: true`));
  assert.equal(store().jobs().length, 1, 'a refusal writes nothing');

  const replaced = await parent.tool('cron_add', { ...job, every: '2h', replace: true });
  assert.match(replaced, /^Replaced job nightly-triage/);
  assert.deepEqual(store().jobs().map((entry) => [entry.id, 'every' in entry.schedule ? entry.schedule.every : '']), [[record?.id, '2h']], 'the same id, on the new schedule');

  assert.match(await parent.tool('cron_remove', { name: 'nightly-triage' }), /^Ended job nightly-triage .*\nIt had no agent to tell\./);
  assert.equal(store().job(record?.id ?? '')?.state, 'ended');
  assert.equal(store().job(record?.id ?? '')?.endedBy, 'remove');
  assert.match(await parent.tool('cron_list', {}), /nightly-triage \(j-[0-9a-f]{8}\): ended, every 2h, until .*, ended .* by remove\./);
});

test('agent_spawn\'s refusals reach cron_add before anything is written', async (t) => {
  const { parent, job, root } = await session(t);
  await assert.rejects(parent.tool('cron_add', { ...job, kind: 'no-such-harness' }), /no-such-harness/);
  await assert.rejects(parent.tool('cron_add', { ...job, cwd: path.join(root, 'missing') }), /does not exist on this machine/);
  await assert.rejects(parent.tool('cron_add', { ...job, cwd: 'relative' }), /absolute path/);
  await assert.rejects(parent.tool('cron_add', { ...job, every: '2m' }), /under five minutes/);
  assert.deepEqual(store().jobs(), []);
});

test('a person lists, ends and resumes a job from the shell, and its owner hears which command did it', async (t) => {
  const { parent, job, home, socketPath } = await session(t);
  await parent.tool('cron_add', job);
  const [record] = store().jobs();
  const options = { socketPath, home, spawn: false };
  assert.match(await daemonCron({ op: 'list', by: 'bellwether cron list' }, options), new RegExp(`nightly-triage \\(${record?.id}\\): active`));

  store().updateJob(record?.id ?? '', (entry) => ({ ...entry, state: 'paused' }));
  assert.match(await daemonCron({ op: 'resume', job: 'nightly-triage', by: 'bellwether cron resume nightly-triage' }, options), /^Resumed job nightly-triage/);
  assert.equal(store().job(record?.id ?? '')?.state, 'active');

  assert.match(await daemonCron({ op: 'remove', job: record?.id ?? '', by: `bellwether cron remove ${record?.id}` }, options), /^Ended job nightly-triage/);
  assert.equal(store().job(record?.id ?? '')?.state, 'ended');
  const told = textUnder(home);
  assert.match(told, /a person on this machine resumed it with `bellwether cron resume nightly-triage`/);
  assert.match(told, new RegExp(`a person on this machine ended it with \`bellwether cron remove ${record?.id}\``));
  await assert.rejects(daemonCron({ op: 'remove', job: 'no-such-job', by: 'bellwether cron remove no-such-job' }, options), /this machine has no job "no-such-job"/);
});

test('a stop that cron_remove or the shell asks for is agent_stop without force, so a working agent keeps running', async (t) => {
  const { parent, job, home, socketPath, root } = await session(t);
  await parent.tool('cron_add', job);
  const [record] = store().jobs();
  const ownerId = `claude-code-${`parent-${path.basename(root)}`}`;
  const now = new Date().toISOString();
  const working = (id: string): ChildRecord => ({ id, name: id, kind: 'claude', harness: 'claude', paneId: 'w1:p7', host: 'local', origin: 'spawn', startedAt: now, lastStatus: 'working', statusChangedAt: now, lastBusyAt: now, depth: 1, cwd: root }) as unknown as ChildRecord;
  const owner = readParent(ownerId) ?? readParent(parentId(`claude-code`, `parent-${path.basename(root)}`));
  assert.ok(owner, 'the session has a registry record');
  upsertChild(owner.id, working('c-1'));
  store().updateJob(record?.id ?? '', (entry) => ({ ...entry, current: { childId: 'c-1', spawnedAt: now, tick: 1 } }));
  assert.match(await parent.tool('cron_remove', { name: 'nightly-triage', stop_agent: true }), /c-1 is working, so agent_stop refused to close it\./);
  assert.ok(readParent(owner.id)?.children.some((entry) => entry.id === 'c-1' && !entry.retireRequestedAt), 'the working agent keeps running, with no retirement asked');

  await parent.tool('cron_add', { ...job, replace: true });
  const options = { socketPath, home, spawn: false };
  assert.match(await daemonCron({ op: 'remove', job: 'nightly-triage', stopAgent: true, by: 'bellwether cron remove nightly-triage --stop-agent' }, options), /c-1 is working, so agent_stop refused to close it\./);
  assert.ok(readParent(owner.id)?.children.some((entry) => entry.id === 'c-1' && !entry.retireRequestedAt));
});

test('a session sets three jobs for itself, and they share one agent whose tick arrives as an event', async (t) => {
  const { parent, job, root } = await session(t);
  const events: string[] = [];
  parent.onEvents((entries) => events.push(...entries.map((entry) => entry.text)));
  const self = { target: 'self', until: 'never', tick_text: 'Triage what arrived.', retire_when: 'nothing is left to triage' };
  for (const [name, every] of [['hourly', '1h'], ['daily', '1d'], ['weekly', '7d']] as const) {
    const added = await parent.tool('cron_add', { ...self, name, every, ...(name === 'weekly' ? { respawn: true, brief: 'Triage.', kind: 'claude', cwd: root } : {}) });
    assert.match(added, /Each tick reaches this session while it runs/);
  }
  const jobs = store().jobs();
  assert.equal(new Set(jobs.map((entry) => entry.group)).size, 1, 'one group');
  assert.equal(new Set(jobs.map((entry) => entry.current?.childId)).size, 1, 'one agent');
  const hourly = jobs.find((entry) => entry.name === 'hourly');
  assert.equal(hourly?.until, 'never');
  assert.match(await parent.tool('cron_list', {}), /hourly .*until never[\s\S]*target: self, no respawn/);

  // The next call wakes the clock, which finds the first job overdue.
  store().updateJob(hourly?.id ?? '', (entry) => ({ ...entry, nextDueAt: new Date(Date.now() - 1000).toISOString() }));
  await parent.tool('cron_add', { ...self, name: 'other', every: '1d' });
  const deadline = Date.now() + 5000;
  while (!events.some((text) => text.includes('Triage what arrived.')) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20));
  assert.ok(events.some((text) => text.includes('Triage what arrived.')), 'the tick reaches the session that set the job');
  assert.equal(store().job(hourly?.id ?? '')?.history.at(-1)?.action, 'delivered');
  assert.match(await parent.tool('cron_remove', { name: 'hourly' }), /keeps running/);
});

test('a job targets one of the caller\'s own children, and the reply to a stop names a respawn job', async (t) => {
  const { parent, job, root } = await session(t);
  const ownerId = `claude-code-parent-${path.basename(root)}`;
  const owner = readParent(ownerId) ?? readParent(parentId('claude-code', `parent-${path.basename(root)}`));
  assert.ok(owner);
  const now = new Date().toISOString();
  upsertChild(owner.id, { id: 'c-2', name: 'keeper', kind: 'claude', harness: 'claude', paneId: 'w1:p7', host: 'local', origin: 'spawn', startedAt: now, lastStatus: 'idle', statusChangedAt: now, lastBusyAt: now, depth: 1, cwd: root } as unknown as ChildRecord);
  await assert.rejects(parent.tool('cron_add', { ...job, name: 'not-mine', target: 'c-99' }), /has no child "c-99"/);
  await assert.rejects(parent.tool('cron_add', { ...job, name: 'no-target', respawn: true }), /respawn applies to a job with a target/);
  await parent.tool('cron_add', { ...job, name: 'keep', target: 'keeper', respawn: true });
  await assert.rejects(parent.tool('cron_add', { ...job, name: 'again', target: 'keeper', respawn: true }), /job keep already starts a replacement/);
  assert.match(await parent.tool('agent_stop', { child: 'keeper', force: true }), /The scheduled job keep .* has respawn/);
  assert.deepEqual(store().jobs().map((entry) => entry.name), ['keep']);
});

test('a replace cannot change a job\'s target, and one that keeps it keeps the agent', async (t) => {
  const { parent, job, root } = await session(t);
  const ownerId = `claude-code-parent-${path.basename(root)}`;
  const owner = readParent(ownerId) ?? readParent(parentId('claude-code', `parent-${path.basename(root)}`));
  assert.ok(owner);
  const now = new Date().toISOString();
  const child = (id: string, name: string, paneId: string): ChildRecord => ({ id, name, kind: 'claude', harness: 'claude', paneId, host: 'local', origin: 'spawn', startedAt: now, lastStatus: 'idle', statusChangedAt: now, lastBusyAt: now, depth: 1, cwd: root }) as unknown as ChildRecord;
  upsertChild(owner.id, child('c-2', 'keeper', 'w1:p7'));
  upsertChild(owner.id, child('c-3', 'other', 'w1:p8'));
  const self = { target: 'self', tick_text: 'Look.', retire_when: 'never needed' };

  await parent.tool('cron_add', job);
  await parent.tool('cron_add', { ...job, name: 'keep', target: 'keeper' });
  await parent.tool('cron_add', { ...job, name: 'mine', ...self });
  const before = store().jobs();
  for (const [name, args] of [['nightly-triage', self], ['nightly-triage', { target: 'keeper' }], ['keep', { target: 'other' }], ['keep', self], ['mine', { target: 'keeper' }], ['keep', {}]] as const) {
    await assert.rejects(parent.tool('cron_add', { ...job, ...args, name, replace: true }), /a replace cannot change that\. Remove the job with cron_remove/, `${name} to ${JSON.stringify(args)}`);
  }
  assert.deepEqual(store().jobs(), before, 'a refused replace writes nothing');

  // A replacement has taken the target's place since the job was added.
  for (const name of ['keep', 'mine']) {
    const record = before.find((entry) => entry.name === name);
    store().updateJob(record?.id ?? '', (entry) => ({ ...entry, current: { ...entry.current!, childId: `after-${name}`, tick: 4 } }));
  }
  await parent.tool('cron_add', { ...job, name: 'keep', target: 'keeper', every: '2h', replace: true });
  await parent.tool('cron_add', { ...job, name: 'mine', ...self, every: '2h', replace: true });
  for (const name of ['keep', 'mine']) {
    const record = store().jobs().find((entry) => entry.name === name);
    assert.deepEqual(record?.schedule, { every: '2h' });
    assert.equal(record?.current?.childId, `after-${name}`, `${name} keeps its agent`);
    assert.equal(record?.current?.tick, 4);
  }

  // The target's own record is gone by now, and its id still names the job's target.
  upsertChild(owner.id, child('c-4', 'short-lived', 'w1:p9'));
  await parent.tool('cron_add', { ...job, name: 'gone', target: 'c-4' });
  saveParent({ ...readParent(owner.id)!, children: readParent(owner.id)!.children.filter((entry) => entry.id !== 'c-4') });
  assert.match(await parent.tool('cron_add', { ...job, name: 'gone', target: 'c-4', every: '3h', replace: true }), /^Replaced job gone/);
  assert.equal(store().jobs().find((entry) => entry.name === 'gone')?.current?.childId, 'c-4');
  await assert.rejects(parent.tool('cron_add', { ...job, name: 'fresh', target: 'c-4' }), /has no child "c-4"/);
});
