// Tier 1: a revocation that arrives while a grant is still being opened.
//
// The daemon hands a grant to the adapter's push handler and, on the same
// connection, a revoke. The handler awaits `openSealed` before it writes the
// file, and the revoke has nothing to delete yet. Before issue #321 the revoke
// found no entry, the delivery then wrote the file anyway, and the plaintext
// stayed readable until the grant's ceiling while the record said revoked.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { secretFilePath } from '../../src/core/paths.ts';
import { sealValue } from '../../src/core/sealed.ts';
import { SecretAdapter } from '../../src/integrations/secret-tools.ts';
import type { SecretDelivery } from '../../src/core/secrets.ts';
import type { DaemonClient, SecretKeyAsk, SecretRevoke } from '../../src/daemon/client.ts';

const CHILD = 'child-bench';
const NAME = 'BENCH_TOKEN';
const VALUE = 'unit-race-value-4d2c';

/** A daemon client that records what the adapter asks it, so a case can answer by hand. */
function fakeClient(): { client: DaemonClient; calls: { tool: string; args: Record<string, unknown> }[]; grant: (delivery: SecretDelivery) => void; revoke: (revoke: SecretRevoke) => void } {
  const calls: { tool: string; args: Record<string, unknown> }[] = [];
  let onGrant: (delivery: SecretDelivery) => void = () => {};
  let onRevoke: (revoke: SecretRevoke) => void = () => {};
  const client = {
    onSecretKey: (_handler: (ask: SecretKeyAsk) => void) => () => {},
    onSecretGrant: (handler: (delivery: SecretDelivery) => void) => {
      onGrant = handler;
      return () => {};
    },
    onSecretRevoke: (handler: (revoke: SecretRevoke) => void) => {
      onRevoke = handler;
      return () => {};
    },
    tool: async (name: string, args: Record<string, unknown>) => {
      calls.push({ tool: name, args });
      return 'recorded';
    },
  } as unknown as DaemonClient;
  return { client, calls, grant: (delivery) => onGrant(delivery), revoke: (revoke) => onRevoke(revoke) };
}

/** Let the adapter's queued handlers and their promises run. */
async function settle(): Promise<void> {
  for (let i = 0; i < 20; i += 1) await new Promise((resolve) => setTimeout(resolve, 5));
}

test('a revoke that lands while the grant is opening leaves no file and no held grant', async (t) => {
  const file = secretFilePath(CHILD, NAME);
  fs.rmSync(file, { force: true });
  t.after(() => fs.rmSync(file, { force: true }));

  const fake = fakeClient();
  // The open is held until the case releases it, so the revoke arrives first.
  let release: (value: string) => void = () => {};
  const opening = new Promise<string>((resolve) => {
    release = resolve;
  });
  const secrets = new SecretAdapter({
    client: fake.client,
    childId: CHILD,
    tell: () => {},
    log: () => {},
    open: () => opening,
  });
  secrets.start();
  t.after(() => secrets.stop());

  // The adapter makes a key, as `secret_request` does, and keeps it.
  await secrets.run('secret_request', { name: NAME, purpose: 'unit race' });
  const asked = fake.calls.find((call) => call.tool === 'secret_request');
  assert.ok(asked);
  const kid = String(asked.args['kid']);
  const publicKey = asked.args['publicKey'] as JsonWebKey;
  const sealed = await sealValue(publicKey, VALUE);

  fake.grant({ request: 'sr_race001', name: NAME, kid, sealed, until: new Date(Date.now() + 900_000).toISOString() });
  // The grant handler is suspended at the open; now the revocation arrives.
  fake.revoke({ request: 'sr_race001', name: NAME, reason: 'revoked while opening' });
  await settle();
  assert.equal(fs.existsSync(file), false, 'the file was written while the revoke was handled');

  release(VALUE);
  await settle();
  assert.equal(fs.existsSync(file), false, 'the file was written after the revoke, and nothing deletes it');
  assert.deepEqual(secrets.held(), [], 'the adapter still believes it holds the grant');
  assert.ok(fake.calls.some((call) => call.tool === 'secret_dropped' && call.args['request'] === 'sr_race001'), 'the revoke was never acknowledged to the daemon');

  // The record never learns of a path, and the daemon's revoke can be answered as done only if the adapter said so.
  assert.equal(fake.calls.some((call) => call.tool === 'secret_taken' && call.args['request'] === 'sr_race001' && call.args['path']), false);
});

test('a process that stops deletes the file it wrote, so nothing is left for the next start (issue #320)', async (t) => {
  const file = secretFilePath(CHILD, NAME);
  fs.rmSync(file, { force: true });
  t.after(() => fs.rmSync(file, { force: true }));
  const fake = fakeClient();
  const secrets = new SecretAdapter({ client: fake.client, childId: CHILD, tell: () => {}, log: () => {} });
  secrets.start();

  await secrets.run('secret_request', { name: NAME, purpose: 'unit stop' });
  const asked = fake.calls.find((call) => call.tool === 'secret_request');
  assert.ok(asked);
  const kid = String(asked.args['kid']);
  const sealed = await sealValue(asked.args['publicKey'] as JsonWebKey, VALUE);
  fake.grant({ request: 'sr_stop0001', name: NAME, kid, sealed, until: new Date(Date.now() + 900_000).toISOString() });
  await settle();
  assert.ok(fs.existsSync(file), 'the value was written');
  assert.deepEqual(secrets.held(), ['sr_stop0001']);

  secrets.stop();
  assert.equal(fs.existsSync(file), false, 'the plaintext outlived the process that wrote it');
  assert.deepEqual(secrets.held(), []);
});
