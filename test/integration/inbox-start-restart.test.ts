// Tier 2. A person's start that waits in the daemon's line when another daemon
// takes over. The packaged inbox-spawner runs as the daemon runs it, against
// the fake inbox, and each daemon is a process of its own, so the first one's
// queue ends with it.
import assert from 'node:assert/strict';
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { LOCAL_HOST } from '../../src/core/machine.ts';
import { emptyParent, readParent, saveParent, upsertChild } from '../../src/core/registry.ts';
import { startFakeHerdr, harnessStarts, type RecordedRequest } from '../fixtures/fake-herdr.ts';
import { startFakeInbox } from '../fixtures/fake-inbox.ts';
import { fakeWorld } from '../fixtures/fake-world.ts';
import { isolate } from '../fixtures/isolated.ts';
import { until } from '../fixtures/until.ts';

const ROOT = path.resolve(import.meta.dirname, '..', '..');

/** One machine whose daemons are processes: the fake inbox and herdr, three exited children, and a way to start a daemon. */
async function machine(t: test.TestContext, wait: (request: RecordedRequest) => Promise<void> | undefined) {
  const { root, home } = isolate(t, 'bellwether-inbox-start-');
  const inbox = await startFakeInbox();
  t.after(() => inbox.close());
  const world = fakeWorld('w1');
  const fake = await startFakeHerdr({ respond: (request) => world.respond(request), wait });
  world.emit = (frame) => fake.send(frame);
  t.after(() => fake.stop());

  const cwd = path.join(root, 'work');
  fs.mkdirSync(cwd);
  const holder = saveParent(emptyParent('claude-code', `holder-${path.basename(root)}`, root, { paneId: 'w1:p0', workspaceId: 'w1', herdrSocket: fake.socketPath })).id;
  // The quiet pass leaves a child alone for the first seconds after its record began.
  const at = new Date(Date.now() - 60_000).toISOString();
  for (const n of [1, 2, 3]) upsertChild(holder, { id: `c-line-${n}`, name: `worker-${n}`, kind: 'claude', harness: 'claude-code', paneId: `w1:p9${n}`, host: LOCAL_HOST, origin: 'spawn', cwd, startedAt: at, lastStatus: 'unknown', statusChangedAt: at, lastBusyAt: at, exitedAt: at, depth: 1, session: { kind: 'id', value: `example-session-${n}` } });

  const plugins = path.join(root, 'plugins');
  fs.mkdirSync(plugins, { mode: 0o700 });
  const presets = path.join(root, 'watches.json');
  fs.writeFileSync(presets, JSON.stringify({ presets: { inbox: { plugin: 'inbox-spawner', params: {}, owner: 'daemon', mayResume: true } } }), { mode: 0o600 });
  fs.writeFileSync(path.join(root, 'machine.json'), JSON.stringify({ herdr: { socket: fake.socketPath } }), { mode: 0o600 });
  const env = { ...process.env, BELLWETHER_HOME: home, BELLWETHER_PLUGINS: plugins, BELLWETHER_WATCHES: presets, BELLWETHER_CONFIG: path.join(root, 'config.json'), HERDR_SOCKET_PATH: fake.socketPath, YOUR_ATTENTION_URL: inbox.url, YOUR_ATTENTION_HOME: path.join(root, 'your-attention') };
  const socketPath = path.join(home, 'daemon.sock');
  const daemons: ChildProcess[] = [];
  const startOne = (): ChildProcess => {
    const daemon = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', '--import', path.join(ROOT, 'test/fixtures/quiet-machine.ts'), path.join(ROOT, 'src/daemon/main.ts'), '--socket', socketPath], { env, stdio: 'ignore' });
    daemons.push(daemon);
    return daemon;
  };
  t.after(async () => {
    for (const daemon of daemons) {
      if (daemon.exitCode !== null || daemon.signalCode !== null) continue;
      daemon.kill('SIGKILL');
      await once(daemon, 'exit');
    }
  });

  const steps = (n: number): string[] => inbox.frames.filter((frame) => frame['id'] === `s_example${n}` && frame.type.startsWith('start-')).map((frame) => frame.type);
  const ask = (n: number, time = 1): void => {
    const self = String(inbox.framesOf('spawner-hello')[0]?.['self']);
    inbox.start({ type: 'start', id: `s_example${n}`, key: `c${n}:${time}`, card: `c${n}`, agent: `claude:example-session-${n}`, harness: 'claude', session: `example-session-${n}`, host: self, by: 'person', why: 'answer', at: Date.now() });
  };
  const paired = async (): Promise<ChildProcess> => {
    const daemon = startOne();
    await until('the pairing request', () => inbox.pairs.length === 1);
    inbox.approve();
    await until('the spawner to connect', () => inbox.framesOf('spawner-hello').length === 1);
    return daemon;
  };
  /** `bellwether` as a person runs it in a terminal on this machine. */
  const command = async (...args: string[]): Promise<void> => void (await promisify(execFile)(process.execPath, ['--disable-warning=ExperimentalWarning', path.join(ROOT, 'src/cli.ts'), ...args], { env: { ...env, BELLWETHER_DAEMON_SOCKET: socketPath }, cwd }));
  return { inbox, world, fake, holder, socketPath, command, startOne, paired, steps, ask };
}

const never = new Promise<void>(() => {});

test('a start that waits in line when another daemon takes over runs once, and nobody asks again', async (t) => {
  // A resume looks for its session in herdr's pane list before it opens
  // anything. The first two wait there, so they hold both places.
  let blocked = false;
  const { inbox, fake, holder, socketPath, startOne, paired, steps, ask } = await machine(t, (request) => (blocked && request.method === 'pane.list' ? never : undefined));
  const first = await paired();
  blocked = true;
  for (const n of [1, 2, 3]) {
    ask(n);
    await until(`start ${n} to be taken`, () => steps(n).includes('start-accepted'));
  }
  await until('the third start to wait in line', () => steps(3).includes('start-queued'));

  const drain = net.createConnection(socketPath);
  drain.on('error', () => {});
  drain.once('connect', () => drain.end('{"type":"drain"}\n'));
  // The first two resumes hold a daemon that waits for them, so it ends the way a grace that runs out ends it.
  const gone = once(first, 'exit');
  const timer = setTimeout(() => first.kill('SIGKILL'), 1_000);
  await gone;
  clearTimeout(timer);
  assert.ok(!steps(3).includes('start-started'), 'the third start never ran under the first daemon');

  blocked = false;
  startOne();
  await until('the spawner of the next daemon', () => inbox.framesOf('spawner-hello').length === 2);
  await until('the third start to run under the next daemon', () => steps(3).includes('start-started'));
  assert.equal(readParent(holder)?.children.find((child) => child.id === 'c-line-3')?.exitedAt, undefined, 'its session runs');
  const starts = () => harnessStarts(fake).filter((start) => start.args.includes('example-session-3')).length;
  assert.equal(starts(), 1, 'one harness for the session');

  // A repeat of the same key from the inbox answers what the start came to.
  ask(3);
  await until('the repeat to hear the outcome', () => steps(3).filter((type) => type === 'start-started').length === 2);
  assert.equal(starts(), 1, 'and starts nothing');
});

test('a start cut after its pane opened ends as cut off under the next daemon and starts no second copy, whether that pane is there, gone or moved', async (t) => {
  let blocked = true;
  const { inbox, world, fake, holder, command, startOne, paired, steps, ask } = await machine(t, (request) => (blocked && request.method === 'agent.start' ? never : undefined));
  const first = await paired();
  const starts = (n: number) => harnessStarts(fake).filter((start) => start.args.includes(`example-session-${n}`)).length;
  // The daemon runs two resumes at a time, so two of the three states share a daemon.
  const opened = (n: number) => {
    const pane = [...world.panes.values()].find((one) => one.args?.includes(`example-session-${n}`));
    assert.ok(pane, `the pane of start ${n}`);
    return pane;
  };
  const cut = async (daemon: ChildProcess, ns: number[]): Promise<void> => {
    for (const n of ns) {
      ask(n);
      await until(`the start command for ${n}`, () => starts(n) === 1);
    }
    daemon.kill('SIGKILL');
    await once(daemon, 'exit');
    // No harness has named its session yet.
    for (const n of ns) delete opened(n).agent_session;
  };
  await cut(first, [1, 2]);
  world.panes.delete(opened(1).pane_id);
  const second = startOne();
  await until('the spawner of the second daemon', () => inbox.framesOf('spawner-hello').length === 2);
  await until('the first two starts to settle', () => [1, 2].every((n) => steps(n).includes('start-failed')));

  await cut(second, [3]);
  // A pane that moved to another workspace is in the list under a new id only.
  const moved = opened(3);
  world.panes.delete(moved.pane_id);
  world.panes.set('w2:p1', { ...moved, pane_id: 'w2:p1' });
  blocked = false;
  startOne();
  await until('the spawner of the third daemon', () => inbox.framesOf('spawner-hello').length === 3);
  await until('the third start to settle', () => steps(3).includes('start-failed'));
  for (const n of [1, 2, 3]) {
    assert.ok(!steps(n).includes('start-started'), `start ${n}: ${steps(n).join(', ')}`);
    assert.equal(starts(n), 1, `one start command for session ${n}`);
  }
  const reasons = inbox.framesOf('start-failed').map((frame) => String(frame['reason']));
  assert.deepEqual([...new Set(reasons)], ['cut off']);

  // What the messages tell a person to do frees the child: no session is connected, so nothing notes that the pane closed.
  world.panes.delete(opened(2).pane_id);
  ask(2, 2);
  await until('the refusal over the record', () => steps(2).includes('start-refused'));
  assert.match(String(inbox.framesOf('start-refused')[0]?.['detail']), /run `bellwether list` in a terminal on this machine, then ask again$/);
  await command('list');
  await until('the end of the child', () => readParent(holder)?.children.find((child) => child.id === 'c-line-2')?.exitedAt !== undefined);
  ask(2, 3);
  await until('the start after the step', () => steps(2).includes('start-started'));
  assert.equal(starts(2), 2);
});
