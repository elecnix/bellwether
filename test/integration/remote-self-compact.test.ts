// Tier 2: a child on another machine compacts itself. Its request goes to the
// daemon on the machine it runs on, which holds no registry for it, only the
// relay record a spawn left there. As a self-restart request does, it waits in
// that machine's relay outbox until the daemon that holds the child's record,
// the parent's, collects it. That daemon writes the request on the child's
// record, its service waits for the child's turn to end on the other machine's
// herdr, and then asks the daemon there to compact it (relay-compact). That
// daemon types /compact into the child's pane behind its pane gate and proves
// the compaction by the new compact_boundary in the transcript kept there.
//
// Two machines are two Bellwether homes in one temporary root, joined by the
// fake ssh. The parent's daemon runs in this process, with a service that runs
// the real tools. The child's daemon is a real process that the relay bridge
// starts, and the child's own session connects to it.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { HerdrClient } from '../../src/core/herdr-client.ts';
import { pickMachine, type MachineProfile } from '../../src/core/machine.ts';
import { emptyParent, mutateParent, readParent, saveParent, upsertChild } from '../../src/core/registry.ts';
import { RELAY_SCHEMA, listForwards, readRelayRecord, saveRelayRecord } from '../../src/core/relay-records.ts';
import { remoteOps } from '../../src/core/remote.ts';
import type { Inbox } from '../../src/core/send.ts';
import { claudeProjectDir } from '../../src/core/transcript.ts';
import type { ChildRecord } from '../../src/core/types.ts';
import { COMPACT_NUDGE, armCompactFromAfar, armPendingCompacts, type CompactHooks } from '../../src/core/compact.ts';
import { Watcher } from '../../src/core/watcher.ts';
import { DaemonClient } from '../../src/daemon/client.ts';
import { RelayLinks } from '../../src/daemon/relay-links.ts';
import { startDaemon, type ParentService, type ServiceFactory } from '../../src/daemon/server.ts';
import { runBellwetherTool, type ToolContext } from '../../src/integrations/tools.ts';
import type { RestartHooks } from '../../src/core/restart.ts';
import { startFakeHerdr, type FakeHerdr } from '../fixtures/fake-herdr.ts';
import { stopDaemonsUnder } from '../fixtures/daemons.ts';
import { installFakeSsh, type FakeSsh } from '../fixtures/fake-ssh.ts';
import { fakeWorld, type FakeWorld } from '../fixtures/fake-world.ts';
import { CLAUDE_DRAFT, CLAUDE_EMPTY } from '../fixtures/ghost-screens.ts';
import { LIVE_HOME } from '../fixtures/isolation.ts';
import { tree } from '../fixtures/tree.ts';
import { until } from '../fixtures/until.ts';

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

interface Room {
  childHome: string;
  parentHome: string;
  far: FakeHerdr;
  world: FakeWorld;
  links: RelayLinks;
  parent: DaemonClient;
  ssh: FakeSsh;
  closers: (() => Promise<void> | void)[];
  /** What a case does once /compact is typed and before the transcript shows the boundary that proves it. */
  beforeBoundary?: () => Promise<unknown>;
  /** herdr there answers the typing with an error that leaves open whether the keys went in. */
  typingFails?: boolean;
}

/** A parent daemon in this process whose service runs the real tools, with the far machine reached through the relay links. */
function serviceFactory(clientFor: (host: string) => Promise<HerdrClient>, near: HerdrClient, links: RelayLinks): ServiceFactory {
  return (_parent, id, deps): ParentService => {
    const watcher = new Watcher({ client: near, clientFor, parentId: id, onEntries: () => {}, relayState: (host) => links.state(host) });
    watcher.start();
    const controller = new AbortController();
    const jobs = new Map<string, Promise<void>>();
    const relayCompact = remoteOps(resolve, {}, links).compact;
    const restart: RestartHooks = {
      signal: controller.signal,
      ...(deps.inbox ? { inbox: deps.inbox } : {}),
      herdrFor: clientFor,
      reset: (childId) => watcher.reset(childId),
      deferTimeoutMs: 1_500,
      log: () => {},
      defer: (key, job) => {
        if (jobs.has(key)) return;
        const running = job()
          .catch(() => undefined)
          .finally(() => jobs.delete(key));
        jobs.set(key, running);
      },
    };
    const compact: CompactHooks = { ...restart, ...(relayCompact ? { relayCompact: (host, ask) => relayCompact(host, ask) } : {}) };
    const record = readParent(id);
    if (record) armPendingCompacts(near, record, compact);
    const ctx: ToolContext = { client: near, clientFor, parentId: id, watcher, remote: remoteOps(resolve, {}, links), relayState: (host) => links.state(host), restart, compact };
    return {
      compact: (childId) => armCompactFromAfar(id, childId, compact),
      tool: (name, args, caller) => runBellwetherTool(ctx, name, args, caller),
      markRead: () => {},
      onEvents: () => {},
      pending: () => [],
      watchPane: () => () => {},
      stop: () => watcher.stop(),
    };
  };
}

async function room(t: test.TestContext): Promise<Room> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-rscompact-'));
  tree(t, root);
  assert.ok(!root.startsWith(LIVE_HOME));
  const parentHome = path.join(root, 'parent', '.bellwether');
  const childHome = path.join(root, 'child', '.bellwether');
  for (const home of [childHome, parentHome]) fs.mkdirSync(home, { recursive: true });
  const user = path.dirname(childHome);
  const cwd = path.join(user, 'work');
  const claudeConfig = path.join(user, '.claude');
  fs.mkdirSync(cwd, { recursive: true });

  // herdr on the child's machine, with the child working in its pane and an empty input box.
  const world = fakeWorld('w1');
  const far = await startFakeHerdr({ respond: (request) => world.respond(request) });
  world.emit = (frame) => far.send(frame);
  world.add({ pane_id: PANE, tab_id: TAB, agent: 'claude', name: NAME, agent_status: 'working', agent_session: { agent: 'claude', kind: 'id', source: 'herdr:claude', value: SESSION }, cwd, foreground: 'program', screen: CLAUDE_EMPTY });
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

  // Claude Code on the child's machine has written the session's transcript there, and writes the boundary when it takes /compact.
  const transcript = path.join(claudeConfig, 'projects', claudeProjectDir(cwd), `${SESSION}.jsonl`);
  fs.mkdirSync(path.dirname(transcript), { recursive: true });
  fs.writeFileSync(transcript, `${JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'Parser ported.' }] } })}\n`);
  const answer = world.answer.bind(world);
  world.answer = (request) => {
    if (request.method === 'agent.prompt' && space.typingFails) return { error: { code: 'internal', message: 'the example prompt failed' } };
    if (request.method === 'agent.prompt') {
      const compacted = (): void => fs.appendFileSync(transcript, `${JSON.stringify({ type: 'system', subtype: 'compact_boundary', compactMetadata: { trigger: 'manual' } })}\n`);
      if (space.beforeBoundary) void space.beforeBoundary().then(compacted);
      else compacted();
    }
    return answer(request);
  };

  const at = new Date(Date.now() - 3_600_000).toISOString();
  const record: ChildRecord = { id: CHILD_ID, name: NAME, kind: 'claude', harness: 'claude-code', paneId: PANE, tabId: TAB, workspaceId: 'w1', host: 'child-box', origin: 'spawn', cwd, startedAt: at, lastStatus: 'working', statusChangedAt: at, lastBusyAt: at, depth: 1, session: { kind: 'id', value: SESSION } };
  saveParent(emptyParent('claude-code', 'the-parent', '/work', { paneId: 'w1:p1' }));
  upsertChild(PARENT_ID, record);
  inHome(childHome, () => saveRelayRecord({ schema: RELAY_SCHEMA, childId: CHILD_ID, name: NAME, kind: 'claude', parentId: PARENT_ID, cwd, registeredAt: at }));

  const links = new RelayLinks({ resolve, initialDelayMs: 50, maxDelayMs: 200, readTimeoutMs: 10_000, heartbeatMs: 1_000 });
  const socketPath = path.join(parentHome, 'daemon.sock');
  const daemon = await startDaemon({ socketPath, home: parentHome, links, pruneEveryMs: false, factory: serviceFactory(clientFor, nearClient, links) });
  const closers: (() => Promise<void> | void)[] = [];
  const parent = await DaemonClient.connect({ harness: 'claude-code', session: 'the-parent', cwd: '/work', host: 'parent-box', paneId: 'w1:p1', depth: 0, herdrSocket: near.socketPath }, { socketPath, home: parentHome, spawn: false });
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
  const space: Room = { childHome, parentHome, far, world, links, parent, ssh, closers };
  links.sync();
  await until('the relay to child-box', () => links.state('child-box')?.status === 'connected');
  return space;
}

/** Whether a request is the subscription a wait for the end of the child's turn opens. The watcher and the far judge also ask for pane.agent_detected. */
function opensTurnWait(request: { method: string; params: Record<string, unknown> }): boolean {
  if (request.method !== 'events.subscribe' || !Array.isArray(request.params['subscriptions'])) return false;
  const asked = request.params['subscriptions'] as { type?: unknown; pane_id?: unknown }[];
  return !asked.some((entry) => entry.type === 'pane.agent_detected') && asked.some((entry) => entry.type === 'tab.closed') && asked.some((entry) => entry.type === 'pane.agent_status_changed' && entry.pane_id === PANE);
}

/** End the child's turn on its machine once the parent's daemon listens for it, as herdr does not replay an event. */
async function endTurn(space: Room): Promise<void> {
  await until("the parent's daemon to subscribe to the child's pane", () => space.far.requests.some(opensTurnWait));
  space.world.panes.get(PANE)!.agent_status = 'idle';
  space.far.send({ event: 'pane_agent_status_changed', data: { pane_id: PANE, agent_status: 'idle' } });
}

function child(): ChildRecord {
  const record = readParent(PARENT_ID)?.children.find((entry) => entry.id === CHILD_ID);
  assert.ok(record, 'the parent still holds the child');
  return record;
}

function calls(fake: FakeHerdr, method: string) {
  return fake.requests.filter((request) => request.method === method);
}

test('a child on another machine compacts itself: the parent records the request, waits for its turn there, and the machine it runs on types /compact and proves it', async (t) => {
  const space = await room(t);
  const cwd = child().cwd ?? '/far/work';
  const messages: string[] = [];
  const session = await inHome(space.childHome, () =>
    DaemonClient.connect({ harness: 'claude-code', session: SESSION, cwd, host: 'child-box', paneId: PANE, depth: 1, herdrSocket: space.far.socketPath, childId: CHILD_ID, reportsTo: PARENT_ID, accepts: ['message'] }, { socketPath: path.join(space.childHome, 'daemon.sock'), home: space.childHome }),
  );
  space.closers.push(() => session.close());
  session.onMessage((message) => {
    messages.push(message.text);
    void session.messageAck(message.id, 'read', { via: 'claude-channel' });
  });

  // Instructions Claude Code would take as a paste are refused on this machine, so no request crosses (issue #926).
  await assert.rejects(session.tool('agent_compact', { instructions: 'x'.repeat(792) }), /at most 791/);
  assert.equal(child().compactRequest, undefined);
  assert.equal(inHome(space.childHome, () => listForwards()).length, 0, 'nothing waits in the relay outbox');

  const reply = await session.tool('agent_compact', { instructions: 'keep the parser' });
  assert.match(reply, /^Not this machine's child: the daemon here holds no registry for first-mate \(child child-far\)/, reply);
  assert.match(reply, /Compaction requested for first-mate \(child child-far\) with the instructions "keep the parser"/, reply);
  assert.equal(calls(space.far, 'agent.prompt').length, 0, 'the reply comes before anything is typed');

  // The request is on the parent's record, and the child's machine dropped its copy of the relay report.
  const asked = child();
  assert.ok(asked.compactRequest, 'the parent recorded the request');
  assert.equal(asked.compactRequest.by, 'self');
  assert.equal(asked.compactRequest.instructions, 'keep the parser');
  assert.equal(asked.compactRequest.wait?.paneId, PANE, "the wait is on the child's pane, on its own machine");
  await until("the child's machine to drop its copy", () => inHome(space.childHome, () => listForwards()).length === 0);
  assert.equal(inHome(space.childHome, () => readRelayRecord(CHILD_ID))?.compactRequest, undefined, 'nothing waits on the child machine');

  // The turn ends on that machine: herdr there reports idle, and only then does it receive /compact.
  await endTurn(space);
  await until('the record to say the child compacted', () => child().compactedAt !== undefined);
  const back = child();
  assert.equal(calls(space.far, 'agent.prompt').length, 1, 'typed once, on the machine that runs the child');
  assert.equal(calls(space.far, 'agent.prompt')[0]?.params['target'], PANE);
  assert.equal(calls(space.far, 'agent.prompt')[0]?.params['text'], '/compact keep the parser');
  assert.equal(back.compactRequest, undefined, 'the request ended');
  assert.equal(back.compactStalled, undefined);

  // The child reads the nudge in its own session. It asked for itself, so the parent gets no event.
  await until('the nudge to reach the child', () => messages.length > 0);
  assert.deepEqual(messages, [COMPACT_NUDGE]);
  assert.equal(child().compactTell, undefined);
  assert.equal(calls(space.far, 'agent.prompt').length, 1, 'the nudge was pushed, never typed');
});

for (const late of [false, true]) test(`a relay that drops while the far machine compacts leaves the result unknown, and the child still reads a message${late ? ', though its adapter comes back after the relay' : ''}`, async (t) => {
  const space = await room(t);
  const cwd = child().cwd ?? '/far/work';
  const messages: string[] = [];
  const connect = () => inHome(space.childHome, () =>
    DaemonClient.connect({ harness: 'claude-code', session: SESSION, cwd, host: 'child-box', paneId: PANE, depth: 1, herdrSocket: space.far.socketPath, childId: CHILD_ID, reportsTo: PARENT_ID, accepts: ['message'] }, { socketPath: path.join(space.childHome, 'daemon.sock'), home: space.childHome }),
  );
  const listen = (to: DaemonClient): void => {
    space.closers.push(() => to.close());
    to.onMessage((message) => {
      messages.push(message.text);
      void to.messageAck(message.id, 'read', { via: 'claude-channel' });
    });
  };
  const session = await connect();
  listen(session);
  // The connection dies as the daemon there types /compact, which the session takes: it compacts, and its answer is lost.
  // The boundary waits for the drop to finish, or the daemon there could prove the compaction and answer on a connection still up.
  space.beforeBoundary = () => space.ssh.drop();
  await session.tool('agent_compact', {});
  // As when the daemon there restarted: the child's adapter is gone before the relay is back.
  if (late) await session.close();
  await endTurn(space);
  await until('the request to end', () => {
    assert.equal(child().compactedAt, undefined, 'the answer reached the parent, so the relay did not drop in time');
    return child().compactStalled !== undefined;
  });
  const reason = child().compactStalled?.reason ?? '';
  assert.match(reason, /connection to machine child-box/, reason);
  if (late) {
    // The relay is up again, and asked about the message, before the child's adapter is.
    await until('the parent to ask again about the message', () => space.ssh.events().some((mark) => mark.event === 'in' && mark.types?.includes('relay-message-again')));
    // The daemon there takes up one connection's lines in order, so its answer to a later question shows it holds the earlier one.
    await space.links.gateways('child-box', [CHILD_ID], 10_000);
    listen(await connect());
  }
  await until('the message to reach the child once the relay is back', () => messages.length > 0);
  assert.equal(messages.length, 1);
  assert.doesNotMatch(messages[0] ?? '', /did not run/, messages[0]);
  assert.match(messages[0] ?? '', /has an unknown result/, messages[0]);
  assert.equal(calls(space.far, 'agent.prompt').length, 1, '/compact was typed once');
});

for (const [name, set, said, outcome] of [
  ['asked and saw no proof tells the parent the result is unknown', (space: Room) => (space.typingFails = true), /^The compaction of first-mate \(child child-far\) you asked for at .* has an unknown result: herdr could not type \/compact/, 'unknown'],
  ['refused before it typed tells the parent it did not run', (space: Room) => (space.world.panes.get(PANE)!.screen = CLAUDE_DRAFT), /did not run: .* holds a draft nobody sent/, 'not-run'],
] as const) {
  test(`a far machine that ${name}`, async (t) => {
    const space = await room(t);
    set(space);
    await space.parent.tool('agent_compact', { child: NAME });
    await endTurn(space);
    await until('the request to end', () => child().compactStalled !== undefined);
    assert.match(child().compactTell?.text ?? '', said, child().compactTell?.text);
    assert.equal(child().compactStalled?.outcome, outcome);
  });
}
