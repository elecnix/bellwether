// Tier 1: the ledger's four bounds, without a daemon. Each case writes a
// scratch registry, asks the ledger for a decision, and reads the record back.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import { addRequest, childRequestRefusal, declineRequest, describeSecrets, findRequest, grantRefusal, grantUntil, liveGrant, markOpened, newSecretRequestId, openRequests, pendingGrants, recordGrant, requestEvent, revokeGrant, sweepSecrets } from '../../src/core/secrets.ts';
import { saveParent } from '../../src/core/registry.ts';
import type { ChildRecord, ParentRecord } from '../../src/core/types.ts';
import { bellwetherHome, registryPath } from '../../src/core/paths.ts';

const KEY: JsonWebKey = { kty: 'RSA', n: 'x'.repeat(342), e: 'AQAB' };
const OTHER: JsonWebKey = { kty: 'RSA', n: 'y'.repeat(342), e: 'AQAB' };
const SEALED = { alg: 'RSA-OAEP-256+A256GCM', key: 'a', iv: 'b', data: 'c' };

const parentId = 'pi-test-secrets';

function scratch(): { parentId: string; childId: string } {
  const parent: ParentRecord = { id: parentId, session: 's', harness: 'pi', cwd: bellwetherHome(), host: 'local', depth: 0, paneId: 'w1:p1', updatedAt: new Date().toISOString(), children: [child()] };
  fs.mkdirSync(bellwetherHome(), { recursive: true });
  saveParent(parent);
  return { parentId, childId: 'child-1' };
}

/** The record as the daemon would read it back. */
function stored(): ParentRecord {
  return JSON.parse(fs.readFileSync(registryPath(parentId), 'utf8')) as ParentRecord;
}

function child(overrides: Partial<ChildRecord> = {}): ChildRecord {
  return {
    id: 'child-1', name: 'bench', kind: 'pi', harness: 'pi', host: 'local', paneId: 'w1:p2', depth: 1,
    startedAt: new Date().toISOString(), lastStatus: 'idle', statusChangedAt: new Date().toISOString(), lastBusyAt: new Date().toISOString(),
    ...overrides,
  } as ChildRecord;
}

test('a request expires ten minutes after it is made, and takes no grant after that', () => {
  const { parentId, childId } = scratch();
  const now = Date.parse('2026-11-28T12:00:00.000Z');
  const request = addRequest(parentId, childId, { name: 'OPENAI_API_KEY', purpose: 'run the benchmark', requestedBy: 'child', kid: 'kid-1', publicKey: KEY, now });
  assert.equal(request.expiresAt, '2026-11-28T12:10:00.000Z');
  assert.equal(grantRefusal(child({ secrets: { requests: [request], grants: [] } }), request, 'kid-1', now + 9 * 60_000), undefined);
  assert.match(grantRefusal(child({ secrets: { requests: [request], grants: [] } }), request, 'kid-1', now + 10 * 60_000) ?? '', /expired at 2026-11-28T12:10:00.000Z/);
});

test('a ttl outside one to sixty minutes is refused', () => {
  const { parentId, childId } = scratch();
  const now = Date.now();
  assert.equal(addRequest(parentId, childId, { name: 'A', purpose: 'p', requestedBy: 'child', kid: 'k', publicKey: KEY, now, ttlMinutes: 60 }).expiresAt, new Date(now + 60 * 60_000).toISOString());
  assert.throws(() => addRequest(parentId, childId, { name: 'B', purpose: 'p', requestedBy: 'child', kid: 'k', publicKey: KEY, now, ttlMinutes: 61 }), /between 1 and 60/);
});

test('an answer sealed to another key is refused, and nothing is recorded', () => {
  const { parentId, childId } = scratch();
  const now = Date.now();
  const request = addRequest(parentId, childId, { name: 'TOKEN', purpose: 'p', requestedBy: 'child', kid: 'kid-1', publicKey: KEY, now });
  const record = child({ secrets: { requests: [request], grants: [] } });
  assert.match(grantRefusal(record, request, 'kid-2', now) ?? '', /sealed to key kid-2, and request .* names key kid-1/);
  assert.equal(grantRefusal(record, request, 'kid-1', now), undefined);
});

test('a request takes one grant, and a second is refused', () => {
  const { parentId, childId } = scratch();
  const now = Date.now();
  const request = addRequest(parentId, childId, { name: 'TOKEN', purpose: 'p', requestedBy: 'child', kid: 'kid-1', publicKey: KEY, now });
  recordGrant(parentId, childId, { request, kid: 'kid-1', sealed: SEALED, source: 'env', until: grantUntil(now, undefined), by: 'the parent', at: now });
  const later = child({ secrets: { requests: [{ ...request, state: 'granted' }], grants: [{ request: request.id, name: request.name, kid: request.kid, source: 'env', grantedAt: new Date(now).toISOString(), until: new Date(now + 60_000).toISOString() }] } });
  assert.match(grantRefusal(later, { ...request, state: 'open' }, 'kid-1', now) ?? '', /already has an answer recorded/);
});

test('revoking a grant drops its ciphertext and the request stops being open', () => {
  const { parentId, childId } = scratch();
  const now = Date.now();
  const request = addRequest(parentId, childId, { name: 'TOKEN', purpose: 'p', requestedBy: 'child', kid: 'kid-1', publicKey: KEY, now });
  recordGrant(parentId, childId, { request, kid: 'kid-1', sealed: SEALED, source: 'env', until: grantUntil(now, undefined), by: 'the parent', at: now });
  revokeGrant(parentId, childId, request.id, 'the child is done with it', now + 1000);
  const sealed = fs.readFileSync(registryPath(parentId), 'utf8');
  assert.ok(!sealed.includes('"sealed"'), 'the ciphertext survived the revocation');
  assert.match(sealed, /"state": "revoked"/);
});

test('a value that was never answered leaves nothing to open', () => {
  const { parentId, childId } = scratch();
  const now = Date.now();
  addRequest(parentId, childId, { name: 'TOKEN', purpose: 'p', requestedBy: 'child', kid: 'kid-1', publicKey: KEY, now });
  // Past the request's expiry, and nobody ever granted it.
  assert.equal(sweepSecrets(parentId, childId, now + 61 * 60_000), true);
  const kept = stored().children[0]?.secrets;
  assert.deepEqual(kept?.grants, []);
  assert.equal(kept?.requests[0]?.state, 'expired');
});

test('a granted ciphertext expires with its ceiling and is dropped from the record', () => {
  const { parentId, childId } = scratch();
  const now = Date.now();
  const request = addRequest(parentId, childId, { name: 'TOKEN', purpose: 'p', requestedBy: 'child', kid: 'kid-1', publicKey: KEY, now });
  recordGrant(parentId, childId, { request, kid: 'kid-1', sealed: SEALED, source: 'env', until: grantUntil(now, 15), by: 'the parent', at: now });
  assert.equal(sweepSecrets(parentId, childId, now + 14 * 60_000), false);
  assert.equal(sweepSecrets(parentId, childId, now + 16 * 60_000), true);
  assert.equal(stored().children[0]?.secrets?.grants[0]?.sealed, undefined);
});

test('the default grant life is fifteen minutes and the ceiling is a day', () => {
  const now = Date.parse('2026-11-28T12:00:00.000Z');
  assert.equal(grantUntil(now, undefined), now + 15 * 60_000);
  assert.equal(grantUntil(now, 5000), now + 24 * 60 * 60_000);
});

test('a child may not ask twice for the same name, nor for one it already holds', () => {
  const { parentId, childId } = scratch();
  const now = Date.now();
  const request = addRequest(parentId, childId, { name: 'TOKEN', purpose: 'p', requestedBy: 'child', kid: 'kid-1', publicKey: KEY, now });
  const record = child({ secrets: { requests: [request], grants: [] } });
  assert.match(childRequestRefusal(record, 'TOKEN', now) ?? '', /already requested, as sr_/);
  const granted = child({ secrets: { requests: [{ ...request, state: 'granted' }], grants: [{ request: request.id, name: 'TOKEN', kid: 'kid-1', source: 'env', grantedAt: new Date(now).toISOString(), until: new Date(now + 60_000).toISOString() }] } });
  assert.match(childRequestRefusal(granted, 'TOKEN', now) ?? '', /already granted .* until/);
  assert.equal(childRequestRefusal(granted, 'OTHER', now), undefined);
});

test('a declined request says why, and its grant line names the path rather than a value', () => {
  const { parentId, childId } = scratch();
  const now = Date.now();
  const request = addRequest(parentId, childId, { name: 'TOKEN', purpose: 'p', requestedBy: 'child', kid: 'kid-1', publicKey: KEY, now });
  declineRequest(parentId, childId, request.id, 'that variable is not for this task', 'the parent', now);
  assert.equal(stored().children[0]?.secrets?.requests[0]?.state, 'declined');
  assert.match(requestEvent({ name: 'bench' }, request), /bench asks for the secret TOKEN: p/);
});

test('a request id is short, unique and safe to quote', () => {
  const ids = new Set(Array.from({ length: 50 }, () => newSecretRequestId()));
  assert.equal(ids.size, 50);
  for (const id of ids) assert.match(id, /^sr_[A-Za-z0-9_-]{8}$/);
});

test('only a grant whose ciphertext is still here awaits delivery or can be opened', () => {
  const { parentId, childId } = scratch();
  const now = Date.now();
  const request = addRequest(parentId, childId, { name: 'TOKEN', purpose: 'p', requestedBy: 'child', kid: 'kid-1', publicKey: KEY, now });
  const grant = recordGrant(parentId, childId, { request, kid: 'kid-1', sealed: SEALED, source: 'env', until: grantUntil(now, 15), by: 'the parent', at: now });
  const record = child({ secrets: { requests: [request], grants: [grant] } });
  assert.equal(pendingGrants(record, new Date(now)).length, 1);
  markOpened(parentId, childId, request.id, { path: '/home/x/.bellwether/secrets/child-1/TOKEN' }, now);
  const opened = child({ secrets: { requests: [{ ...request, state: 'granted' }], grants: [{ ...grant, sealed: undefined, openedAt: new Date(now).toISOString(), path: '/home/x/.bellwether/secrets/child-1/TOKEN' }] } });
  assert.equal(pendingGrants(opened, new Date(now)).length, 0);
  assert.match(describeSecrets(opened, new Date(now)).join('\n'), /TOKEN is granted until .* at \/home\/x/);
  assert.equal(findRequest(opened, { name: 'TOKEN' })?.name, 'TOKEN');
  assert.equal(liveGrant(opened, 'TOKEN', new Date(now))?.path, '/home/x/.bellwether/secrets/child-1/TOKEN');
  assert.equal(openRequests(opened, new Date(now)).length, 0);
});
