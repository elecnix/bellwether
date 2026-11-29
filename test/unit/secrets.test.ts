// Tier 1: the ledger's four bounds, without a daemon. Each case writes a
// scratch registry, asks the ledger for a decision, and reads the record back.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import { addRequest, childRequestRefusal, declineRequest, describeSecrets, endEarlierInstance, findRequest, grantRefusal, grantUntil, liveGrant, markDelivered, markOpened, newSecretRequestId, openRequests, pendingGrants, recordGrant, refusalTold, refusalsToTell, requestEvent, revokeGrant, sweepSecrets } from '../../src/core/secrets.ts';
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

test('a new adapter process ends the requests and grants the earlier one held, and leaves the rest', () => {
  const { parentId, childId } = scratch();
  const now = Date.now();
  const asked = addRequest(parentId, childId, { name: 'TOKEN', purpose: 'p', requestedBy: 'child', instance: 'ai_one', kid: 'kid-1', publicKey: KEY, now });
  const granted = addRequest(parentId, childId, { name: 'OTHER', purpose: 'p', requestedBy: 'parent', instance: 'ai_one', kid: 'kid-2', publicKey: KEY, now });
  const handed = recordGrant(parentId, childId, { request: granted, kid: 'kid-2', sealed: SEALED, source: 'env', until: now + 60_000, by: 'env', at: now, instance: 'ai_one' });
  markOpened(parentId, childId, granted.id, { path: '/tmp/does-not-matter', kid: 'kid-2' }, now);
  // A grant the earlier process was handed and never opened has no file and no key left either.
  const pending = addRequest(parentId, childId, { name: 'THIRD', purpose: 'p', requestedBy: 'parent', instance: 'ai_one', kid: 'kid-3', publicKey: KEY, now });
  recordGrant(parentId, childId, { request: pending, kid: 'kid-3', sealed: SEALED, source: 'env', until: now + 60_000, by: 'env', at: now, instance: 'ai_one' });
  markDelivered(parentId, childId, pending.id, now);
  // A request from an adapter that never named itself is left alone.
  const unnamed = addRequest(parentId, childId, { name: 'OLD', purpose: 'p', requestedBy: 'child', kid: 'kid-4', publicKey: KEY, now });

  assert.deepEqual(endEarlierInstance(parentId, childId, 'ai_two', now + 1000), { ended: true });
  const child = stored().children[0];
  assert.ok(child);
  assert.equal(findRequest(child, { request: asked.id })?.state, 'ended');
  assert.match(findRequest(child, { request: asked.id })?.refusal ?? '', /ai_one/);
  const ended = child.secrets?.grants.find((entry) => entry.request === granted.id);
  assert.ok(ended?.endedAt);
  assert.equal(ended?.sealed, undefined, 'the new process holds no key that opens it');
  assert.ok(child.secrets?.grants.find((entry) => entry.request === pending.id)?.endedAt, 'a grant only handed over is ended too');
  assert.equal(findRequest(child, { request: unnamed.id })?.state, 'open', 'nothing ends what an adapter never named');
  assert.equal(liveGrant(child, 'OTHER', new Date(now)), undefined);
  // Nothing changed by a hello of the same process.
  assert.deepEqual(endEarlierInstance(parentId, childId, 'ai_two', now + 2000), { ended: false });
  assert.ok(handed.grantedAt);
});

test('a refusal the child never heard is asked for again, in the order the record made them, and stops once its adapter says so', () => {
  const { parentId, childId } = scratch();
  const now = Date.now();
  const first = addRequest(parentId, childId, { name: 'TOKEN_A', purpose: 'p', requestedBy: 'child', instance: 'ai_one', kid: 'kid-a', publicKey: KEY, now });
  const second = addRequest(parentId, childId, { name: 'TOKEN_B', purpose: 'p', requestedBy: 'child', instance: 'ai_one', kid: 'kid-b', publicKey: KEY, now });
  const third = addRequest(parentId, childId, { name: 'TOKEN_C', purpose: 'p', requestedBy: 'child', instance: 'ai_one', kid: 'kid-c', publicKey: KEY, now });
  // The parent answers out of order: the newest request first, the oldest last.
  // The record hands them over in the order they were made, not in this one.
  declineRequest(parentId, childId, third.id, 'not for this run', 'env', now);
  declineRequest(parentId, childId, first.id, 'not for this run', 'env', now);
  declineRequest(parentId, childId, second.id, 'not for this run', 'env', now);
  const child = stored().children[0];
  assert.ok(child);
  assert.deepEqual(refusalsToTell(child).map((entry) => entry.id), [first.id, second.id, third.id]);
  assert.match(describeSecrets(child)[0] ?? '', /has not reached/);
  refusalTold(parentId, childId, first.id, now + 1000);
  refusalTold(parentId, childId, second.id, now + 1000);
  refusalTold(parentId, childId, third.id, now + 1000);
  const told = stored().children[0];
  assert.ok(told);
  assert.deepEqual(refusalsToTell(told), []);
  assert.ok(findRequest(told, { request: third.id })?.refusalToldAt);
  assert.deepEqual(describeSecrets(told), []);
});
