// Tier 1: the packaged slack-bot plugin's parts (plugins/slack-bot): its
// manifest and parameters, which Slack events it forwards, and the claim
// hand-off on a real loopback port. The lock file needs macOS's O_EXLOCK, so
// those cases skip themselves elsewhere and say why. Every port, path,
// protocol string, header, user and token here is synthetic.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import test from 'node:test';
import { checkManifest } from '../../src/core/watch-plugins.ts';
import { ParamsRefused, botParams, classify, startCursor } from '../../plugins/slack-bot/bot.js';
import { ClaimUnsupported, bindClaim, darwinLock, readClaim, requestRelease } from '../../plugins/slack-bot/claim.js';
import { ISOLATION_ROOT } from '../fixtures/isolation.ts';

const PLUGIN_DIR = path.resolve(import.meta.dirname, '../../plugins/slack-bot');
const NOT_DARWIN = process.platform !== 'darwin' && 'the lock file uses O_EXLOCK, a macOS open flag; run this case on macOS';

/** A port nothing listens on now. */
async function freePort(): Promise<number> {
  const server = http.createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

async function config() {
  return { port: await freePort(), lockPath: path.join(fs.mkdtempSync(path.join(ISOLATION_ROOT, 'slack-claim-')), 'example.lock'), protocol: 'example-claim/1', header: 'x-example-claim' };
}

const HOLDER = { pid: 4242, cwd: '/example/cwd', startedAt: '2026-12-02T10:00:00.000Z', sessionId: 'claude-code-example-session' };

/** One raw request to a claim port, with the Host header a caller chooses. */
function raw(port: number, method: string, url: string, headers: Record<string, string> = {}): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const request = http.request({ host: '127.0.0.1', port, method, path: url, headers: { host: `127.0.0.1:${port}`, ...headers }, agent: false }, (response) => {
      let body = '';
      response.on('data', (chunk) => (body += chunk));
      response.on('end', () => resolve({ status: response.statusCode ?? 0, body }));
    });
    request.on('error', reject);
    request.end();
  });
}

test('the manifest passes the daemon’s own check: one watch per machine, two preset secrets, reply and react, and feedback for the reaction', () => {
  const file = path.join(PLUGIN_DIR, 'plugin.json');
  const manifest = checkManifest(JSON.parse(fs.readFileSync(file, 'utf8')), 'slack-bot', file);
  assert.equal(manifest.exclusive, 'machine');
  assert.equal(manifest.feedback, true);
  assert.deepEqual(manifest.secrets, ['SLACK_BOT_TOKEN', 'SLACK_APP_TOKEN']);
  assert.deepEqual(Object.keys(manifest.tools).sort(), ['react', 'reply']);
});

test('parameters need an allow list and every value of the claim, and the reaction defaults to eyes', () => {
  const claim = { port: 40001, lockPath: '~/example/example.lock', protocol: 'example-claim/1', header: 'x-example-claim' };
  const params = botParams({ allow: ['UEXAMPLE1'], claim });
  assert.equal(params.reaction, 'eyes');
  assert.equal(params.takeOver, false);
  assert.ok(!params.claim.lockPath.startsWith('~'), 'the lock path reads ~/ as the home directory');
  assert.throws(() => botParams({ claim }), (error: Error) => error instanceof ParamsRefused && /allow lists at least one/.test(error.message));
  assert.throws(() => botParams({ allow: ['UEXAMPLE1'] }), /claim gives the hand-off/);
  assert.throws(() => botParams({ allow: ['UEXAMPLE1'], claim: { ...claim, header: '' } }), /claim\.header is required/);
});

test('the bot forwards a direct message, a mention and a reply in a joined thread from an allowed sender, and nothing else', () => {
  const context = { allow: new Set(['UEXAMPLE1']), botUser: 'UEXAMPLEBOT', joined: new Set(['C0EXAMPLE1:1700000000.000100']) };
  const base = { user: 'UEXAMPLE1', ts: '1700000001.000100' };
  assert.equal(classify({ ...base, type: 'message', channel: 'D0EXAMPLE1', channel_type: 'im' }, context), 'dm');
  assert.equal(classify({ ...base, type: 'app_mention', channel: 'C0EXAMPLE1' }, context), 'mention');
  assert.equal(classify({ ...base, type: 'message', channel: 'C0EXAMPLE1', channel_type: 'channel', thread_ts: '1700000000.000100' }, context), 'thread-reply');
  assert.equal(classify({ ...base, type: 'message', channel: 'C0EXAMPLE1', channel_type: 'channel', thread_ts: '1690000000.000100' }, context), undefined, 'a thread the bot never joined');
  assert.equal(classify({ ...base, type: 'message', channel: 'C0EXAMPLE1', channel_type: 'channel' }, context), undefined, 'a channel message outside a thread');
  assert.equal(classify({ ...base, user: 'UEXAMPLE9', type: 'message', channel: 'D0EXAMPLE1', channel_type: 'im' }, context), undefined, 'a sender off the allow list');
  assert.equal(classify({ ...base, user: 'UEXAMPLEBOT', type: 'message', channel: 'D0EXAMPLE1', channel_type: 'im' }, context), undefined, 'the bot itself');
  assert.equal(classify({ ...base, subtype: 'message_changed', type: 'message', channel: 'D0EXAMPLE1', channel_type: 'im' }, context), undefined, 'an edit');
  assert.equal(classify({ ...base, subtype: 'file_share', type: 'message', channel: 'D0EXAMPLE1', channel_type: 'im' }, context), 'dm');
});

test('direct-message history starts at the kept cursor, or for a new watch at now, the beginning or a time', () => {
  const now = Date.parse('2026-12-02T10:00:00Z');
  assert.deepEqual(startCursor({ hasCursor: false, since: 'now' }, now), { dm: {}, from: '1796205600.000000' });
  assert.deepEqual(startCursor({ hasCursor: false, since: 'beginning' }, now), { dm: {}, from: '0' });
  assert.deepEqual(startCursor({ hasCursor: true, cursor: { dm: { D0EXAMPLE1: '1796000000.000100' }, from: '1795000000.000000' }, since: 'now' }, now), { dm: { D0EXAMPLE1: '1796000000.000100' }, from: '1795000000.000000' });
});

test('the claim port answers its holder, refuses another Host and a release without the header, and lets go on a release', async () => {
  const claim = await config();
  let released = 0;
  const bound = await bindClaim(claim, HOLDER, async () => {
    released += 1;
  });
  assert.ok(!('inUse' in bound));
  try {
    assert.deepEqual(await readClaim(claim), HOLDER);
    assert.equal((await raw(claim.port, 'GET', '/claim', { host: 'example.invalid' })).status, 403);
    assert.equal((await raw(claim.port, 'GET', '/claim', { host: `localhost:${claim.port}` })).status, 200);
    assert.equal((await raw(claim.port, 'GET', '/elsewhere')).status, 404);
    assert.equal((await raw(claim.port, 'POST', '/release')).status, 403);
    assert.equal((await raw(claim.port, 'POST', '/release', { [claim.header]: 'other' })).status, 403);
    assert.equal(released, 0);
    const second = await bindClaim(claim, HOLDER, async () => {});
    assert.deepEqual(second, { inUse: true }, 'a second bind finds the port taken');
    assert.equal(await requestRelease(claim, claim.port, { pollMs: 10 }), undefined);
    assert.equal(released, 1);
    assert.equal(await readClaim(claim), undefined, 'the port closed once the answer went out');
  } finally {
    await bound.close();
  }
});

test('a port that answers another protocol is foreign, and a holder that fails its release is named', async () => {
  const claim = await config();
  const other = http.createServer((_request, response) => {
    response.writeHead(_request.method === 'POST' ? 500 : 200, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ protocol: 'something-else/1', holder: HOLDER }));
  });
  await new Promise<void>((resolve) => other.listen(claim.port, '127.0.0.1', resolve));
  try {
    assert.equal(await readClaim(claim), 'foreign');
    assert.match((await requestRelease(claim, claim.port)) ?? '', new RegExp(`holder on port ${claim.port} answered the release request with 500`));
  } finally {
    other.closeAllConnections();
    await new Promise<void>((resolve) => other.close(() => resolve()));
  }
});

test('the lock needs macOS, and says so on another platform', () => {
  assert.throws(() => darwinLock('linux'), (error: Error) => error instanceof ClaimUnsupported && /O_EXLOCK, which macOS has and linux does not/.test(error.message));
});

test('the lock file holds one holder with its port, a reader sees it while held, and a release empties it', { skip: NOT_DARWIN }, async () => {
  const claim = await config();
  const lock = darwinLock();
  const held = lock.take(claim.lockPath, { ...HOLDER, port: claim.port });
  assert.ok(held);
  try {
    assert.equal(lock.take(claim.lockPath, { ...HOLDER, port: claim.port }), undefined, 'a second take finds it held');
    assert.deepEqual(lock.holder(claim.lockPath), { ...HOLDER, port: claim.port });
    assert.equal(fs.statSync(claim.lockPath).mode & 0o777, 0o600);
  } finally {
    held?.release();
  }
  assert.equal(lock.holder(claim.lockPath), undefined);
  assert.equal(fs.readFileSync(claim.lockPath, 'utf8'), '');
});
