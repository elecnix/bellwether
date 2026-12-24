// Tier 2. A person's start that waits in the daemon's line when another daemon
// takes over. The packaged inbox-spawner runs as the daemon runs it, against
// the fake inbox, and each daemon is a process of its own, so the first one's
// queue ends with it.
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import test from 'node:test';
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
  const holder = saveParent(emptyParent('claude-code', `holder-${path.basename(root)}`, root, { paneId: 'w1:p0', workspaceId: 'w1' })).id;
  const at = new Date().toISOString();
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
  const ask = (n: number): void => {
    const self = String(inbox.framesOf('spawner-hello')[0]?.['self']);
    inbox.start({ type: 'start', id: `s_example${n}`, key: `c${n}:1`, card: `c${n}`, agent: `claude:example-session-${n}`, harness: 'claude', session: `example-session-${n}`, host: self, by: 'person', why: 'answer', at: Date.now() });
  };
  const paired = async (): Promise<ChildProcess> => {
    const daemon = startOne();
    await until('the pairing request', () => inbox.pairs.length === 1);
    inbox.approve();
    await until('the spawner to connect', () => inbox.framesOf('spawner-hello').length === 1);
    return daemon;
  };
  return { inbox, world, fake, holder, home, socketPath, startOne, paired, steps, ask };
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

test('a start cut after its pane opened runs under the next daemon once herdr says that pane is gone, and waits for a look while it is there', async (t) => {
  let blocked = true;
  const { inbox, world, fake, home, startOne, paired, steps, ask } = await machine(t, (request) => (blocked && request.method === 'agent.start' ? never : undefined));
  const first = await paired();
  const starts = (n: number) => harnessStarts(fake).filter((start) => start.args.includes(`example-session-${n}`)).length;
  for (const n of [1, 2]) {
    ask(n);
    await until(`the start command for ${n}`, () => starts(n) === 1);
  }
  const opened = (n: number) => [...world.panes.values()].find((pane) => pane.args?.includes(`example-session-${n}`));
  const gone = opened(1);
  const stays = opened(2);
  assert.ok(gone && stays && fs.existsSync(home));
  first.kill('SIGKILL');
  await once(first, 'exit');
  // Neither harness has named its session yet, and one pane closes while no daemon runs.
  delete stays.agent_session;
  world.panes.delete(gone.pane_id);

  blocked = false;
  startOne();
  await until('the spawner of the next daemon', () => inbox.framesOf('spawner-hello').length === 2);
  await until('both starts to settle', () => [1, 2].every((n) => steps(n).some((type) => type === 'start-started' || type === 'start-failed')));
  assert.ok(steps(1).includes('start-started'), `the start whose pane is gone: ${steps(1).join(', ')}`);
  assert.equal(starts(1), 2, 'which ran once more');
  assert.ok(steps(2).includes('start-failed'), `the start whose pane is there: ${steps(2).join(', ')}`);
  assert.equal(starts(2), 1, 'which did not run again');
});
