// Tier 2: the machine a child runs on, when the parent's daemon is elsewhere.
// This daemon holds only the relay record, so it asks the child's adapter for
// a key, hands over a sealed grant it is given, and reports back what the
// adapter did. Nothing here needs the parent's machine: the parent's daemon
// speaks the same requests over the relay.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { bellwetherHome, secretFilePath } from '../../src/core/paths.ts';
import { RELAY_SCHEMA, listForwards, readRelayRecord, saveRelayRecord } from '../../src/core/relay-records.ts';
import { emptyParent, readParent, saveParent, upsertChild } from '../../src/core/registry.ts';
import { newSealKeys, sealValue } from '../../src/core/sealed.ts';
import { DaemonClient } from '../../src/daemon/client.ts';
import { formatRequest } from '../../src/daemon/protocol.ts';
import { startDaemon } from '../../src/daemon/server.ts';
import { SecretAdapter } from '../../src/integrations/secret-tools.ts';
import { startFakeHerdr } from '../fixtures/fake-herdr.ts';
import { isolate } from '../fixtures/isolated.ts';

const PARENT_ID = 'pi-the-parent';
const CHILD_ID = 'child-far';
const NAME = 'BENCH_TOKEN';
const VALUE = 'test-far-sealed-value-3f9a22';

/** One request on a fresh connection, and its one answer. */
function ask(socketPath: string, request: Record<string, unknown>): Promise<{ text?: string; error?: string }> {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection(socketPath);
    let buffer = '';
    socket.setEncoding('utf8');
    socket.on('connect', () => socket.write(formatRequest({ ...request, id: 'q1' } as never)));
    socket.on('data', (chunk: string) => {
      buffer += chunk;
      const line = buffer.split('\n')[0];
      if (!line || !buffer.includes('\n')) return;
      socket.destroy();
      const reply = JSON.parse(line) as { text?: string; error?: string };
      resolve(reply);
    });
    socket.on('error', reject);
  });
}

async function until<T>(what: string, check: () => T | undefined | false, timeoutMs = 10_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = check();
    if (value !== undefined && value !== false) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

test('a parent elsewhere seals a value here, and this machine writes it for the child', async (t) => {
  const { root, home } = isolate(t, 'bellwether-far-secret-');
  const fake = await startFakeHerdr({ respond: () => ({ result: {} }) });
  t.after(() => fake.stop());
  saveRelayRecord({ schema: RELAY_SCHEMA, childId: CHILD_ID, name: 'bench', kind: 'pi', parentId: PARENT_ID, registeredAt: new Date().toISOString() });
  const socketPath = path.join(home, 'daemon.sock');
  const daemon = await startDaemon({ socketPath, home, pruneEveryMs: false });
  const child = await DaemonClient.connect({ harness: 'pi', session: 'session-far', cwd: root, host: os.hostname(), paneId: 'w9:p1', depth: 1, herdrSocket: fake.socketPath, childId: CHILD_ID, reportsTo: PARENT_ID, accepts: ['message', 'tools'] }, { socketPath, home, spawn: false });
  const said: string[] = [];
  const secrets = new SecretAdapter({ client: child, childId: CHILD_ID, home, tell: (text) => void said.push(text), log: () => {} });
  secrets.start();
  t.after(async () => {
    secrets.stop();
    await child.close();
    await daemon.close();
  });

  const opened = await ask(socketPath, { type: 'relay-secret-open', parentId: PARENT_ID, childId: CHILD_ID, request: 'sr_far00001', name: NAME });
  assert.ok(opened.text, opened.error);
  const key = JSON.parse(opened.text) as { kid: string; publicKey: JsonWebKey };
  assert.match(key.kid, /^[A-Za-z0-9_-]{40,}$/);
  assert.deepEqual(Object.keys(key.publicKey).sort(), ['e', 'kty', 'n']);

  const sealed = await sealValue(key.publicKey, VALUE);
  const handed = await ask(socketPath, { type: 'relay-secret', parentId: PARENT_ID, childId: CHILD_ID, delivery: { request: 'sr_far00001', name: NAME, kid: key.kid, sealed, until: new Date(Date.now() + 900_000).toISOString() } });
  assert.equal(handed.text, JSON.stringify({ delivered: true }));

  const file = secretFilePath(CHILD_ID, NAME);
  await until('the child to be told the path', () => said.find((text) => text.includes(file)));
  assert.equal(fs.readFileSync(file, 'utf8'), VALUE);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);

  // The outcome goes to the parent's daemon as an outbox entry, and names the path rather than the value.
  const taken = await until('the outcome to wait for the parent', () => listForwards().find((entry) => entry.secretTaken));
  assert.equal(taken.secretTaken?.request, 'sr_far00001');
  assert.equal(taken.secretTaken?.path, file);
  assert.ok(!JSON.stringify(taken).includes(VALUE));
  assert.equal(readRelayRecord(CHILD_ID)?.secretGrants?.length, 0, 'the far record keeps no grant once the child reports what it did');

  const revoked = await ask(socketPath, { type: 'relay-secret-revoke', parentId: PARENT_ID, childId: CHILD_ID, request: 'sr_far00001', name: NAME, reason: 'the bench is done' });
  assert.deepEqual(JSON.parse(revoked.text ?? '{}'), { dropped: true });
  await until('the file to go', () => !fs.existsSync(file));
});

test('a key request for a child no record here holds is refused, and nothing is made', async (t) => {
  const { home } = isolate(t, 'bellwether-far-secret-');
  const socketPath = path.join(home, 'daemon.sock');
  const daemon = await startDaemon({ socketPath, home, pruneEveryMs: false });
  t.after(() => daemon.close());
  const opened = await ask(socketPath, { type: 'relay-secret-open', parentId: PARENT_ID, childId: 'child-unknown', request: 'sr_far00002', name: NAME });
  assert.match(opened.error ?? '', /holds no running child child-unknown/);
  assert.equal(listForwards().length, 0);
});

test('a key request with no adapter of that child connected says so, and records nothing', async (t) => {
  const { home } = isolate(t, 'bellwether-far-secret-');
  saveRelayRecord({ schema: RELAY_SCHEMA, childId: CHILD_ID, name: 'bench', kind: 'pi', parentId: PARENT_ID, registeredAt: new Date().toISOString() });
  const socketPath = path.join(home, 'daemon.sock');
  const daemon = await startDaemon({ socketPath, home, pruneEveryMs: false });
  t.after(() => daemon.close());
  const opened = await ask(socketPath, { type: 'relay-secret-open', parentId: PARENT_ID, childId: CHILD_ID, request: 'sr_far00003', name: NAME });
  assert.match(opened.error ?? '', /no Bellwether adapter of child child-far is connected|holds no running child/);
});

test('a freed child\'s former parent gets no key, hands over no grant, revokes nothing and asks nothing of its pane', async (t) => {
  const { root, home } = isolate(t, 'bellwether-far-secret-');
  const fake = await startFakeHerdr({ respond: () => ({ result: {} }) });
  t.after(() => fake.stop());
  saveRelayRecord({ schema: RELAY_SCHEMA, childId: CHILD_ID, name: 'bench', kind: 'pi', parentId: PARENT_ID, registeredAt: new Date().toISOString() });
  const socketPath = path.join(home, 'daemon.sock');
  const daemon = await startDaemon({ socketPath, home, pruneEveryMs: false });
  const child = await DaemonClient.connect({ harness: 'pi', session: 'session-far', cwd: root, host: os.hostname(), paneId: 'w9:p1', depth: 1, herdrSocket: fake.socketPath, childId: CHILD_ID, reportsTo: PARENT_ID, accepts: ['message', 'tools'] }, { socketPath, home, spawn: false });
  const said: string[] = [];
  const secrets = new SecretAdapter({ client: child, childId: CHILD_ID, home, tell: (text) => void said.push(text), log: () => {} });
  secrets.start();
  t.after(async () => {
    secrets.stop();
    await child.close();
    await daemon.close();
  });

  // The freeing, as the parent's daemon sends it: the child's machine keeps the mark and the peer entry.
  const freed = await ask(socketPath, { type: 'relay-free', parentId: PARENT_ID, childId: CHILD_ID, token: 'c'.repeat(64), by: PARENT_ID, byName: 'the parent', at: new Date().toISOString() });
  assert.equal(freed.text, 'freed', freed.error);

  const refusal = new RegExp(`bench was freed by ${PARENT_ID} at .*peer_send to ${CHILD_ID}`, 's');
  // No key: the child's adapter is connected, and still makes nothing for a session that freed it.
  const opened = await ask(socketPath, { type: 'relay-secret-open', parentId: PARENT_ID, childId: CHILD_ID, request: 'sr_freed001', name: NAME });
  assert.match(opened.error ?? '', new RegExp(`${refusal.source.replace('.*peer_send', '.*a key request is refused.*peer_send')}`, 's'));
  assert.deepEqual(said, [], 'the adapter was never asked for a key');

  // No grant: nothing is written for the child, and nothing waits on its relay record.
  const keys = await newSealKeys();
  const handed = await ask(socketPath, { type: 'relay-secret', parentId: PARENT_ID, childId: CHILD_ID, delivery: { request: 'sr_freed002', name: NAME, kid: keys.kid, sealed: await sealValue(keys.publicKey, 'test-ungranted-value-9a1c'), until: new Date(Date.now() + 900_000).toISOString() } });
  const answer = JSON.parse(handed.text ?? '{}') as { delivered?: boolean; reason?: string };
  assert.equal(answer.delivered, false);
  assert.match(answer.reason ?? '', /a sealed grant is refused/);
  assert.equal(fs.existsSync(secretFilePath(CHILD_ID, NAME)), false, 'no file was written on the child\'s machine');
  assert.equal(readRelayRecord(CHILD_ID)?.secretGrants?.length ?? 0, 0, 'the relay record keeps no grant');

  // No revoke: the machine answers that it deleted nothing.
  const revoked = await ask(socketPath, { type: 'relay-secret-revoke', parentId: PARENT_ID, childId: CHILD_ID, request: 'sr_freed001', name: NAME, reason: 'the freeing' });
  const dropped = JSON.parse(revoked.text ?? '{}') as { dropped?: boolean; reason?: string };
  assert.equal(dropped.dropped, false);
  assert.match(dropped.reason ?? '', /a revoke is refused/);

  // No question about the pane: this machine holds no child of that parent.
  const confirmed = await ask(socketPath, { type: 'relay-confirm', parentId: PARENT_ID, childId: CHILD_ID, paneId: 'w9:p1' });
  const hold = JSON.parse(confirmed.text ?? '{}') as { state?: string; reason?: string };
  assert.equal(hold.state, 'unheld');
  assert.match(hold.reason ?? '', /was freed by/);
});

test('a chain answer reaches a child through the machine that holds its parent registry', async (t) => {
  const { root, home } = isolate(t, 'bellwether-chain-secret-');
  const fake = await startFakeHerdr({ respond: () => ({ result: {} }) });
  t.after(() => fake.stop());
  const parentId = 'pi-the-middle';
  saveParent(emptyParent('pi', 'the-middle', root, { paneId: 'w1:p0' }));
  const at = new Date().toISOString();
  upsertChild(parentId, { id: CHILD_ID, name: 'bench', kind: 'pi', harness: 'pi', paneId: 'w1:p1', host: 'local', startedAt: at, lastStatus: 'idle', statusChangedAt: at, lastBusyAt: at, depth: 2 });
  const socketPath = path.join(home, 'daemon.sock');
  const daemon = await startDaemon({ socketPath, home, pruneEveryMs: false });
  const child = await DaemonClient.connect({ harness: 'pi', session: 'session-far', cwd: root, host: os.hostname(), paneId: 'w1:p1', depth: 2, herdrSocket: fake.socketPath, childId: CHILD_ID, reportsTo: parentId, accepts: ['message', 'tools'] }, { socketPath, home, spawn: false });
  const said: string[] = [];
  const secrets = new SecretAdapter({ client: child, childId: CHILD_ID, home, tell: (text) => void said.push(text), log: () => {} });
  secrets.start();
  t.after(async () => {
    secrets.stop();
    await child.close();
    await daemon.close();
  });

  const asked = await secrets.run('secret_request', { name: NAME, purpose: 'run the bench' });
  const request = /request (sr_[A-Za-z0-9_-]+)/.exec(asked)?.[1];
  assert.ok(request, asked);
  const held = readParent(parentId)?.children.find((entry) => entry.id === CHILD_ID)?.secrets?.requests[0];
  assert.ok(held);
  const sealed = await sealValue(held.publicKey, VALUE);
  const handed = await ask(socketPath, {
    type: 'relay-secret-chain',
    route: [{ parentId, childId: CHILD_ID, host: 'local' }],
    delivery: { request: request, name: NAME, kid: held.kid, sealed, until: new Date(Date.now() + 300_000).toISOString(), by: 'pi-guardian', byName: 'the guardian', viaChild: 'child-middle', chain: [{ by: 'child-middle', byName: 'middle', to: 'pi-guardian', at }] },
  });
  assert.equal(handed.text, JSON.stringify({ delivered: true }), handed.error);
  const file = secretFilePath(CHILD_ID, NAME);
  await until('the child to hear the path', () => said.find((text) => text.includes(file)));
  assert.equal(fs.readFileSync(file, 'utf8'), VALUE);
  const mirror = readParent(parentId)?.children.find((entry) => entry.id === CHILD_ID)?.secrets?.grants[0];
  assert.equal(mirror?.grantedBy, 'pi-guardian');
  assert.equal(mirror?.viaChild, 'child-middle');
});
