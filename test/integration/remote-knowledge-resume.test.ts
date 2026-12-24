// Tier 2: a knowledge entry whose card names another machine (issue #501).
// Two machines are two Bellwether homes joined by the fake ssh, as in
// remote-restart.test.ts: the parent's daemon asks the machine that holds the
// entry to run the consultation there, in one relay request. A daemon that
// predates the request is refused by machine, version and the release that
// serves it, before either machine changes anything.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { HerdrClient } from '../../src/core/herdr-client.ts';
import { newKnowledgeEntry } from '../../src/core/knowledge.ts';
import { localMachineId } from '../../src/core/machine-identity.ts';
import { pickMachine, type MachineProfile } from '../../src/core/machine.ts';
import { emptyParent, readParent, saveParent } from '../../src/core/registry.ts';
import { remoteOps } from '../../src/core/remote.ts';
import { store } from '../../src/core/store/index.ts';
import { Watcher } from '../../src/core/watcher.ts';
import { DaemonClient } from '../../src/daemon/client.ts';
import { RelayLinks } from '../../src/daemon/relay-links.ts';
import { startDaemon, type ParentService, type ServiceFactory } from '../../src/daemon/server.ts';
import { runBellwetherTool, type ToolContext } from '../../src/integrations/tools.ts';
import { stopDaemonsUnder } from '../fixtures/daemons.ts';
import { harnessStart, harnessStarts, startFakeHerdr, type FakeHerdr } from '../fixtures/fake-herdr.ts';
import { installFakeSsh } from '../fixtures/fake-ssh.ts';
import { fakeWorld, type FakeWorld } from '../fixtures/fake-world.ts';
import { tree } from '../fixtures/tree.ts';

const SESSION = '019ac1d2-7c4f-7700-b9d6-5ed4a695d25c';
const KEY = `pi:${SESSION}`;
const TEXT = 'the relay between two machines. why a link waits for a drain. src/daemon/relay-links.ts. for a change to the CLI.';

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

function serviceFactory(clientFor: (host: string) => Promise<HerdrClient>, near: HerdrClient, links: RelayLinks): ServiceFactory {
  return (_parent, id): ParentService => {
    const watcher = new Watcher({ client: near, clientFor, parentId: id, onEntries: () => {}, tickMs: 60_000, relayState: (host) => links.state(host) });
    watcher.start();
    const ctx: ToolContext = { client: near, clientFor, parentId: id, watcher, remote: remoteOps(resolve, {}, links), relayState: (host) => links.state(host), restart: { waitTimeoutMs: 2_000, startupTimeoutMs: 5_000, redrawMs: 10 } };
    return {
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
  parentId: string;
  parentHome: string;
  childHome: string;
  farCwd: string;
  farFile: string;
  far: FakeHerdr;
  world: FakeWorld;
  links: RelayLinks;
  parent: DaemonClient;
  ssh: ReturnType<typeof installFakeSsh>;
}

interface RoomOptions {
  /** A daemon on the child's machine that stands in for the real one. */
  farDaemon?: (socketPath: string) => Promise<() => Promise<void>>;
}

async function room(t: test.TestContext, options: RoomOptions = {}): Promise<Room> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-kr-'));
  tree(t, root);
  const parentHome = path.join(root, 'parent', '.bellwether');
  const childHome = path.join(root, 'child', '.bellwether');
  for (const home of [childHome, parentHome]) fs.mkdirSync(home, { recursive: true });
  const user = path.join(root, 'user');
  fs.mkdirSync(user, { recursive: true });

  const world = fakeWorld('w1');
  const far = await startFakeHerdr({ respond: (request) => world.respond(request) });
  world.emit = (frame) => far.send(frame);
  const near = await startFakeHerdr({ respond: () => ({ result: { type: 'agent_list', agents: [] } }) });
  t.after(() => {
    far.stop();
    near.stop();
  });

  // The child machine's own pi, and the session the entry names, which lives there.
  const bin = path.join(root, 'child-bin');
  fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(path.join(bin, 'pi'), '#!/bin/sh\necho "0.60.0"\n', { mode: 0o755 });
  const farCwd = path.join(root, 'child', 'repo');
  fs.mkdirSync(farCwd, { recursive: true });
  const sessions = path.join(root, 'child', '.pi', 'agent', 'sessions', 'repo');
  fs.mkdirSync(sessions, { recursive: true });
  const farFile = path.join(sessions, `2026-11-30T10-00-00_${SESSION}.jsonl`);
  fs.writeFileSync(farFile, `${JSON.stringify({ type: 'session', version: 3, id: SESSION, cwd: farCwd, timestamp: '2026-11-30T10:00:00.000Z' })}\n`);

  const ssh = installFakeSsh(t, root, { 'child-box': { home: childHome, userHome: user, env: { HERDR_SOCKET_PATH: far.socketPath, PATH: `${bin}:${process.env['PATH'] ?? ''}`, PI_CODING_AGENT_DIR: path.join(root, 'child', '.pi', 'agent'), BELLWETHER_HARNESS_DIRS: bin } } });
  const saved = { home: process.env['BELLWETHER_HOME'], socket: process.env['BELLWETHER_DAEMON_SOCKET'] };
  process.env['BELLWETHER_HOME'] = parentHome;
  process.env['BELLWETHER_DAEMON_SOCKET'] = path.join(parentHome, 'daemon.sock');
  const stopFar = options.farDaemon ? await options.farDaemon(path.join(childHome, 'daemon.sock')) : undefined;

  const farClient = new HerdrClient({ label: 'machine:child-box', dial: (onReady) => {
    const socket = net.createConnection(far.socketPath);
    socket.on('connect', onReady);
    return socket;
  } });
  const nearClient = new HerdrClient({ socketPath: near.socketPath });
  const clientFor = async (host: string): Promise<HerdrClient> => (host === 'local' ? nearClient : (await resolve(host), farClient));

  // The entry on the machine that ran the session, with the paragraph its author wrote there.
  inHome(childHome, () => {
    store().putKnowledge({
      ...newKnowledgeEntry({ kind: 'pi', session: SESSION, host: os.hostname(), machineId: localMachineId(), cwd: farCwd, repo: 'bellwether', branch: 'main' }),
      names: ['writer'],
      description: { workedOn: 'the relay between two machines', canAnswer: 'why a link waits for a drain', wouldReread: 'src/daemon/relay-links.ts', doNotResume: 'for a change to the CLI', text: TEXT, writtenAt: '2026-05-01T00:00:00.000Z', writtenBy: 'agent' },
      knownAsOf: '2026-05-02T00:00:00.000Z',
      transcript: { path: farFile, checkedAt: '2026-05-03T00:00:00.000Z', present: true },
    });
  });

  const parentId = saveParent(emptyParent('pi', 'the-parent', '/work', { paneId: 'w1:p1' })).id;
  const links = new RelayLinks({ resolve, initialDelayMs: 50, maxDelayMs: 200, readTimeoutMs: 20_000, heartbeatMs: 1_000 });
  const socketPath = path.join(parentHome, 'daemon.sock');
  const daemon = await startDaemon({ socketPath, home: parentHome, links, factory: serviceFactory(clientFor, nearClient, links), pruneEveryMs: false });
  const parent = await DaemonClient.connect({ harness: 'pi', session: 'the-parent', cwd: '/work', host: 'parent-box', paneId: 'w1:p1', depth: 0, herdrSocket: near.socketPath }, { socketPath, home: parentHome, spawn: false });
  t.after(async () => {
    await parent.close();
    await daemon.close();
    await stopFar?.();
    await stopDaemonsUnder(root, childHome);
    await ssh.drop();
    process.env['BELLWETHER_HOME'] = saved.home;
    process.env['BELLWETHER_DAEMON_SOCKET'] = saved.socket;
  });
  // No child holds a link to that machine open yet, so the request opens one.
  links.sync();
  return { parentId, parentHome, childHome, farCwd, farFile, far, world, links, parent, ssh };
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

/** The parent's entry, which says the session ran on the other machine. */
function parentEntry(space: Room): string {
  return inHome(space.parentHome, () => {
    const entry = store().putKnowledge({
      ...newKnowledgeEntry({ kind: 'pi', session: SESSION, host: 'child-box', machineId: 'the-child-box-machine', cwd: '/work/elsewhere', repo: 'bellwether', branch: 'main' }),
      names: ['writer'],
      description: { workedOn: 'the relay between two machines', canAnswer: 'why a link waits for a drain', wouldReread: 'src/daemon/relay-links.ts', doNotResume: 'for a change to the CLI', text: TEXT, writtenAt: '2026-05-01T00:00:00.000Z', writtenBy: 'agent' },
      knownAsOf: '2026-05-02T00:00:00.000Z',
      transcript: { path: '/work/elsewhere/mirror.jsonl', checkedAt: '2026-05-03T00:00:00.000Z', present: true },
    });
    return entry.key;
  });
}

/** A daemon on the child's machine from 0.1.9: it serves the relay and answers anything newer with unknown_type. */
async function olderDaemon(socketPath: string): Promise<() => Promise<void>> {
  fs.mkdirSync(path.dirname(socketPath), { recursive: true });
  const sockets = new Set<net.Socket>();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => {});
    let buffer = '';
    socket.on('data', (chunk) => {
      buffer += chunk.toString('utf8');
      for (let index = buffer.indexOf('\n'); index >= 0; index = buffer.indexOf('\n')) {
        const line = buffer.slice(0, index);
        buffer = buffer.slice(index + 1);
        if (!line.trim()) continue;
        const request = JSON.parse(line) as { type: string };
        if (request.type === 'relay-subscribe') {
          socket.write(`${JSON.stringify({ type: 'relay-hello', protocol: 4, pid: process.pid, waiting: 0, version: '0.1.9', build: '150094f' })}\n`);
          socket.write(`${JSON.stringify({ type: 'relay-drained', sent: 0 })}\n`);
        } else {
          socket.write(`${JSON.stringify({ type: 'error', code: 'unknown_type', message: `unknown request type ${JSON.stringify(request.type)}` })}\n`);
        }
      }
    });
  });
  await new Promise<void>((done) => server.listen(socketPath, done));
  return async () => {
    for (const socket of sockets) socket.destroy();
    await new Promise<void>((done) => server.close(() => done()));
  };
}

test('a far machine whose Bellwether predates the consultation is refused by machine, version and the release that serves it, with nothing started', async (t) => {
  const space = await room(t, { farDaemon: (socketPath) => olderDaemon(socketPath) });
  const key = parentEntry(space);
  const created = harnessStarts(space.far).length;

  const failure = await space.parent.tool('agent_spawn', { resume: key, name: 'consult' }).catch((error: unknown) => error as Error);
  assert.ok(failure instanceof Error, 'the call refuses');
  assert.match(failure.message, /was not resumed, and nothing was started on machine child-box/);
  assert.match(failure.message, /machine child-box runs bellwether 0\.1\.9 build 150094f/, 'the refusal names the machine and the version it runs');
  assert.match(failure.message, /relay-knowledge-resume/, 'and the request that machine lacks');
  assert.match(failure.message, /came with bellwether 0\.1\.27/, 'and the release that serves it');
  assert.doesNotMatch(failure.message, /harness is not installed/, 'never a missing-harness line about a harness that machine may well have');

  assert.equal(harnessStarts(space.far).length, created, 'no harness started there');
  assert.equal(readParent(space.parentId)?.children.length ?? 0, 0, "the parent's registry holds no child");
  const kept = inHome(space.parentHome, () => store().knowledge(key));
  assert.equal(kept?.consulting, undefined, 'no marker was set on the entry the parent holds');
  const there = inHome(space.childHome, () => store().knowledgeEntries());
  assert.equal(there.length, 1, "the other machine's entry is untouched");
  assert.equal(there[0]?.consulting, undefined, 'and carries no marker either');
});

test('an entry whose card names another machine is resumed there: the far daemon starts the child, sets its marker, and answers with the pane', async (t) => {
  const space = await room(t);
  const key = parentEntry(space);
  const reply = await space.parent.tool('agent_spawn', { resume: key, name: 'consult' });
  assert.match(reply, /a consultation on machine child-box in pane /, reply);
  assert.match(reply, /That machine read its own entry, set the consulting marker and started the session there/, reply);
  // A session still connecting gets the notice kept for its hello, so nothing is typed into its pane.
  assert.equal(space.far.requests.filter((request) => request.method === 'agent.prompt').length, 0, 'the notice is never typed into the far pane');

  // The far machine started the session it holds, under the child id the parent chose.
  const [start] = harnessStarts(space.far);
  assert.ok(start, 'the far machine started a harness');
  assert.deepEqual(start.args.slice(start.args.indexOf('--session'), start.args.indexOf('--session') + 2), ['--session', space.farFile], 'on the session the entry names, in its own file');
  const there = inHome(space.childHome, () => store().knowledge(`pi:${SESSION}`));
  assert.equal(there?.description?.text, TEXT, 'that machine kept its paragraph');
  assert.equal(there?.knownAsOf, '2026-05-02T00:00:00.000Z', 'and the last working turn');
  assert.ok(there?.consulting?.childId, 'and marked the consultation running under a child id');
  assert.equal(there?.lineage[0]?.kind, 'consulted', 'with the stage that says who asked');

  // The parent's registry holds the child, on that machine, in the pane that machine answered with.
  const child = await until('the parent to hold the child', () => readParent(space.parentId)?.children[0]);
  assert.equal(child.host, 'child-box');
  assert.ok(space.world.panes.has(child.paneId), 'the pane it names runs there');
  assert.match(reply, new RegExp(`as child ${child.id}`));
  assert.equal(store().knowledge(key)?.consulting, undefined, "the parent's own mirror of the entry gained no marker");
});

test('a consultation on another machine whose start fails on a copy names the pane that may still be open, and says that the copy is gone', async (t) => {
  const space = await room(t);
  const key = parentEntry(space);
  const answer = space.world.answer.bind(space.world);
  space.world.answer = (request) =>
    harnessStart(request) !== undefined
      ? { error: { code: 'agent_start_failed', message: 'pi would not start' } }
      : request.method === 'pane.close' || request.method === 'tab.close'
        ? { error: { code: 'busy', message: 'refused the close' } }
        : answer(request);
  const moved = path.join(path.dirname(space.farCwd), 'elsewhere');
  fs.mkdirSync(moved, { recursive: true });

  const text = await space.parent.tool('agent_spawn', { resume: key, name: 'consult', cwd: moved }).then(() => '', (fault: Error) => fault.message);
  assert.match(text, /pi would not start\. Closing pane \S+ failed, so it may still be open and something may still run in it: .*Look at that pane before you start the session again/);
  assert.ok(text.includes(`. Bellwether removed the copy of its session that it had made for ${moved}`), text);
  assert.doesNotMatch(text, /nothing stayed|is gone/);
  assert.deepEqual(fs.readdirSync(path.dirname(space.farFile)), [path.basename(space.farFile)], 'the session itself stays');
});
