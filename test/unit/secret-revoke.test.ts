// Tier 1: a revocation the child's machine never confirmed.
//
// Before issue #321 the daemon dropped the ciphertext and wrote `revokedAt`
// even when `transport.revoke` failed, so a file on a far machine stayed until
// its ceiling while the record and the doctor line said the grant was over.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { bellwetherHome, registryPath } from '../../src/core/paths.ts';
import { emptyParent, readParent, saveParent, upsertChild } from '../../src/core/registry.ts';
import { addRequest, describeSecrets, grantUntil, markOpened, recordGrant } from '../../src/core/secrets.ts';
import type { SecretTransport } from '../../src/core/secrets.ts';
import { secretRevoke } from '../../src/core/secret-actions.ts';
import type { ChildRecord, ParentRecord } from '../../src/core/types.ts';

const PARENT = 'pi-revoke-test';
const CHILD = 'child-bench';
const NAME = 'BENCH_TOKEN';
const PATH = '/home/x/.bellwether/secrets/child-bench/BENCH_TOKEN';

function bench(secrets: ChildRecord['secrets']): ChildRecord {
  const at = new Date().toISOString();
  return { id: CHILD, name: 'bench', kind: 'pi', harness: 'pi', host: 'box', paneId: 'w9:p1', depth: 1, startedAt: at, lastStatus: 'idle', statusChangedAt: at, lastBusyAt: at, secrets } as ChildRecord;
}

function space(opened: boolean): ParentRecord {
  fs.rmSync(bellwetherHome(), { recursive: true, force: true });
  fs.mkdirSync(bellwetherHome(), { recursive: true });
  const parent: ParentRecord = { ...emptyParent('pi', 's', '/w', { paneId: 'w1:p1' }), id: PARENT, updatedAt: new Date().toISOString(), children: [bench(undefined)] };
  saveParent(parent);
  const now = Date.now();
  const request = addRequest(PARENT, CHILD, { name: NAME, purpose: 'the bench', requestedBy: 'parent', kid: 'kid-1', publicKey: { kty: 'RSA', n: 'x'.repeat(342), e: 'AQAB' }, now });
  const grant = recordGrant(PARENT, CHILD, { request, kid: 'kid-1', sealed: { alg: 'RSA-OAEP-256+A256GCM', key: 'a', iv: 'b', data: 'c' }, source: 'env', until: grantUntil(now, 15), by: 'env', at: now });
  if (opened) markOpened(PARENT, CHILD, request.id, { path: PATH }, now);
  return readParent(PARENT) as ParentRecord;
}

function transport(answer: { dropped: boolean; reason?: string } | Error): SecretTransport {
  return {
    askKey: async () => ({ kid: 'k', publicKey: { kty: 'RSA', n: 'x'.repeat(342), e: 'AQAB' } }),
    deliver: async () => ({ delivered: true }),
    revoke: async () => {
      if (answer instanceof Error) throw answer;
      return answer;
    },
    answerKey: () => 'ok',
    answerDropped: () => false,
  } as unknown as SecretTransport;
}

const grant = (): NonNullable<ChildRecord['secrets']>['grants'][number] => readParent(PARENT)?.children[0]?.secrets?.grants[0] as never;

test('a revoke the far machine never confirms keeps the grant open and names the file', async () => {
  space(true);
  const request = readParent(PARENT)?.children[0]?.secrets?.requests[0];
  assert.ok(request);
  const text = await secretRevoke({ parentId: PARENT, secretTransport: transport({ dropped: false, reason: 'machine box is not connected' }) }, { child: 'bench', request: request.id, reason: 'the bench is done' }, {});
  assert.match(text, /did not reach its machine/);
  assert.match(text, /machine box is not connected/);
  assert.ok(text.includes(PATH), text);
  const kept = grant();
  assert.equal(kept.revokedAt, undefined, 'the record claims a revocation the wire did not do');
  assert.ok(kept.revokeRequestedAt);
  assert.match(kept.revokeFailed ?? '', /machine box is not connected/);
  const lines = describeSecrets(readParent(PARENT)?.children[0] as ChildRecord);
  assert.match(lines.join('\n'), /^fail\s+bench: the value for BENCH_TOKEN at .* could not be deleted: machine box is not connected/m);
});

test('a revoke whose transport throws is recorded the same way, not swallowed', async () => {
  space(true);
  const request = readParent(PARENT)?.children[0]?.secrets?.requests[0];
  assert.ok(request);
  const text = await secretRevoke({ parentId: PARENT, secretTransport: transport(new Error('the relay to box is down')) }, { child: 'bench', request: request.id }, {});
  assert.match(text, /the relay to box is down/);
  assert.equal(grant().revokedAt, undefined);
  assert.match(grant().revokeFailed ?? '', /the relay to box is down/);
});

test('a revoke the child confirms ends the grant and drops the ciphertext', async () => {
  space(true);
  const request = readParent(PARENT)?.children[0]?.secrets?.requests[0];
  assert.ok(request);
  const text = await secretRevoke({ parentId: PARENT, secretTransport: transport({ dropped: true }) }, { child: 'bench', request: request.id }, {});
  assert.match(text, /Revoked/);
  const revoked = grant();
  assert.ok(revoked.revokedAt);
  assert.equal(revoked.sealed, undefined);
  assert.equal(readParent(PARENT)?.children[0]?.secrets?.requests[0]?.state, 'revoked');
});

test('a revoke of a grant nobody opened ends at once, because no machine holds a file', async () => {
  space(false);
  const request = readParent(PARENT)?.children[0]?.secrets?.requests[0];
  assert.ok(request);
  const text = await secretRevoke({ parentId: PARENT }, { child: 'bench', request: request.id }, {});
  assert.match(text, /Revoked/);
  const revoked = grant();
  assert.ok(revoked.revokedAt);
  assert.equal(revoked.sealed, undefined);
});
