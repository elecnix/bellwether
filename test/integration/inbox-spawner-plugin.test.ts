// The inbox-spawner plugin against a fake inbox (issue #595, and the inbox's
// SPEC.md, "Spawners"): it pairs once for a spawner token, keeps a socket
// open, says hello with the hosts its pairing approved, and turns each start
// request into one resume request to its daemon, answering every step.
import assert from 'node:assert/strict';
import { getEventListeners } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { InboxSpawner } from '../../plugins/inbox-spawner/spawner.js';
import { startFakeInbox, type FakeInbox, type Frame } from '../fixtures/fake-inbox.ts';
import { ISOLATION_ROOT } from '../fixtures/isolation.ts';

type Answer = { outcome: 'resumed'; paneId?: string; session?: string; text: string } | { outcome: 'queued'; position: number; reason: string } | { outcome: 'refused'; reason: string };
type Request = { key: string; to: string; text: string; card?: string; by?: string };

interface Rig {
  inbox: FakeInbox;
  stateDir: string;
  requests: Request[];
  statuses: string[];
  machines: string[];
  answers: ((request: Request, queued: (answer: Answer) => void) => Promise<Answer>)[];
  /** How many listeners the spawner's abort signal holds. */
  /** Whether the daemon said that it marks each resume it starts. */
  keepRequests: boolean;
  listeners(): number;
  start(): { spawner: InboxSpawner; stop: () => Promise<void> };
}

async function rig(t: test.TestContext, options: { stateDir?: string; inbox?: FakeInbox; env?: Record<string, string> } = {}): Promise<Rig> {
  const inbox = options.inbox ?? (await startFakeInbox());
  if (!options.inbox) t.after(() => inbox.close());
  const stateDir = options.stateDir ?? fs.mkdtempSync(path.join(ISOLATION_ROOT, 'inbox-spawner-state-'));
  const home = fs.mkdtempSync(path.join(ISOLATION_ROOT, 'inbox-spawner-home-'));
  let signal: AbortSignal | undefined;
  const self: Rig = {
    inbox,
    stateDir,
    requests: [],
    statuses: [],
    machines: [],
    answers: [],
    keepRequests: true,
    listeners: () => (signal ? getEventListeners(signal, 'abort').length : 0),
    start() {
      const stop = new AbortController();
      const spawner = new InboxSpawner({
        stateDir,
        env: { YOUR_ATTENTION_URL: inbox.url, ...options.env },
        home,
        hostname: 'example-self.example.lan',
        machines: () => self.machines,
        resume: (request: Request, queued: (answer: Answer) => void) => {
          self.requests.push(request);
          const answer = self.answers.shift();
          return answer ? answer(request, queued) : Promise.resolve({ outcome: 'resumed', paneId: 'w1:p7', session: 'example-session', text: 'resumed' } as Answer);
        },
        status: (state: string, reason?: string) => self.statuses.push(`${state}${reason ? ` ${reason}` : ''}`),
        log: () => {},
        signal: stop.signal,
        WebSocket: globalThis.WebSocket,
        reconnectMs: 20,
        pairPollMs: 10,
        keepRequests: self.keepRequests,
      });
      signal = stop.signal;
      const running = spawner.run();
      const halt = async () => {
        stop.abort();
        await running;
      };
      t.after(halt);
      return { spawner, stop: halt };
    },
  };
  return self;
}

const start = (overrides: Partial<Frame> = {}): Frame => ({ type: 'start', id: 's_example1', key: 'c1:1', card: 'c1', agent: 'claude:example-8d93', harness: 'claude', session: 'example-8d93', host: 'example-self', origin: { name: 'fix-login', cwd: '/example/fix-login' }, by: 'person', why: 'answer', at: 1764694922000, ...overrides });

const steps = (inbox: FakeInbox, id = 's_example1') => inbox.frames.filter((frame) => frame['id'] === id && frame.type.startsWith('start-') && frame.type !== 'start-state').map(({ connection: _connection, ...frame }) => frame);

/** Pair the rig's spawner, approving the card the inbox shows, and wait for its hello. */
async function paired(r: Rig): Promise<ReturnType<Rig['start']>> {
  const running = r.start();
  await r.inbox.until('the pairing request', () => r.inbox.pairs.length === 1);
  r.inbox.approve();
  await r.inbox.until('the hello', () => r.inbox.framesOf('spawner-hello').length >= 1);
  return running;
}

test('the spawner pairs once for its hosts, keeps the token private, and says hello with the hosts the pairing approved', async (t) => {
  const r = await rig(t);
  r.machines = ['example-far'];
  const first = r.start();
  const pair = await r.inbox.until('the pairing request', () => r.inbox.pairs[0]);
  assert.equal(pair.role, 'spawner');
  assert.deepEqual(pair.hosts, ['example-self', 'example-far'], 'this machine, then each machine with child records');
  await r.inbox.until('the status that names the code', () => r.statuses.some((line) => /^waiting .*123456/.test(line)));
  r.inbox.approve();
  const hello = await r.inbox.until('the hello', () => r.inbox.framesOf('spawner-hello')[0]);
  assert.deepEqual(r.inbox.framesOf('auth').length, 1, 'the token goes in a first frame, since a WebSocket in Node sets no header');
  assert.equal(hello['protocol'], 1);
  assert.equal(hello['self'], 'example-self');
  assert.deepEqual(hello['hosts'], ['example-self', 'example-far']);
  assert.deepEqual(hello['harnesses'], ['claude', 'pi']);
  assert.deepEqual(hello['capabilities'], ['resume']);
  await r.inbox.until('start-state after the hello', () => r.inbox.framesOf('start-state').length === 1);
  await r.inbox.until('status ok', () => r.statuses.includes('ok'));
  const file = path.join(r.stateDir, 'pairing.json');
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  const kept = JSON.parse(fs.readFileSync(file, 'utf8')) as { token: string; url: string; id: string; hosts: string[] };
  assert.equal(kept.url, r.inbox.url);
  assert.match(kept.id, /^[A-Za-z0-9_-]{1,64}$/);
  await first.stop();

  r.machines = ['example-far', 'example-other'];
  r.start();
  await r.inbox.until('the second hello', () => r.inbox.framesOf('spawner-hello').length === 2);
  assert.equal(r.inbox.pairs.length, 1, 'a second run keeps the pairing');
  assert.deepEqual(r.inbox.framesOf('spawner-hello')[1]?.['hosts'], ['example-self', 'example-far'], 'never more hosts than the pairing approved');
});

test('a start resumes the session through the daemon once, and a second frame of its key answers the first outcome', async (t) => {
  const r = await rig(t);
  await paired(r);
  r.inbox.start(start());
  await r.inbox.until('start-started', () => steps(r.inbox).length === 2);
  assert.deepEqual(steps(r.inbox), [
    { type: 'start-accepted', id: 's_example1' },
    { type: 'start-started', id: 's_example1', host: 'example-self', place: 'pane w1:p7' },
  ]);
  assert.equal(r.requests.length, 1);
  assert.equal((r.requests[0] as { asked?: string }).asked, new Date(1764694922000).toISOString(), 'the request says when the person asked, however long it waited in the inbox');
  assert.deepEqual({ ...r.requests[0], text: undefined, asked: undefined }, { asked: undefined, key: 'inbox:c1:1', to: 'session:claude-code-example-8d93', card: 'c1', by: 'person', host: 'example-self', text: undefined });
  assert.equal(r.requests[0]?.text, '', 'the request carries no text of its own');
  r.inbox.start(start({ id: 's_example2' }));
  await r.inbox.until('the repeat', () => steps(r.inbox, 's_example2').length === 2);
  assert.deepEqual(steps(r.inbox, 's_example2').map((frame) => frame.type), ['start-accepted', 'start-started']);
  assert.equal(r.requests.length, 1, 'a key seen before starts nothing');
  const before = Date.now();
  r.inbox.start(start({ id: 's_example3', key: 'c3:1', at: before + 3_600_000 }));
  await r.inbox.until('the request of a clock that runs ahead', () => r.requests.length === 2);
  const ahead = Date.parse(String((r.requests[1] as { asked?: string }).asked));
  assert.ok(ahead >= before && ahead <= Date.now(), 'which counts from when the plugin took it');
  r.inbox.closeSockets(1001, 'example restart');
  await r.inbox.until('start-state on the next hello', () => r.inbox.framesOf('start-state').length === 2);
  assert.deepEqual((r.inbox.framesOf('start-state')[1]?.['requests'] as { id: string }[]).find((one) => one.id === 's_example2'), { id: 's_example2', state: 'started' });
});

test('a start the daemon queues reports its place, then starts', async (t) => {
  const r = await rig(t);
  await paired(r);
  let release: (answer: Answer) => void = () => {};
  r.answers.push((_request, queued) => {
    queued({ outcome: 'queued', position: 1, reason: '2 resumes run on this machine now; this one is number 1 in line' });
    return new Promise<Answer>((resolve) => (release = resolve));
  });
  r.inbox.start(start());
  await r.inbox.until('start-queued', () => steps(r.inbox).length === 2);
  assert.deepEqual(steps(r.inbox)[1], { type: 'start-queued', id: 's_example1', position: 1, reason: '2 resumes run on this machine now; this one is number 1 in line' });
  r.inbox.start(start({ id: 's_example1' }));
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(r.requests.length, 1, 'a key in flight joins the first request');
  release({ outcome: 'resumed', session: 'example-session', text: 'resumed' });
  await r.inbox.until('start-started', () => steps(r.inbox).some((frame) => frame.type === 'start-started'));
  assert.deepEqual(steps(r.inbox).at(-1), { type: 'start-started', id: 's_example1', host: 'example-self', place: 'session example-session' });
});

test("a refusal carries the inbox's reason, and a request outside the spawner's rules never reaches the daemon", async (t) => {
  const r = await rig(t);
  await paired(r);
  r.answers.push(async () => ({ outcome: 'refused', reason: 'already live: writer (child example-1) still runs in pane w1:p3' }));
  r.inbox.start(start());
  await r.inbox.until('the refusal', () => steps(r.inbox).length === 2);
  assert.deepEqual(steps(r.inbox)[1], { type: 'start-refused', id: 's_example1', reason: 'already live', detail: 'writer (child example-1) still runs in pane w1:p3' });
  r.inbox.start(start({ id: 's_example2', key: 'c2:1', by: 'extension' }));
  r.inbox.start(start({ id: 's_example3', key: 'c3:1', host: 'example-unserved' }));
  r.inbox.start(start({ id: 's_example4', key: 'c4:1', harness: 'codex' }));
  await r.inbox.until('three refusals', () => [2, 3, 4].every((n) => steps(r.inbox, `s_example${n}`).length === 1));
  assert.deepEqual([2, 3, 4].map((n) => steps(r.inbox, `s_example${n}`)[0]?.['reason']), ['not allowed', 'not allowed', 'harness missing']);
  assert.equal(r.requests.length, 1, 'only the first reached the daemon');
});

test('a revoked token pairs again, and a socket the inbox closes reconnects', async (t) => {
  const r = await rig(t);
  await paired(r);
  r.inbox.closeSockets(1001, 'example restart');
  await r.inbox.until('a reconnect', () => r.inbox.framesOf('spawner-hello').length === 2);
  r.inbox.revoke();
  await r.inbox.until('a second pairing request', () => r.inbox.pairs.length === 2);
  r.inbox.approve(1);
  await r.inbox.until('a hello on the new token', () => r.inbox.framesOf('spawner-hello').length === 3);
});

test('a sleep leaves no listener on the signal, so a long watch keeps one abort listener per connection', async (t) => {
  // The signal lives as long as the plugin, so a sleep or a socket that leaves its listener behind adds one per wait and per reconnect (issue #862).
  const r = await rig(t);
  const running = r.start();
  const warnings: string[] = [];
  const onWarning = (warning: Error & { name?: string; emitter?: string; count?: number }) => warnings.push(warning.name ?? '');
  process.on('warning', onWarning);
  t.after(() => process.off('warning', onWarning));
  await r.inbox.until('the pairing request', () => r.inbox.pairs.length === 1);
  r.inbox.approve();
  await r.inbox.until('the hello', () => r.inbox.framesOf('spawner-hello').length === 1);
  // Paired, an older Node keeps one listener per fetch until garbage collection, so the socket's count is the floor to compare from, not a fixed number.
  const held = r.listeners();
  assert.ok(held >= 1, 'the open socket holds a listener');
  const hellos = 12;
  for (let n = 2; n <= hellos; n++) {
    r.inbox.closeSockets(1001, 'example restart');
    await r.inbox.until(`hello ${n}`, () => r.inbox.framesOf('spawner-hello').length === n);
    assert.ok(r.listeners() <= held, `after ${n - 1} reconnects: ${r.listeners()} listeners, ${held} at the first hello`);
  }
  await running.stop();
  assert.ok(r.listeners() < held, `a stopped spawner holds one fewer: ${r.listeners()} listeners, ${held} at the first hello`);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(warnings.filter((name) => name === 'MaxListenersExceededWarning'), []);
});

test('a pairing the person denies leaves the spawner waiting, with nothing sent to the inbox socket', async (t) => {
  const r = await rig(t);
  r.start();
  await r.inbox.until('the pairing request', () => r.inbox.pairs.length === 1);
  r.inbox.deny();
  await r.inbox.until('the denial status', () => r.statuses.some((line) => /^waiting .*denied/.test(line)));
  assert.equal(r.inbox.opened, 0);
  assert.equal(fs.existsSync(path.join(r.stateDir, 'pairing.json')), false);
});

test('a machine that gains child records joins the hello on a new socket, within the hosts the pairing approved', async (t) => {
  const r = await rig(t);
  r.machines = ['example-far'];
  const { spawner } = await paired(r);
  r.inbox.closeSockets(1001, 'example restart');
  r.machines = [];
  await r.inbox.until('a hello without the far machine', () => r.inbox.framesOf('spawner-hello').length === 2);
  assert.deepEqual(r.inbox.framesOf('spawner-hello')[1]?.['hosts'], ['example-self']);
  r.machines = ['example-far'];
  spawner.machinesChanged();
  await r.inbox.until('a hello with it again', () => r.inbox.framesOf('spawner-hello').length === 3);
  assert.deepEqual(r.inbox.framesOf('spawner-hello')[2]?.['hosts'], ['example-self', 'example-far']);
  const opened = r.inbox.opened;
  spawner.machinesChanged();
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(r.inbox.opened, opened, 'the same hosts open no new socket');
});

test("the hello lists this machine's key id once the pairing approved it", async (t) => {
  const r = await rig(t);
  await paired(r);
  const [asked] = r.inbox.pairs[0]?.asked ?? [];
  assert.equal(asked?.host, 'example-self');
  assert.match(String(asked?.id), /^[0-9a-f]{32}$/);
  assert.deepEqual(r.inbox.framesOf('spawner-hello')[0]?.['machines'], [asked]);
});

test('a pairing whose inbox kept no machine id pairs again when the inbox refuses the id, and its hello then carries it', async (t) => {
  const r = await rig(t);
  r.start();
  await r.inbox.until('the pairing request', () => r.inbox.pairs.length === 1);
  // An inbox from before machine ids ignored them at pairing, and refuses them at hello once it learns them.
  r.inbox.approve(0, { machines: false });
  await r.inbox.until('a second pairing request', () => r.inbox.pairs.length === 2);
  assert.ok(r.statuses.some((line) => /^waiting .*pairs again/.test(line)), r.statuses.join('\n'));
  r.inbox.approve(1);
  await r.inbox.until('a hello the inbox keeps', () => r.statuses.at(-1) === 'ok' && r.inbox.framesOf('spawner-hello').length === 2);
  assert.deepEqual(r.inbox.framesOf('spawner-hello')[1]?.['machines'], r.inbox.pairs[1]?.asked);
});

test('an inbox that refuses the id after the second pairing leaves the spawner serving its hosts by name, with no third card', async (t) => {
  const r = await rig(t);
  r.start();
  await r.inbox.until('the pairing request', () => r.inbox.pairs.length === 1);
  r.inbox.approve(0, { machines: false });
  await r.inbox.until('a second pairing request', () => r.inbox.pairs.length === 2);
  r.inbox.approve(1, { machines: false });
  await r.inbox.until('a hello without machine ids', () => r.inbox.framesOf('spawner-hello').find((hello) => hello['machines'] === undefined));
  await r.inbox.until('the socket kept', () => r.statuses.at(-1) === 'ok');
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(r.inbox.pairs.length, 2, 'no third pairing card');
  assert.ok(r.statuses.some((line) => /^degraded .*by name only/.test(line)), r.statuses.join('\n'));
});

test('a machine key that cannot be read leaves the spawner pairing and serving its hosts by name', async (t) => {
  const attention = fs.mkdtempSync(path.join(ISOLATION_ROOT, 'inbox-spawner-attention-'));
  // A directory where the key should be: no read or mint can give an id.
  fs.mkdirSync(path.join(attention, 'machine-key'));
  const r = await rig(t, { env: { YOUR_ATTENTION_HOME: attention } });
  await paired(r);
  assert.deepEqual(r.inbox.pairs[0]?.asked, [], 'the pairing asks for no machine id');
  assert.equal(r.inbox.framesOf('spawner-hello')[0]?.['machines'], undefined);
  r.inbox.start(start());
  await r.inbox.until('the start', () => steps(r.inbox).at(-1)?.type === 'start-started');
});

const keptStart = (r: Rig, key = 'c1:1') => (JSON.parse(fs.readFileSync(path.join(r.stateDir, 'starts.json'), 'utf8')) as Record<string, { at: string; start?: Frame; steps: Frame[] }>)[key];

test('a start with no outcome is asked again by the next run of the plugin, under its key, and its request leaves the file once answered', async (t) => {
  const r = await rig(t);
  const first = await paired(r);
  r.answers.push((_request, queued) => {
    queued({ outcome: 'queued', position: 1, reason: 'example line' });
    return new Promise<Answer>(() => {});
  });
  r.inbox.start(start());
  await r.inbox.until('start-queued', () => steps(r.inbox).length === 2);
  assert.equal(keptStart(r)?.start?.['session'], 'example-8d93', 'the request waits on disk');
  assert.equal(fs.statSync(path.join(r.stateDir, 'starts.json')).mode & 0o777, 0o600);
  await first.stop();

  r.start();
  await r.inbox.until('the outcome', () => steps(r.inbox).some((frame) => frame.type === 'start-started'));
  assert.equal(r.requests.length, 2);
  assert.deepEqual(r.requests[1], r.requests[0], 'the same request, under the same key');
  assert.deepEqual(steps(r.inbox).map((frame) => frame.type), ['start-accepted', 'start-queued', 'start-started'], 'no step goes twice');
  assert.equal(keptStart(r)?.start, undefined, 'an answered request leaves the file');

  r.inbox.closeSockets(1001, 'example restart');
  await r.inbox.until('the next hello', () => r.inbox.framesOf('start-state').length === 3);
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(r.requests.length, 2, 'a finished start is not asked again');
});

test('a socket that comes back while the daemon still works on a start asks nothing again', async (t) => {
  const r = await rig(t);
  await paired(r);
  r.answers.push(() => new Promise<Answer>(() => {}));
  r.inbox.start(start());
  await r.inbox.until('the request', () => r.requests.length === 1);
  r.inbox.closeSockets(1001, 'example restart');
  await r.inbox.until('the next hello', () => r.inbox.framesOf('start-state').length === 2);
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(r.requests.length, 1);
});

test('a start older than a day is dropped, with a step that says so', async (t) => {
  const r = await rig(t);
  const first = await paired(r);
  r.answers.push(() => new Promise<Answer>(() => {}));
  r.inbox.start(start());
  await r.inbox.until('the request', () => r.requests.length === 1);
  await first.stop();
  const file = path.join(r.stateDir, 'starts.json');
  const kept = JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, { at: string }>;
  (kept['c1:1'] as { at: string }).at = new Date(Date.now() - 25 * 3_600_000).toISOString();
  fs.writeFileSync(file, JSON.stringify(kept));

  r.start();
  await r.inbox.until('the last step', () => steps(r.inbox).some((frame) => frame.type === 'start-failed'));
  assert.deepEqual(steps(r.inbox).at(-1), { type: 'start-failed', id: 's_example1', reason: 'too old', detail: 'the request waited more than 24 hours, so the spawner dropped it. Ask again to start the session' });
  assert.equal(r.requests.length, 1, 'the daemon never hears of it');
  assert.equal(keptStart(r)?.start, undefined);
});

test('a resume that was cut off reaches the card as a failure, in the words the daemon gave', async (t) => {
  const r = await rig(t);
  await paired(r);
  const said = 'the daemon stopped while it was starting writer, which may or may not run now. Look at herdr pane w1:p50. If the session does not run there, close that pane, then ask again';
  r.answers.push(async () => ({ outcome: 'refused', reason: `cut off: ${said}` }));
  r.inbox.start(start());
  await r.inbox.until('the last step', () => steps(r.inbox).length === 2);
  // The inbox prints a failure's detail as it stands (your-attention, web/start-line.js, `case 'failed'`), and only a fixed sentence for a refusal it lists.
  assert.deepEqual(steps(r.inbox)[1], { type: 'start-failed', id: 's_example1', reason: 'cut off', detail: said });
});

test('under a daemon that leaves no mark on a resume, the plugin keeps no request and asks nothing again', async (t) => {
  const r = await rig(t);
  r.keepRequests = false;
  const first = await paired(r);
  r.answers.push(() => new Promise<Answer>(() => {}));
  r.inbox.start(start());
  await r.inbox.until('the request', () => r.requests.length === 1);
  assert.equal(keptStart(r)?.start, undefined);
  assert.equal((r.requests[0] as { asked?: string }).asked, undefined);
  await first.stop();
  r.start();
  await r.inbox.until('the next hello', () => r.inbox.framesOf('start-state').length === 2);
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(r.requests.length, 1);
});

test('an outcome that comes while the socket is down reaches the inbox on the next one, once', async (t) => {
  const r = await rig(t);
  const { spawner } = await paired(r);
  let answer: (given: Answer) => void = () => {};
  r.answers.push(() => new Promise<Answer>((resolve) => (answer = resolve)));
  r.inbox.start(start());
  await r.inbox.until('the request', () => r.requests.length === 1);
  r.inbox.closeSockets(1001, 'example restart');
  while (spawner.send) await new Promise((resolve) => setImmediate(resolve));
  answer({ outcome: 'resumed', paneId: 'w1:p50', session: 'example-session', text: 'resumed' });
  await r.inbox.until('the outcome', () => steps(r.inbox).some((frame) => frame.type === 'start-started'));
  const hellos = r.inbox.framesOf('start-state').length;
  r.inbox.closeSockets(1001, 'example restart');
  await r.inbox.until('another hello', () => r.inbox.framesOf('start-state').length > hellos);
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(steps(r.inbox).filter((frame) => frame.type === 'start-started').length, 1, 'an acknowledged step goes once');
});

test('five hundred newer starts do not push out a start with no outcome', async (t) => {
  const r = await rig(t);
  const first = await paired(r);
  r.answers.push(() => new Promise<Answer>(() => {}));
  r.inbox.start(start());
  await r.inbox.until('the request', () => r.requests.length === 1);
  await first.stop();
  const file = path.join(r.stateDir, 'starts.json');
  const kept = JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, unknown>;
  for (let n = 0; n < 500; n += 1) kept[`c-new-${n}:1`] = { id: `s_new${n}`, at: new Date(Date.now() + 60_000).toISOString(), steps: [{ type: 'start-started', id: `s_new${n}` }] };
  fs.writeFileSync(file, JSON.stringify(kept));
  r.answers.push(() => new Promise<Answer>(() => {}));
  r.start();
  await r.inbox.until('the request again', () => r.requests.length === 2);
  assert.ok(keptStart(r)?.start, 'it still waits on disk');
});
