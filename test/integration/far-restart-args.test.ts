// Tier 2: the launch arguments a restart adds, removes and replays (issue
// #884). The first half runs on the fake herdr socket with a parent daemon in
// this process: the arguments an agent_spawn gave survive a restart, a restart
// adds and removes some, a self-restart that widens waits on the operator's
// your-attention card, and a parent may widen its child only within its own
// line. The second half joins two machines with the fake ssh, as
// remote-self-restart.test.ts does: a far self-restart that narrows, one that
// widens and is refused when no inbox can be reached, one whose card the
// operator approves and one whose card is declined, and a parent widening a
// far child.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { HerdrClient } from '../../src/core/herdr-client.ts';
import { pickMachine, type MachineProfile } from '../../src/core/machine.ts';
import { emptyParent, readParent, saveParent, upsertChild } from '../../src/core/registry.ts';
import { RELAY_SCHEMA, saveRelayRecord } from '../../src/core/relay-records.ts';
import { remoteOps } from '../../src/core/remote.ts';
import { type Inbox } from '../../src/core/send.ts';
import { claudeProjectDir } from '../../src/core/transcript.ts';
import type { ChildRecord } from '../../src/core/types.ts';
import { Watcher } from '../../src/core/watcher.ts';
import { DaemonClient } from '../../src/daemon/client.ts';
import { RelayLinks } from '../../src/daemon/relay-links.ts';
import { startDaemon, type ParentService, type ServiceFactory } from '../../src/daemon/server.ts';
import { runBellwetherTool, type ToolContext } from '../../src/integrations/tools.ts';
import { armPendingRestarts, armRestartFromAfar, type RestartHooks } from '../../src/core/restart.ts';
import { restartPhase } from '../../src/core/requests.ts';
import { spawnChild } from '../../src/core/spawn.ts';
import type { ArgCardAsk } from '../../src/core/ask-card.ts';
import { fakeCardInbox, type FakeCardInbox } from '../fixtures/fake-card-inbox.ts';
import { harnessStarts, harnessStart, startFakeHerdr, type FakeHerdr } from '../fixtures/fake-herdr.ts';
import { fakeWorld, type FakeWorld } from '../fixtures/fake-world.ts';
import { stopDaemonsUnder } from '../fixtures/daemons.ts';
import { installFakeSsh, type FakeSsh } from '../fixtures/fake-ssh.ts';
import { CLAUDE_EMPTY } from '../fixtures/ghost-screens.ts';
import { isolate } from '../fixtures/isolated.ts';
import { LIVE_HOME } from '../fixtures/isolation.ts';
import { tree } from '../fixtures/tree.ts';

// ---------------------------------------------------------------------------
// A parent session's own daemon, on this machine.
// ---------------------------------------------------------------------------

const SESSION_1 = { agent: 'claude', kind: 'id' as const, source: 'herdr:claude', value: 'sess-1' };

interface Rig {
  fake: FakeHerdr;
  world: FakeWorld;
  client: HerdrClient;
}

async function herdr(t: test.TestContext): Promise<Rig> {
  const world = fakeWorld('w1');
  const fake = await startFakeHerdr({ respond: (request) => world.respond(request) });
  world.emit = (frame) => fake.send(frame);
  t.after(() => fake.stop());
  return { fake, world, client: new HerdrClient({ socketPath: fake.socketPath }) };
}

function parent(session: string, extra: Partial<ReturnType<typeof emptyParent>> = {}): string {
  return saveParent(emptyParent('claude-code', session, '/work', { workspaceId: 'w1', host: 'local', ...extra })).id;
}

function worker(extra: Partial<ChildRecord> = {}): ChildRecord {
  const at = new Date(Date.now() - 3_600_000).toISOString();
  return {
    id: 'child-worker',
    name: 'worker',
    kind: 'claude',
    harness: 'claude-code',
    paneId: 'w1:p3',
    tabId: 'w1:t3',
    workspaceId: 'w1',
    host: 'local',
    origin: 'spawn',
    cwd: '/work/repo',
    startedAt: at,
    lastStatus: 'idle',
    statusChangedAt: at,
    lastBusyAt: at,
    session: { kind: 'id', value: 'sess-1' },
    depth: 1,
    ...extra,
  };
}

function live(world: FakeWorld, extra: Partial<Parameters<FakeWorld['add']>[0]> = {}): void {
  world.add({ pane_id: 'w1:p3', tab_id: 'w1:t3', agent: 'claude', name: 'worker', agent_status: 'idle', agent_session: SESSION_1, ...extra });
}

interface LocalTool {
  tool: (name: string, args: Record<string, unknown>, caller?: { childId?: string; paneId?: string }) => Promise<string>;
  hooks: RestartHooks;
  jobs: Promise<unknown>[];
}

function context(id: string, rig: Rig, extra: Partial<RestartHooks> = {}): LocalTool {
  const watcher = new Watcher({ client: rig.client, parentId: id, onEntries: () => {} });
  const jobs: Promise<unknown>[] = [];
  const hooks: RestartHooks = {
    waitTimeoutMs: 300,
    deferTimeoutMs: 2_000,
    startupTimeoutMs: 3_000,
    redrawMs: 10,
    sessionReportMs: 600,
    defer: (_key, job) => void jobs.push(job()),
    ...extra,
  };
  const ctx: ToolContext = { client: rig.client, clientFor: async () => rig.client, parentId: id, watcher, restart: hooks };
  return { tool: (name, args, caller = {}) => runBellwetherTool(ctx, name, args, caller), hooks, jobs };
}

test('the arguments an agent_spawn gave survive a restart, and a restart adds and removes some', async (t) => {
  isolate(t, 'bellwether-restart-args-');
  let fake: FakeHerdr | undefined;
  const started = await startFakeHerdr({
    respond: (request) => {
      if (harnessStart(request) !== undefined) setTimeout(() => fake?.send({ event: 'pane_agent_status_changed', data: { pane_id: 'w1:p1', agent_status: 'idle' } }), 20);
      return undefined;
    },
  });
  fake = started;
  t.after(() => started.stop());
  const client = new HerdrClient({ socketPath: started.socketPath });
  const record = saveParent(emptyParent('claude-code', 'restart-args-spawner', '/work', { workspaceId: 'w1', host: 'local' }));
  const { child } = await spawnChild(client, record, { kind: 'claude', name: 'worker', cwd: '/work/repo', args: ['--permission-mode', 'plan', '--verbose'] });
  assert.deepEqual(child.argPlan, { spawn: ['--permission-mode', 'plan', '--verbose'] }, 'the record keeps what the spawn gave');
  const first = harnessStarts(started)[0]?.args ?? [];
  assert.ok(first.includes('--permission-mode') && first.includes('--verbose'), `the spawn line carries them: ${first.join(' ')}`);

  // A restart, with no change, replays them.
  const rig = await herdr(t);
  upsertChild(record.id, { ...child, paneId: 'w1:p3', tabId: 'w1:t3', lastStatus: 'idle', session: { kind: 'id', value: 'sess-1' } });
  live(rig.world, { pane_id: 'w1:p3' });
  const ctx = context(record.id, rig);
  await ctx.tool('agent_restart', { target: 'worker' });
  const replayed = harnessStarts(rig.fake).at(-1)?.args ?? [];
  assert.ok(replayed.includes('--permission-mode') && replayed.includes('plan') && replayed.includes('--verbose'), `a restart carries the spawn's arguments: ${replayed.join(' ')}`);
  assert.equal(readParent(record.id)?.children[0]?.argPlan?.spawn?.join(' '), '--permission-mode plan --verbose');

  // A restart that removes and adds, as the parent that holds the child.
  upsertChild(record.id, { ...(readParent(record.id)?.children[0] as ChildRecord), argPlan: { spawn: ['--permission-mode', 'plan', '--add-dir', '/work/old', '--verbose'] } });
  live(rig.world, { pane_id: 'w1:p3' });
  const reply = await context(record.id, rig).tool('agent_restart', { target: 'worker', add_args: ['--permission-mode', 'default'], remove_args: ['--add-dir'] });
  assert.match(reply, /The launch arguments changed: added --permission-mode default and removed --add-dir\./, reply);
  const changed = harnessStarts(rig.fake).at(-1)?.args ?? [];
  assert.ok(changed.includes('--verbose') && changed.includes('default'), `the new line keeps what was left and adds the new value: ${changed.join(' ')}`);
  assert.ok(!changed.includes('--add-dir') && !changed.includes('/work/old'), `the removal took the flag and its value: ${changed.join(' ')}`);
  assert.ok(!changed.includes('plan'), 'the added flag replaced the value the line carried');
  const kept = readParent(record.id)?.children[0]?.argPlan;
  assert.deepEqual(kept?.added, ['--permission-mode', 'default']);
  assert.deepEqual(kept?.removed, ['--add-dir']);
  // The list names it.
  const list = await ctx.tool('agent_list', {});
  assert.match(list, /worker: launch args: added --permission-mode default; removed --add-dir\./);
});

test("a parent cannot give its child a flag its own launch line does not carry", async (t) => {
  isolate(t, 'bellwether-restart-args-parent-');
  const rig = await herdr(t);
  const id = parent('restart-args-parent', { argv: ['claude', '--permission-mode', 'default'] });
  upsertChild(id, worker());
  live(rig.world);
  const ctx = context(id, rig);
  await assert.rejects(ctx.tool('agent_restart', { target: 'worker', add_args: ['--dangerously-skip-permissions'] }), /its parent's own launch line runs with --permission-mode default, and the child would run wider/);
  assert.deepEqual(harnessStarts(rig.fake), [], 'nothing started and nothing closed');
  assert.equal(readParent(id)?.children[0]?.argPlan, undefined, 'nothing was written');
  // The same parent that runs with bypass may give it, and the record says who asked.
  const allowed = saveParent(emptyParent('claude-code', 'restart-args-bypass', '/work', { workspaceId: 'w1', host: 'local', argv: ['claude', '--dangerously-skip-permissions'] }));
  upsertChild(allowed.id, worker({ id: 'child-2', paneId: 'w1:p4', tabId: 'w1:t4', session: { kind: 'id', value: 'sess-2' } }));
  rig.world.add({ pane_id: 'w1:p4', tab_id: 'w1:t4', agent: 'claude', name: 'worker', agent_status: 'idle', agent_session: { agent: 'claude', kind: 'id', source: 'herdr:claude', value: 'sess-2' } });
  const reply = await context(allowed.id, rig).tool('agent_restart', { target: 'worker', add_args: ['--dangerously-skip-permissions'] });
  assert.match(reply, /The launch arguments changed: added --dangerously-skip-permissions\. That widens the session/, reply);
  const line = harnessStarts(rig.fake).at(-1)?.args ?? [];
  assert.ok(line.includes('--dangerously-skip-permissions'), line.join(' '));
  const grant = readParent(allowed.id)?.children[0]?.argPlan?.changes?.[0];
  assert.equal(grant?.by, 'parent');
  assert.equal(grant?.widening, true);
});

test('a self-restart that widens posts a card and restarts only once the operator approves on it', async (t) => {
  isolate(t, 'bellwether-restart-args-card-');
  const rig = await herdr(t);
  const id = parent('restart-args-self');
  upsertChild(id, { ...worker(), argv: ['claude', '--resume', 'sess-1'] });
  live(rig.world, { agent_status: 'idle' });
  const self = { childId: 'child-worker', paneId: 'w1:p3' };
  const asked: ArgCardAsk[] = [];
  const acked: string[] = [];
  let answer: (value: { kind: 'approved'; card: string; at: string }) => void = () => {};
  const answered = new Promise<{ kind: 'approved'; card: string; at: string }>((resolve) => {
    answer = resolve;
  });
  const ctx = context(id, rig, {
    postCard: async (ask) => {
      asked.push(ask);
      return { card: 'card-7' };
    },
    waitOnCard: () => answered,
    ackCard: async (card) => {
      acked.push(card);
      return undefined;
    },
    hold: () => {},
  });
  const reply = await ctx.tool('agent_restart', { add_args: ['--dangerously-skip-permissions'] }, self);
  assert.match(reply, /waits on the operator/, reply);
  assert.equal(asked.length, 1);
  assert.match(asked[0]?.title ?? '', /wants to restart with wider permissions/);
  assert.match(asked[0]?.text ?? '', /--dangerously-skip-permissions/);
  assert.match(asked[0]?.text ?? '', /--resume sess-1/, 'the card names the launch line the session runs with now');
  assert.equal(restartPhase(readParent(id)?.children[0] as ChildRecord), 'approving');
  assert.equal(readParent(id)?.children[0]?.restartCard?.card, 'card-7');
  assert.deepEqual(harnessStarts(rig.fake), [], 'nothing restarts while the card waits');
  // The operator approves: the grant goes on the record, and the restart runs.
  answer({ kind: 'approved', card: 'card-7', at: '2026-12-23T01:00:00.000Z' });
  await ctx.jobs[0];
  await new Promise((done) => setTimeout(done, 100));
  const back = readParent(id)?.children[0];
  assert.ok(back?.restartedAt, 'the restart ran once the operator approved');
  assert.deepEqual(acked, ['card-7']);
  assert.deepEqual(back?.argPlan?.added, ['--dangerously-skip-permissions']);
  assert.deepEqual(back?.argPlan?.changes?.[0]?.approved, { card: 'card-7', at: '2026-12-23T01:00:00.000Z' });
  const line = harnessStarts(rig.fake).at(-1)?.args ?? [];
  assert.ok(line.includes('--dangerously-skip-permissions'), line.join(' '));
});

/** Point this process's inbox command and read-back at a fake inbox, as a machine's own configuration does. */
async function cardInbox(t: test.TestContext): Promise<FakeCardInbox> {
  const inbox = await fakeCardInbox(fs.mkdtempSync(path.join(os.tmpdir(), 'bellwether-card-inbox-')));
  const names = ['BELLWETHER_YOUR_ATTENTION', 'FAKE_INBOX_URL', 'YOUR_ATTENTION_URL', 'YOUR_ATTENTION_TOKEN'];
  const before = names.map((name) => [name, process.env[name]] as const);
  for (const name of names) process.env[name] = inbox.env[name];
  t.after(async () => {
    for (const [name, value] of before) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    await inbox.close();
  });
  return inbox;
}

const CARD_CASES: { what: string; answer: (inbox: FakeCardInbox, card: string) => void; grants: boolean }[] = [
  { what: 'an approval on the untouched card', grants: true, answer: (inbox, card) => inbox.answer(card, 'o1') },
  { what: 'a card patched after posting', grants: false, answer: (inbox, card) => (Object.assign(inbox.card(card), { text: 'Something else.', version: 2 }), inbox.answer(card, 'o1')) },
  { what: 'a card patched and patched back', grants: false, answer: (inbox, card) => (Object.assign(inbox.card(card), { version: 3 }), inbox.answer(card, 'o1')) },
  { what: 'a card that gained html', grants: false, answer: (inbox, card) => (Object.assign(inbox.card(card), { html: '<p>x</p>' }), inbox.answer(card, 'o1')) },
  { what: 'a card that gained a body', grants: false, answer: (inbox, card) => (Object.assign(inbox.card(card), { body: 'x' }), inbox.answer(card, 'o1')) },
  { what: 'a card whose recommendation changed', grants: false, answer: (inbox, card) => (Object.assign(inbox.card(card), { recommendation: 'x' }), inbox.answer(card, 'o1')) },
  { what: 'an approving event over a declined card', grants: false, answer: (inbox, card) => (inbox.answer(card, 'o2'), inbox.wake({ type: 'answer', card: inbox.card(card), answer: { values: { choice: 'o1' } } })) },
  { what: 'a forged event with no stored answer', grants: false, answer: (inbox, card) => inbox.wake({ type: 'answer', card: inbox.card(card), answer: { values: { choice: 'o1' } } }) },
  { what: 'an approval on a card triage marked and pushed back on', grants: true, answer: (inbox, card) => (Object.assign(inbox.card(card), { triage: { state: 'passed' }, pushback: [{ kind: 'advice' }] }), inbox.answer(card, 'o1')) },
  { what: 'a card triage returned', grants: false, answer: (inbox, card) => inbox.sendBack(card, 'Say what happens today.') },
  { what: 'a failed read-back', grants: false, answer: (inbox, card) => (inbox.breakReads('status'), inbox.answer(card, 'o1')) },
];

for (const [at, one] of CARD_CASES.entries()) {
  test(`the restart path reads the card back: ${one.what} ${one.grants ? 'grants' : 'does not grant'}`, async (t) => {
    isolate(t, 'bellwether-restart-args-readback-');
    const inbox = await cardInbox(t);
    const rig = await herdr(t);
    const id = parent(`restart-args-readback-${at}`);
    upsertChild(id, worker());
    live(rig.world, { agent_status: 'idle' });
    const ctx = context(id, rig, { hold: () => {} });
    const reply = await ctx.tool('agent_restart', { add_args: ['--dangerously-skip-permissions'] }, { childId: 'child-worker', paneId: 'w1:p3' });
    assert.match(reply, /waits on the operator/, reply);
    const [card] = inbox.posted();
    assert.ok(card);
    const record = readParent(id)?.children[0]?.restartCard;
    assert.equal(record?.version, 1);
    assert.ok(record?.hash && record.unset.includes('html'));
    one.answer(inbox, card);
    await ctx.jobs[0];
    await new Promise((done) => setTimeout(done, 100));
    const back = readParent(id)?.children[0];
    assert.equal(Boolean(back?.restartedAt), one.grants);
    assert.equal(Boolean(back?.argPlan?.added?.length), one.grants);
    if (!one.grants) {
      assert.deepEqual(harnessStarts(rig.fake), []);
      const why = one.what === 'a card triage returned' ? /triage sent your-attention card card-1 back .*Say what happens today\./ : one.what === 'an approving event over a declined card' ? /declined/ : /did not count/;
      assert.match(back?.restartStalled?.reason ?? '', why);
    }
    // A returned card has no answer to acknowledge: its notice is acknowledged instead.
    const returned = one.what === 'a card triage returned';
    assert.deepEqual(inbox.acked, returned ? [] : [card]);
    assert.deepEqual(inbox.noticed, returned ? [`${card}@5`] : []);
  });
}

test('a declined card leaves the session as it was and tells it why', async (t) => {
  isolate(t, 'bellwether-restart-args-decline-');
  const rig = await herdr(t);
  const id = parent('restart-args-declined');
  upsertChild(id, worker());
  live(rig.world, { agent_status: 'idle' });
  const self = { childId: 'child-worker', paneId: 'w1:p3' };
  const ctx = context(id, rig, {
    postCard: async () => ({ card: 'card-8' }),
    waitOnCard: async () => ({ kind: 'declined', card: 'card-8', at: '2026-12-23T01:00:00.000Z', comment: 'not now' }),
    ackCard: async () => undefined,
    hold: () => {},
  });
  await ctx.tool('agent_restart', { add_args: ['--permission-mode', 'bypassPermissions'] }, self);
  await ctx.jobs[0];
  await new Promise((done) => setTimeout(done, 100));
  const record = readParent(id)?.children[0];
  assert.equal(record?.restartedAt, undefined, 'nothing restarted');
  assert.deepEqual(harnessStarts(rig.fake), [], 'nothing started');
  assert.match(record?.restartStalled?.reason ?? '', /the operator declined the widening on your-attention card card-8: "not now"/);
  assert.equal(record?.argPlan, undefined, 'no change was recorded');
});

test('a widening self-restart on a machine with no inbox is refused and says what to do instead', async (t) => {
  isolate(t, 'bellwether-restart-args-noinbox-');
  const rig = await herdr(t);
  const id = parent('restart-args-noinbox');
  upsertChild(id, worker());
  live(rig.world, { agent_status: 'idle' });
  // No card hook: the real inbox command finds no your-attention on this scratch home.
  const ctx = context(id, rig);
  await assert.rejects(ctx.tool('agent_restart', { add_args: ['--dangerously-skip-permissions'] }, { childId: 'child-worker', paneId: 'w1:p3' }), /no inbox Bellwether can reach, so the operator cannot be asked.*A parent may grant it with agent_restart child=<name> add_args=\[\.\.\.\]/);
  assert.equal(restartPhase(readParent(id)?.children[0] as ChildRecord), 'none');
  assert.deepEqual(harnessStarts(rig.fake), []);
});

// ---------------------------------------------------------------------------
// Two machines: a far child and its parent here, joined by the fake ssh.
// ---------------------------------------------------------------------------

const PARENT_ID = 'claude-code-the-parent';
const CHILD_ID = 'child-far';
const NAME = 'first-mate';
const PANE = 'w1:p3';
const TAB = 'w1:t3';
const SESSION = '5e4d3c2b-1a09-4f8e-9d7c-6b5a49382717';
const profiles: MachineProfile[] = [{ id: 'child-box', label: 'child-box', target: 'child-box', session: 'default', enabled: true }];
const resolve = async (label: string): Promise<MachineProfile> => pickMachine(profiles, label);

function inHome<T>(home: string, fn: () => T): T {
  const previous = process.env['BELLWETHER_HOME'];
  process.env['BELLWETHER_HOME'] = home;
  try {
    return fn();
  } finally {
    process.env['BELLWETHER_HOME'] = previous;
  }
}

interface CardControl {
  asked: ArgCardAsk[];
  acked: string[];
  /** How the next wait answers: an approval, a refusal, or a promise a case resolves itself. */
  mode: 'approved' | 'declined' | 'manual';
  pending: ((answer: { kind: 'approved' | 'declined'; card: string; at: string; comment?: string }) => void)[];
  cards: Pick<RestartHooks, 'postCard' | 'waitOnCard' | 'ackCard' | 'approvalTimeoutMs'>;
}

function cardControl(): CardControl {
  const control: CardControl = {
    asked: [],
    acked: [],
    mode: 'approved',
    pending: [],
    cards: {
      approvalTimeoutMs: 60_000,
      postCard: async (ask) => {
        control.asked.push(ask);
        return { card: `card-${control.asked.length}` };
      },
      waitOnCard: (_agent, card, options) =>
        new Promise((resolve) => {
          if (control.mode === 'approved') return resolve({ kind: 'approved', card, at: '2026-12-23T01:00:00.000Z' });
          if (control.mode === 'declined') return resolve({ kind: 'declined', card, at: '2026-12-23T01:00:00.000Z', comment: 'not now' });
          control.pending.push((answer) => resolve(answer));
          void options;
        }),
      ackCard: async (card) => {
        control.acked.push(card);
        return undefined;
      },
    },
  };
  return control;
}

/** The restart hooks a parent service gives the tools, as src/daemon/service.ts builds them. */
function serviceHooks(id: string, deps: { inbox?: Inbox; log?: (message: string) => void }, clientFor: (host: string, session?: string) => Promise<HerdrClient>, links: RelayLinks, watcher: Watcher, cards?: CardControl): RestartHooks {
  const controller = new AbortController();
  const jobs = new Map<string, Promise<void>>();
  const relay = remoteOps(resolve, {}, links).restart;
  return {
    signal: controller.signal,
    ...(deps.inbox ? { inbox: deps.inbox } : {}),
    herdrFor: clientFor,
    ...(relay ? { relay: (host, ask) => relay(host, ask) } : {}),
    reset: (childId) => watcher.reset(childId),
    deferTimeoutMs: 1_500,
    waitTimeoutMs: 2_000,
    startupTimeoutMs: 5_000,
    redrawMs: 10,
    log: deps.log,
    ...(cards ? cards.cards : {}),
    defer: (key, job) => {
      if (jobs.has(key)) return;
      const running = job()
        .catch(() => undefined)
        .finally(() => jobs.delete(key));
      jobs.set(key, running);
    },
  };
  void id;
}

function serviceFactory(clientFor: (host: string) => Promise<HerdrClient>, near: HerdrClient, links: RelayLinks, held: { inbox?: Inbox; restart?: RestartHooks }, arm: (parentId: string, childId: string, hooks: RestartHooks) => void, cards?: CardControl): ServiceFactory {
  return (_parent, id, deps): ParentService => {
    if (deps.inbox) held.inbox = deps.inbox;
    const watcher = new Watcher({ client: near, clientFor, parentId: id, onEntries: () => {}, relayState: (host) => links.state(host) });
    watcher.start();
    const restart = serviceHooks(id, deps, clientFor, links, watcher, cards);
    held.restart = restart;
    const record = readParent(id);
    if (record) armPendingRestarts(near, record, restart);
    const ctx: ToolContext = { client: near, clientFor, parentId: id, watcher, remote: remoteOps(resolve, {}, links), relayState: (host) => links.state(host), restart, ...(deps.inbox ? { inbox: deps.inbox } : {}) };
    return {
      restart: (childId) => arm(id, childId, restart),
      restartHooks: () => restart,
      tool: (name, args, caller) => runBellwetherTool(ctx, name, args, caller),
      markRead: () => {},
      onEvents: () => {},
      pending: () => [],
      watchPane: () => () => {},
      stop: () => watcher.stop(),
    };
  };
}

interface Room {
  childHome: string;
  parentHome: string;
  far: FakeHerdr;
  world: FakeWorld;
  links: RelayLinks;
  parent: DaemonClient;
  ssh: FakeSsh;
  restart: RestartHooks;
  closers: (() => Promise<void> | void)[];
}

interface RoomOptions {
  /** The arguments the far child's record says it runs with. */
  argPlan?: ChildRecord['argPlan'];
  /** The parent session's own command line, as its adapter reports it at hello. */
  parentArgv?: string[];
  /** The far child's own command line, as its adapter reports it at hello. */
  childArgv?: string[];
  /** Hooks that answer the operator's card; absent, the real inbox command finds none. */
  cards?: CardControl;
  /** The child's status on its machine's herdr when the case starts. Defaults to working. */
  status?: 'idle' | 'working';
}

async function room(t: test.TestContext, options: RoomOptions = {}): Promise<Room> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-rargs-'));
  tree(t, root);
  assert.ok(!root.startsWith(LIVE_HOME));
  const parentHome = path.join(root, 'parent', '.bellwether');
  const childHome = path.join(root, 'child', '.bellwether');
  for (const home of [childHome, parentHome]) fs.mkdirSync(home, { recursive: true });
  const user = path.dirname(childHome);
  const cwd = path.join(user, 'work');
  const claudeConfig = path.join(user, '.claude');
  fs.mkdirSync(cwd, { recursive: true });

  const world = fakeWorld('w1');
  const far = await startFakeHerdr({ respond: (request) => world.respond(request) });
  world.emit = (frame) => far.send(frame);
  world.add({ pane_id: PANE, tab_id: TAB, agent: 'claude', name: NAME, agent_status: options.status ?? 'working', agent_session: { agent: 'claude', kind: 'id', source: 'herdr:claude', value: SESSION }, cwd, foreground: 'program', screen: CLAUDE_EMPTY });
  const near = await startFakeHerdr();

  const ssh = installFakeSsh(t, root, { 'child-box': { home: childHome, userHome: user, env: { HERDR_SOCKET_PATH: far.socketPath, CLAUDE_CONFIG_DIR: claudeConfig } } });
  const saved = { home: process.env['BELLWETHER_HOME'], socket: process.env['BELLWETHER_DAEMON_SOCKET'] };
  process.env['BELLWETHER_HOME'] = parentHome;
  process.env['BELLWETHER_DAEMON_SOCKET'] = path.join(parentHome, 'daemon.sock');

  const farClient = new HerdrClient({
    label: 'machine:child-box',
    dial: (onReady) => {
      const socket = net.createConnection(far.socketPath);
      socket.on('connect', onReady);
      return socket;
    },
  });
  const nearClient = new HerdrClient({ socketPath: near.socketPath });
  const clientFor = async (host: string): Promise<HerdrClient> => (host === 'local' ? nearClient : (await resolve(host), farClient));

  const transcript = path.join(claudeConfig, 'projects', claudeProjectDir(cwd), `${SESSION}.jsonl`);
  fs.mkdirSync(path.dirname(transcript), { recursive: true });
  fs.writeFileSync(transcript, `${JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'Parser ported.' }] } })}\n`);

  const at = new Date(Date.now() - 3_600_000).toISOString();
  const record: ChildRecord = { id: CHILD_ID, name: NAME, kind: 'claude', harness: 'claude-code', paneId: PANE, tabId: TAB, workspaceId: 'w1', host: 'child-box', origin: 'spawn', cwd, startedAt: at, lastStatus: options.status ?? 'working', statusChangedAt: at, lastBusyAt: at, depth: 1, session: { kind: 'id', value: SESSION }, ...(options.argPlan ? { argPlan: options.argPlan } : {}) };
  saveParent(emptyParent('claude-code', 'the-parent', '/work', { paneId: 'w1:p1' }));
  upsertChild(PARENT_ID, record);
  inHome(childHome, () => saveRelayRecord({ schema: RELAY_SCHEMA, childId: CHILD_ID, name: NAME, kind: 'claude', parentId: PARENT_ID, cwd, registeredAt: at }));

  const links = new RelayLinks({ resolve, initialDelayMs: 50, maxDelayMs: 200, readTimeoutMs: 10_000, heartbeatMs: 1_000 });
  const socketPath = path.join(parentHome, 'daemon.sock');
  const held: { inbox?: Inbox; restart?: RestartHooks } = {};
  const daemon = await startDaemon({ socketPath, home: parentHome, links, pruneEveryMs: false, factory: serviceFactory(clientFor, nearClient, links, held, armRestartFromAfar, options.cards) });
  const closers: (() => Promise<void> | void)[] = [];
  const parent = await DaemonClient.connect({ harness: 'claude-code', session: 'the-parent', cwd: '/work', host: 'parent-box', paneId: 'w1:p1', depth: 0, herdrSocket: near.socketPath, ...(options.parentArgv ? { argv: options.parentArgv } : {}) }, { socketPath, home: parentHome, spawn: false });
  t.after(async () => {
    for (const close of closers.reverse()) await close();
    await parent.close();
    await daemon.close();
    await stopDaemonsUnder(root, childHome);
    await far.stop();
    await near.stop();
    await ssh.drop();
    process.env['BELLWETHER_HOME'] = saved.home;
    process.env['BELLWETHER_DAEMON_SOCKET'] = saved.socket;
  });
  links.sync();
  await until('the relay to child-box', () => links.state('child-box')?.status === 'connected');
  return { childHome, parentHome, far, world, links, parent, ssh, restart: held.restart as RestartHooks, closers };
}

async function until<T>(what: string, check: () => T | undefined | false, timeoutMs = 20_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = check();
    if (value !== undefined && value !== false) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((done) => setTimeout(done, 20));
  }
}

function child(): ChildRecord {
  const record = readParent(PARENT_ID)?.children.find((entry) => entry.id === CHILD_ID);
  assert.ok(record, 'the parent still holds the child');
  return record;
}

function turnEnds(space: Room): void {
  space.world.panes.get(PANE)!.agent_status = 'idle';
  space.far.send({ event: 'pane_agent_status_changed', data: { pane_id: PANE, agent_status: 'idle' } });
}

async function childSession(t: test.TestContext, space: Room, argv?: string[]): Promise<{ ask: (args: Record<string, unknown>) => Promise<string>; messages: string[] }> {
  const messages: string[] = [];
  const cwd = child().cwd ?? '/far/work';
  const session = await inHome(space.childHome, () =>
    DaemonClient.connect({ harness: 'claude-code', session: SESSION, cwd, host: 'child-box', paneId: PANE, depth: 1, herdrSocket: space.far.socketPath, childId: CHILD_ID, reportsTo: PARENT_ID, accepts: ['message'], ...(argv ? { argv } : {}) }, { socketPath: path.join(space.childHome, 'daemon.sock'), home: space.childHome }),
  );
  space.closers.push(() => session.close());
  session.onMessage((message) => {
    messages.push(message.text);
    void session.messageAck(message.id, 'read', { via: 'claude-channel' });
  });
  return { ask: (args) => session.tool('agent_restart', args), messages };
}

test('a far self-restart that narrows runs at once and takes the flag off the launch line there', async (t) => {
  const space = await room(t, { argPlan: { spawn: ['--dangerously-skip-permissions', '--verbose'] }, childArgv: ['claude', '--dangerously-skip-permissions', '--verbose', '--resume', SESSION] });
  const session = await childSession(t, space, ['claude', '--dangerously-skip-permissions', '--verbose', '--resume', SESSION]);
  const reply = await session.ask({ remove_args: ['--dangerously-skip-permissions'] });
  assert.match(reply, /Restart requested for first-mate/, reply);
  assert.equal(child().restartCard, undefined, 'narrowing needs no card');
  turnEnds(space);
  const back = await until('the record to say the child came back', () => (child().restartedAt ? child() : undefined));
  assert.deepEqual(back.argPlan?.removed, ['--dangerously-skip-permissions']);
  assert.deepEqual(back.argPlan?.added, undefined);
  const start = harnessStarts(space.far).at(-1);
  assert.ok(start, 'the child restarted there');
  assert.ok(start.args.includes('--verbose'), `the rest of the line stays: ${start.args.join(' ')}`);
  assert.ok(!start.args.includes('--dangerously-skip-permissions'), `the removal took the flag and its value: ${start.args.join(' ')}`);
  assert.deepEqual(start.args.slice(start.args.indexOf('--resume'), start.args.indexOf('--resume') + 2), ['--resume', SESSION]);
});

test('a far self-restart that widens is refused when no inbox can be reached, and says what to do instead', async (t) => {
  const space = await room(t, { argPlan: { spawn: ['--verbose'] }, childArgv: ['claude', '--verbose', '--resume', SESSION] });
  const session = await childSession(t, space, ['claude', '--verbose', '--resume', SESSION]);
  const reply = await session.ask({ add_args: ['--dangerously-skip-permissions'] });
  assert.match(reply, /no inbox Bellwether can reach, so the operator cannot be asked.*A parent may grant it with agent_restart child=<name> add_args=\[\.\.\.\]/s, reply);
  assert.match(reply, /did not run/, reply);
  assert.equal(child().restartRequestedAt, undefined, 'nothing was recorded to wait on');
  assert.deepEqual(harnessStarts(space.far), [], 'nothing restarted there');
  assert.equal(calls(space.far, 'tab.close').length + calls(space.far, 'pane.close').length, 0, 'nothing closed');
});

function calls(fake: FakeHerdr, method: string) {
  return fake.requests.filter((request) => request.method === method);
}

test('a far self-restart that widens waits on the operator card, and restarts there once the operator approves', async (t) => {
  const cards = cardControl();
  cards.mode = 'manual';
  const space = await room(t, { argPlan: { spawn: ['--verbose'] }, childArgv: ['claude', '--verbose', '--resume', SESSION], cards });
  const session = await childSession(t, space, ['claude', '--verbose', '--resume', SESSION]);
  const reply = await session.ask({ add_args: ['--dangerously-skip-permissions'] });
  assert.match(reply, /Restart requested for first-mate \(child child-far\), which asks to widen/, reply);
  await until('the card to be posted', () => (cards.asked.length ? cards.asked : undefined));
  assert.equal(cards.asked.length, 1);
  assert.match(cards.asked[0]?.title ?? '', /first-mate must ask you first today, and wants to restart with wider permissions/);
  assert.match(cards.asked[0]?.text ?? '', /--dangerously-skip-permissions/);
  assert.match(cards.asked[0]?.text ?? '', /--verbose/, 'the card names the line the child runs with now');
  const waiting = await until('the parent record to wait on the card', () => {
    const now = child();
    return now.restartCard?.card === 'card-1' ? now : undefined;
  });
  assert.equal(waiting.argPlan?.added, undefined, 'no change is on the record while the card waits');
  assert.equal(restartPhase(waiting), 'approving');
  assert.deepEqual(harnessStarts(space.far), [], 'nothing restarted while the card waits');
  cards.pending.shift()?.({ kind: 'approved', card: 'card-1', at: '2026-12-23T01:00:00.000Z' });
  // The turn ends after the approval: the child restarts there at once.
  turnEnds(space);
  const back = await until('the record to say the child came back', () => (child().restartedAt ? child() : undefined), 15_000);
  assert.deepEqual(cards.acked, ['card-1']);
  assert.deepEqual(back.argPlan?.added, ['--dangerously-skip-permissions']);
  assert.deepEqual(back.argPlan?.changes?.at(-1)?.approved, { card: 'card-1', at: '2026-12-23T01:00:00.000Z' });
  const start = harnessStarts(space.far).at(-1);
  assert.ok(start, 'the child restarted there');
  assert.ok(start.args.includes('--dangerously-skip-permissions'), start.args.join(' '));
  assert.ok(start.args.includes('--verbose'), 'beside the arguments it was spawned with');
});

test('a far self-restart whose card the operator declines stays as it was and tells the child why', async (t) => {
  const cards = cardControl();
  cards.mode = 'manual';
  const space = await room(t, { argPlan: { spawn: ['--verbose'] }, childArgv: ['claude', '--verbose', '--resume', SESSION], cards });
  const session = await childSession(t, space, ['claude', '--verbose', '--resume', SESSION]);
  await session.ask({ add_args: ['--dangerously-skip-permissions'] });
  await until('the card to be posted', () => (cards.asked.length ? cards.asked : undefined));
  await until('the parent record to wait on the card', () => (child().restartCard ? true : undefined));
  cards.pending.shift()?.({ kind: 'declined', card: 'card-1', at: '2026-12-23T01:00:00.000Z', comment: 'not now' });
  const told = await until('the child to hear why', () => (session.messages.length ? session.messages : undefined), 15_000);
  assert.match(told[0] ?? '', /Your restart did not run: the operator declined the widening on your-attention card card-1: "not now"/, told[0]);
  const record = child();
  assert.equal(record.restartedAt, undefined, 'nothing restarted');
  assert.equal(record.argPlan?.added, undefined, 'nothing was added');
  assert.deepEqual(harnessStarts(space.far), [], 'nothing started on the child machine');
  assert.deepEqual(cards.acked, ['card-1']);
});

test('a parent widens a far child only as far as its own line runs', async (t) => {
  const space = await room(t, { argPlan: { spawn: ['--verbose'] }, parentArgv: ['claude', '--permission-mode', 'default'] });
  await assert.rejects(space.parent.tool('agent_restart', { child: NAME, add_args: ['--dangerously-skip-permissions'] }), /its parent's own launch line runs with --permission-mode default, and the child would run wider/);
  assert.deepEqual(harnessStarts(space.far), [], 'nothing restarted on the child machine');
  assert.equal(child().argPlan?.added, undefined);
});

test('a parent that runs with bypass gives it to its far child, and the launch line there carries it', async (t) => {
  const space = await room(t, { argPlan: { spawn: ['--verbose'] }, parentArgv: ['claude', '--dangerously-skip-permissions'], status: 'idle' });
  const reply = await space.parent.tool('agent_restart', { child: NAME, add_args: ['--dangerously-skip-permissions'], nudge: false });
  assert.match(reply, /Restarted first-mate \(child child-far\)/, reply);
  assert.match(reply, /The launch arguments changed: added --dangerously-skip-permissions/, reply);
  const back = child();
  assert.deepEqual(back.argPlan?.added, ['--dangerously-skip-permissions']);
  assert.equal(back.argPlan?.changes?.[0]?.by, 'parent');
  const start = harnessStarts(space.far).at(-1);
  assert.ok(start, 'restarted there');
  assert.ok(start.args.includes('--dangerously-skip-permissions'), start.args.join(' '));
  assert.ok(start.args.includes('--verbose'));
});
