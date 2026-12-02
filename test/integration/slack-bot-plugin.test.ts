// Tier 2: the slack-bot plugin against a fake Slack, its Web API and its
// Socket Mode WebSocket (test/fixtures/fake-slack.ts), and a fake claim holder
// that speaks the hand-off on a loopback port. The bot's core runs in this
// process with a lock of the test's own, because the plugin's lock file needs
// macOS's O_EXLOCK; the last cases run the packaged plugin under the
// supervisor, the real lock on macOS and the refusal elsewhere. Every value is
// synthetic.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import test from 'node:test';
import { store } from '../../src/core/store/index.ts';
import { addWatch } from '../../src/core/watches.ts';
import { WatchSupervisor } from '../../src/daemon/watch-supervisor.ts';
import { slackClient } from '../../plugins/_lib/slack.js';
import { SlackBot, botParams } from '../../plugins/slack-bot/bot.js';
import { readClaim } from '../../plugins/slack-bot/claim.js';
import { startFakeSlack, type FakeSlack } from '../fixtures/fake-slack.ts';
import { ISOLATION_ROOT } from '../fixtures/isolation.ts';

const PROTOCOL = 'example-claim/1';
const HEADER = 'x-example-claim';
const ALLOWED = 'UEXAMPLE1';
const HOLDER = { pid: process.pid, cwd: '/example/cwd', startedAt: '2026-12-02T10:00:00.000Z', sessionId: 'pi-session-example' };

async function freePort(): Promise<number> {
  const server = http.createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

async function waitFor<T>(what: string, read: () => T | undefined | false, ms = 10_000): Promise<T> {
  const until = Date.now() + ms;
  for (;;) {
    const value = read();
    if (value) return value;
    if (Date.now() > until) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

/** A lock that lives in this process, with the same contract as the plugin's darwin one. */
function memoryLock() {
  const files = new Map<string, Record<string, unknown> & { pid: number; port: number }>();
  return {
    files,
    take(file: string, record: { pid: number; port: number; cwd: string; startedAt: string }) {
      if (files.has(file)) return undefined;
      files.set(file, record);
      return { release: () => void files.delete(file) };
    },
    holder(file: string) {
      return files.get(file) as never;
    },
  };
}

/** The host the plugin/1 side would give: it keeps what the bot sends, and drops an id it already has, as the daemon does. */
function fakeHost(since = 'now') {
  const stop = new AbortController();
  const events: { id: string; kind: string; text: string; meta?: Record<string, string>; cursor?: unknown }[] = [];
  const statuses: { status: string; reason?: string }[] = [];
  const host = {
    init: { watch: { id: 'w_example', name: 'example' }, params: {}, secrets: {}, hasCursor: false, since, stateDir: fs.mkdtempSync(path.join(ISOLATION_ROOT, 'slack-bot-state-')) },
    async emit(event: (typeof events)[number]) {
      if (!events.some((seen) => seen.id === event.id)) events.push(event);
    },
    cursor() {},
    status(status: string, reason?: string) {
      statuses.push({ status, ...(reason ? { reason } : {}) });
    },
    done() {},
    onCall() {},
    paused: () => false,
    onResume() {},
    onFeedback() {},
    signal: stop.signal,
  };
  return { host, events, statuses, stop };
}

/** A client that holds the claim the way the operator's existing client does: GET /claim, POST /release with the header. */
async function fakeHolder(port: number, record: Record<string, unknown>, onRelease: () => void = () => {}) {
  let released = false;
  const server = http.createServer((request, response) => {
    if (request.headers.host !== `127.0.0.1:${port}` && request.headers.host !== `localhost:${port}`) {
      response.writeHead(403).end();
      return;
    }
    if (request.method === 'GET' && request.url === '/claim') {
      response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ protocol: PROTOCOL, holder: record }));
      return;
    }
    if (request.method === 'POST' && request.url === '/release' && request.headers[HEADER] === 'release') {
      released = true;
      onRelease();
      response.on('finish', () => {
        server.close();
        server.closeAllConnections();
      });
      response.writeHead(202, { connection: 'close' }).end('{}');
      return;
    }
    response.writeHead(request.url === '/release' ? 403 : 404).end();
  });
  await new Promise<void>((resolve) => server.listen({ port, host: '127.0.0.1', exclusive: true }, resolve));
  return {
    released: () => released,
    close: () =>
      new Promise<void>((resolve) => {
        if (!server.listening) return resolve();
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

async function world(options: { takeOver?: boolean; since?: string } = {}) {
  const slack = await startFakeSlack('xoxb-example-bot', 'xapp-example-app');
  slack.ims.push({ id: 'D0EXAMPLE1', user: ALLOWED }, { id: 'D0EXAMPLE9', user: 'UEXAMPLE9' });
  slack.history['D0EXAMPLE1'] = [];
  slack.history['D0EXAMPLE9'] = [];
  const port = await freePort();
  const claim = { port, lockPath: '/example/locks/example.lock', protocol: PROTOCOL, header: HEADER };
  const lock = memoryLock();
  const { host, events, statuses } = fakeHost(options.since);
  const bot = new SlackBot({
    host: host as never,
    params: botParams({ allow: [ALLOWED], claim, ...(options.takeOver ? { takeOver: true } : {}) }),
    web: slackClient({ token: 'xoxb-example-bot', base: slack.base }),
    connectionUrl: async () => String((await slackClient({ token: 'xapp-example-app', base: slack.base })('apps.connections.open', {})).url),
    WebSocket: globalThis.WebSocket,
    lock,
    holder: HOLDER,
    stateDir: host.init.stateDir,
    reconnectMs: 50,
    helloMs: 200,
    log: () => {},
  });
  return { slack, bot, claim, lock, events, statuses };
}

const dm = (ts: string, text: string, user = ALLOWED) => ({ type: 'message', channel: 'D0EXAMPLE1', channel_type: 'im', user, ts, text });

async function finish(slack: FakeSlack, bot: SlackBot) {
  await bot.drop();
  await slack.close();
}

test('a direct message from an allowed sender arrives once, a stranger’s and the bot’s own do not, and a delivered one gets the reaction', async () => {
  const { slack, bot, events } = await world();
  try {
    assert.equal(await bot.start(), 'connected');
    await waitFor('the history read', () => slack.calls.some((call) => call.method === 'conversations.list'));
    slack.sendEvent(dm('1900000001.000100', 'hello from an example user'));
    slack.sendEvent(dm('1900000002.000100', 'from a stranger', 'UEXAMPLE9'));
    slack.sendEvent(dm('1900000003.000100', 'from the bot', 'UEXAMPLEBOT'));
    slack.sendEvent(dm('1900000001.000100', 'hello from an example user'));
    await waitFor('the acks', () => slack.acks.length === 4);
    await waitFor('the event', () => events.length === 1);
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.deepEqual(events.map((event) => [event.id, event.kind, event.text]), [['D0EXAMPLE1-1900000001.000100', 'dm', 'hello from an example user']]);
    assert.deepEqual(events[0]?.cursor, { dm: { D0EXAMPLE1: '1900000001.000100' }, from: (events[0]?.cursor as { from: string }).from });
    await bot.delivered('D0EXAMPLE1-1900000001.000100');
    const reaction = slack.calls.find((call) => call.method === 'reactions.add');
    assert.deepEqual(reaction?.params, { channel: 'D0EXAMPLE1', timestamp: '1900000001.000100', name: 'eyes' });
    assert.equal(slack.opened, 1, 'one Socket Mode connection');
  } finally {
    await finish(slack, bot);
  }
});

test('a direct message sent while the bot was down arrives from history at connect', async () => {
  const { slack, bot, events } = await world({ since: '2026-01-01T00:00:00Z' });
  slack.history['D0EXAMPLE1'] = [{ ts: '1800000000.000100', text: 'sent while the bot was down', user: ALLOWED }];
  slack.history['D0EXAMPLE9'] = [{ ts: '1800000001.000100', text: 'a stranger’s direct message', user: 'UEXAMPLE9' }];
  try {
    await bot.start();
    await waitFor('the history event', () => events.length === 1);
    assert.equal(events[0]?.text, 'sent while the bot was down');
    assert.ok(!slack.calls.some((call) => call.method === 'conversations.history' && call.params['channel'] === 'D0EXAMPLE9'), 'the bot reads only the allowed senders’ conversations');
  } finally {
    await finish(slack, bot);
  }
});

test('a mention joins its thread, a reply there arrives, a reply elsewhere does not, and the reply tool joins the thread it starts', async () => {
  const { slack, bot, events } = await world();
  try {
    await bot.start();
    slack.sendEvent({ type: 'app_mention', channel: 'C0EXAMPLE1', user: ALLOWED, ts: '1900000010.000100', text: '<@UEXAMPLEBOT> have a look' });
    slack.sendEvent({ type: 'message', channel: 'C0EXAMPLE1', channel_type: 'channel', user: ALLOWED, ts: '1900000011.000100', thread_ts: '1900000010.000100', text: 'more detail' });
    slack.sendEvent({ type: 'message', channel: 'C0EXAMPLE1', channel_type: 'channel', user: ALLOWED, ts: '1900000012.000100', thread_ts: '1800000000.000100', text: 'another thread' });
    await waitFor('two events', () => events.length === 2);
    assert.deepEqual(events.map((event) => event.kind), ['mention', 'thread-reply']);
    const result = await bot.call('reply', { channel: 'C0EXAMPLE2', text: 'an example answer' });
    assert.equal(result.ok, true);
    const posted = slack.calls.find((call) => call.method === 'chat.postMessage');
    assert.deepEqual(posted?.params, { channel: 'C0EXAMPLE2', text: 'an example answer' });
    const rootTs = /ts (\S+)\./.exec(result.text ?? '')?.[1];
    slack.sendEvent({ type: 'message', channel: 'C0EXAMPLE2', channel_type: 'channel', user: ALLOWED, ts: '1900000013.000100', thread_ts: rootTs, text: 'answering the bot' });
    await waitFor('the reply in the bot’s thread', () => events.length === 3);
    assert.deepEqual(await bot.call('react', { channel: 'C0EXAMPLE1', ts: '1900000010.000100', name: 'white_check_mark' }), { ok: true, text: 'Reacted with :white_check_mark: to 1900000010.000100 in C0EXAMPLE1.' });
  } finally {
    await finish(slack, bot);
  }
});

test('another holder of the claim keeps the bot disconnected, and the health reason names its pid and start', async () => {
  const { slack, bot, claim, statuses } = await world();
  const holder = await fakeHolder(claim.port, { pid: 31337, cwd: '/example/other', startedAt: '2026-12-01T09:00:00.000Z' });
  try {
    assert.equal(await bot.start(), 'unclaimed');
    assert.match(statuses.at(-1)?.reason ?? '', /pid 31337, started at 2026-12-01T09:00:00.000Z/);
    assert.equal(statuses.at(-1)?.status, 'waiting');
    assert.ok(!slack.calls.some((call) => call.method === 'apps.connections.open'), 'no second Socket Mode connection');
    assert.equal(holder.released(), false, 'a plain claim never takes over');
  } finally {
    await holder.close();
    await finish(slack, bot);
  }
});

test('a lock another client holds keeps the bot disconnected and frees the port it bound', async () => {
  const { slack, bot, claim, lock, statuses } = await world();
  lock.files.set(claim.lockPath, { pid: 31338, cwd: '/example/other', startedAt: '2026-12-01T09:00:00.000Z', port: claim.port + 1 });
  try {
    assert.equal(await bot.start(), 'unclaimed');
    assert.match(statuses.at(-1)?.reason ?? '', /pid 31338/);
    assert.equal(await readClaim(claim), undefined, 'the bot closed the port it bound');
    assert.ok(!slack.calls.some((call) => call.method === 'apps.connections.open'));
  } finally {
    await finish(slack, bot);
  }
});

test('takeOver asks the holder to let go and connects once it has', async () => {
  const { slack, bot, claim, lock } = await world({ takeOver: true });
  const holder = await fakeHolder(claim.port, { pid: 31339, cwd: '/example/other', startedAt: '2026-12-01T09:00:00.000Z' });
  try {
    assert.equal(await bot.start(), 'connected');
    assert.equal(holder.released(), true);
    assert.deepEqual(await readClaim(claim), HOLDER);
    assert.equal(lock.files.get(claim.lockPath)?.port, claim.port, 'the lock record names the claim port');
  } finally {
    await holder.close();
    await finish(slack, bot);
  }
});

test('a release request disconnects the bot, drops its lock and closes its port, and the bot stays off', async () => {
  const { slack, bot, claim, lock, statuses } = await world();
  try {
    await bot.start();
    await waitFor('the open socket', () => slack.sockets.size === 1);
    const { requestRelease } = await import('../../plugins/slack-bot/claim.js');
    assert.equal(await requestRelease(claim, claim.port, { pollMs: 10 }), undefined);
    await waitFor('the closed socket', () => slack.sockets.size === 0);
    assert.equal(lock.files.size, 0);
    assert.equal(await readClaim(claim), undefined);
    assert.match(statuses.at(-1)?.reason ?? '', /let go and stays disconnected/);
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.equal(slack.opened, 1, 'it does not reconnect on its own');
  } finally {
    await finish(slack, bot);
  }
});

test('a connection that opens and never says hello closes after the wait, and the bot connects again', async () => {
  const { slack, bot, statuses } = await world();
  slack.silent = 1;
  try {
    const started = bot.start();
    await waitFor('a second connection', () => slack.opened === 2);
    assert.ok(statuses.some((status) => status.status === 'degraded' && /did not say hello/.test(status.reason ?? '')), JSON.stringify(statuses));
    assert.equal(await started, 'connected');
    await waitFor('ok again', () => statuses.at(-1)?.status === 'ok');
    slack.sendEvent(dm('1900000020.000100', 'after the silent connection'));
    await waitFor('the open socket', () => slack.sockets.size === 1);
  } finally {
    await finish(slack, bot);
  }
});

test('a dropped connection reconnects while the claim is held, and a stop gives everything back', async () => {
  const { slack, bot, claim, lock, statuses } = await world();
  try {
    await bot.start();
    await waitFor('the open socket', () => slack.sockets.size === 1);
    slack.dropSockets();
    await waitFor('a second connection', () => slack.opened === 2 && slack.sockets.size === 1);
    assert.ok(statuses.some((status) => status.status === 'degraded'));
    await waitFor('ok again', () => statuses.at(-1)?.status === 'ok');
    await bot.drop();
    await waitFor('the closed socket', () => slack.sockets.size === 0);
    assert.equal(lock.files.size, 0);
    assert.equal(await readClaim(claim), undefined);
  } finally {
    await finish(slack, bot);
  }
});

test('under the supervisor, the packaged plugin refuses on a platform without O_EXLOCK and says why', { skip: process.platform === 'darwin' && 'macOS runs the plugin, which the next case covers' }, async () => {
  const root = fs.mkdtempSync(path.join(ISOLATION_ROOT, 'slack-bot-supervised-'));
  const tokens = path.join(root, 'tokens.env');
  fs.writeFileSync(tokens, 'EXAMPLE_BOT=xoxb-example-bot\nEXAMPLE_APP=xapp-example-app\n', { mode: 0o600 });
  const params = { allow: [ALLOWED], claim: { port: await freePort(), lockPath: path.join(root, 'example.lock'), protocol: PROTOCOL, header: HEADER } };
  const presets = path.join(root, 'watches.json');
  fs.writeFileSync(presets, JSON.stringify({ presets: { 'example-bot': { plugin: 'slack-bot', params, secrets: { SLACK_BOT_TOKEN: `file:${tokens}#EXAMPLE_BOT`, SLACK_APP_TOKEN: `file:${tokens}#EXAMPLE_APP` } } } }), { mode: 0o600 });
  const local = path.join(root, 'local');
  fs.mkdirSync(local, { mode: 0o700 });
  const supervisor = new WatchSupervisor({ roots: { packaged: path.resolve(import.meta.dirname, '../../plugins'), local }, presets, env: { PATH: process.env['PATH'] ?? '', HOME: root, LANG: 'C.UTF-8', TMPDIR: root } });
  const id = addWatch(store(), { name: 'example-bot', ownerId: 'pi-session-slack-bot', plugin: 'slack-bot', source: 'package', params, preset: 'example-bot', since: 'now' }).id;
  try {
    supervisor.start(id);
    await waitFor('the done state', () => store().watch(id)?.watchState === 'done');
    assert.match(store().watch(id)?.doneReason ?? '', /O_EXLOCK, which macOS has and linux does not, so it runs only on macOS/);
  } finally {
    await supervisor.stopAll();
  }
});

test('under the supervisor on macOS, the packaged plugin takes the real lock and the port, forwards a direct message, and gives both back at stop', { skip: process.platform !== 'darwin' && 'the lock file uses O_EXLOCK, a macOS open flag; run this case on macOS' }, async () => {
  const root = fs.mkdtempSync(path.join(ISOLATION_ROOT, 'slack-bot-supervised-'));
  const slack = await startFakeSlack('xoxb-example-bot', 'xapp-example-app');
  slack.ims.push({ id: 'D0EXAMPLE1', user: ALLOWED });
  slack.history['D0EXAMPLE1'] = [];
  const tokens = path.join(root, 'tokens.env');
  fs.writeFileSync(tokens, 'EXAMPLE_BOT=xoxb-example-bot\nEXAMPLE_APP=xapp-example-app\n', { mode: 0o600 });
  const claim = { port: await freePort(), lockPath: path.join(root, 'locks', 'example.lock'), protocol: PROTOCOL, header: HEADER };
  const params = { allow: [ALLOWED], claim };
  const presets = path.join(root, 'watches.json');
  fs.writeFileSync(presets, JSON.stringify({ presets: { 'example-bot': { plugin: 'slack-bot', params, secrets: { SLACK_BOT_TOKEN: `file:${tokens}#EXAMPLE_BOT`, SLACK_APP_TOKEN: `file:${tokens}#EXAMPLE_APP` } } } }), { mode: 0o600 });
  const local = path.join(root, 'local');
  fs.mkdirSync(local, { mode: 0o700 });
  const supervisor = new WatchSupervisor({ roots: { packaged: path.resolve(import.meta.dirname, '../../plugins'), local }, presets, env: { PATH: process.env['PATH'] ?? '', HOME: root, LANG: 'C.UTF-8', TMPDIR: root, BELLWETHER_SLACK_API_URL: slack.base } });
  const owner = 'pi-session-slack-bot';
  const id = addWatch(store(), { name: 'example-bot', ownerId: owner, plugin: 'slack-bot', source: 'package', params, preset: 'example-bot', since: 'now' }).id;
  try {
    supervisor.start(id);
    await waitFor('the open socket', () => slack.sockets.size === 1);
    const holder = await readClaim(claim);
    assert.ok(holder && holder !== 'foreign' && holder.sessionId === owner, 'the holder record names the owner');
    assert.equal(JSON.parse(fs.readFileSync(claim.lockPath, 'utf8')).port, claim.port);
    slack.sendEvent(dm('1900000001.000100', 'hello under the supervisor'));
    await waitFor('the event', () => store().watchEvents(owner, { watchId: id }).some((event) => event.origin === 'plugin'));
    await supervisor.stopAll();
    await waitFor('the closed socket', () => slack.sockets.size === 0);
    assert.equal(await readClaim(claim), undefined);
    assert.equal(fs.readFileSync(claim.lockPath, 'utf8'), '');
  } finally {
    await supervisor.stopAll();
    await slack.close();
  }
});
