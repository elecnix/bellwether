// Tier 1: a request that travels up the chain of guardians. It keeps the
// child's name, purpose, recipient key and deadline at every hop, so a grant
// anywhere seals to the child alone. Every refusal is checked before a write.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import {
  SECRET_MAX_FORWARD_HOPS, addForwardedRequest, addRequest, childRequestRefusal, describeSecrets, forwardRefusal, grantRefusal,
  markForwarded, markForwardedAnswered, recordForwardedGrant, type ForwardedAsk, type SecretRequest,
} from '../../src/core/secrets.ts';
import { emptyParent, readParent, saveParent, upsertChild } from '../../src/core/registry.ts';
import { bellwetherHome, registryPath, spoolPath } from '../../src/core/paths.ts';
import { acceptSecretForward, secretForward } from '../../src/core/secret-actions.ts';
import { RelayOutbox } from '../../src/daemon/relay.ts';
import { listForwards } from '../../src/core/relay-records.ts';
import type { SecretTransport } from '../../src/core/secrets.ts';
import type { ChildRecord, ParentRecord } from '../../src/core/types.ts';

const KEY: JsonWebKey = { kty: 'RSA', n: 'x'.repeat(342), e: 'AQAB' };
const SEALED = { alg: 'RSA-OAEP-256+A256GCM', key: 'a', iv: 'b', data: 'c' };
/** The guardian's registry, which holds the middle parent. */
const GUARDIAN = 'pi-chain-guardian';
/** The middle parent's own registry, which holds the child that asked. */
const MIDDLE_PARENT = 'pi-chain-middle';
const MIDDLE = 'child-builder';
const CHILD = 'child-bench';

function scratch(): void {
  fs.mkdirSync(bellwetherHome(), { recursive: true });
  saveParent({ ...emptyParent('pi', 'chain-guardian', bellwetherHome(), { paneId: 'w1:p0' }), id: GUARDIAN });
  upsertChild(GUARDIAN, child(MIDDLE, 'builder', { depth: 1 }));
  saveParent({ ...emptyParent('pi', 'chain-middle', bellwetherHome(), { paneId: 'w1:p1', depth: 1 }), id: MIDDLE_PARENT });
  upsertChild(MIDDLE_PARENT, child(CHILD, 'bench', { depth: 2 }));
}

function child(id: string, name: string, overrides: Partial<ChildRecord> = {}): ChildRecord {
  return {
    id, name, kind: 'pi', harness: 'pi', host: 'local', paneId: 'w1:p1', depth: 1,
    startedAt: new Date().toISOString(), lastStatus: 'idle', statusChangedAt: new Date().toISOString(), lastBusyAt: new Date().toISOString(),
    ...overrides,
  } as ChildRecord;
}

function held(parentId: string, id: string): ChildRecord {
  const found = readParent(parentId)?.children.find((entry) => entry.id === id);
  assert.ok(found, `no child ${id} under ${parentId}`);
  return found;
}

function storedParent(id: string): ParentRecord {
  return JSON.parse(fs.readFileSync(registryPath(id), 'utf8')) as ParentRecord;
}

/** A request the child asked for, with the key its adapter made. */
function asked(now: number, name = 'OPENAI_API_KEY'): SecretRequest {
  scratch();
  return addRequest(MIDDLE_PARENT, CHILD, { name, purpose: 'run the embedding benchmark', requestedBy: 'child', kid: 'kid-1', publicKey: KEY, now });
}

/** What the middle parent's daemon sends one level up. */
function askFor(request: SecretRequest, now: number): ForwardedAsk {
  return {
    request: request.id,
    name: request.name,
    purpose: request.purpose,
    kid: request.kid,
    publicKey: request.publicKey,
    expiresAt: request.expiresAt,
    originExpiresAt: request.expiresAt,
    route: [{ parentId: MIDDLE_PARENT, childId: CHILD, host: 'local' }],
    chain: [{ by: MIDDLE, byName: 'builder', to: GUARDIAN, at: new Date(now).toISOString() }],
    hopsLeft: SECRET_MAX_FORWARD_HOPS - 1,
    chainOrigin: { parentId: MIDDLE_PARENT, childId: CHILD, childName: 'bench' },
  };
}

test('a forwarded request keeps the child\'s name, purpose, key and deadline', () => {
  const now = Date.parse('2026-11-28T12:00:00.000Z');
  const request = asked(now);
  const up = addForwardedRequest(GUARDIAN, MIDDLE, askFor(request, now), now + 1000);
  assert.equal(up.id, request.id, 'the request keeps one identity up the chain');
  assert.equal(up.requestedBy, 'forwarded');
  assert.equal(up.name, 'OPENAI_API_KEY');
  assert.equal(up.purpose, 'run the embedding benchmark');
  assert.equal(up.kid, 'kid-1');
  assert.deepEqual(up.publicKey, KEY);
  assert.equal(up.expiresAt, request.expiresAt, 'the deadline did not move');
  assert.equal(up.originExpiresAt, request.expiresAt);
  assert.deepEqual(up.route, [{ parentId: MIDDLE_PARENT, childId: CHILD, host: 'local' }]);
  assert.equal(up.hopsLeft, SECRET_MAX_FORWARD_HOPS - 1);
});

test('a hop cannot give the request a later deadline', () => {
  const now = Date.parse('2026-11-28T12:00:00.000Z');
  const request = asked(now);
  const later = { ...askFor(request, now), request: 'sr_widened1', expiresAt: new Date(Date.parse(request.expiresAt) + 1000).toISOString() };
  assert.throws(() => addForwardedRequest(GUARDIAN, MIDDLE, later, now), /later .*never widen/);
  assert.equal(held(GUARDIAN, MIDDLE).secrets?.requests.length ?? 0, 0);
});

test('a forwarded copy is no longer open here, and a second answer is refused', () => {
  const now = Date.parse('2026-11-28T12:00:00.000Z');
  const request = asked(now);
  const route = [{ parentId: MIDDLE_PARENT, childId: CHILD, host: 'local' }];
  const chainOrigin = { parentId: MIDDLE_PARENT, childId: CHILD, childName: 'bench' };
  const marked = markForwarded(MIDDLE_PARENT, CHILD, request.id, { by: MIDDLE, byName: 'builder', to: GUARDIAN, at: new Date(now).toISOString() }, route, chainOrigin, now + 1000);
  assert.ok(marked);
  assert.equal(marked.state, 'forwarded');
  assert.equal(marked.hopsLeft, SECRET_MAX_FORWARD_HOPS - 1);
  assert.equal(marked.chain?.length, 1);
  assert.equal(marked.originExpiresAt, request.expiresAt);
  assert.match(grantRefusal(child(CHILD, 'bench', { secrets: { requests: [marked], grants: [] } }), marked, 'kid-1', now + 2000) ?? '', /was forwarded/);
  assert.match(childRequestRefusal(child(CHILD, 'bench', { secrets: { requests: [marked], grants: [] } }), 'OPENAI_API_KEY', now + 2000) ?? '', /already requested/);
});

test('a request at the hop limit cannot be forwarded, and the refusal names the limit', () => {
  const now = Date.parse('2026-11-28T12:00:00.000Z');
  const request = { ...asked(now), state: 'open' as const, hopsLeft: 0, originExpiresAt: new Date(now + 600_000).toISOString(), expiresAt: new Date(now + 600_000).toISOString() };
  assert.match(forwardRefusal(request, now) ?? '', new RegExp(`limit of ${SECRET_MAX_FORWARD_HOPS} hops`));
});

test('a grant from above names the guardian on the record and in doctor', () => {
  const now = Date.parse('2026-11-28T12:00:00.000Z');
  const request = asked(now);
  const up = addForwardedRequest(GUARDIAN, MIDDLE, askFor(request, now), now);
  recordForwardedGrant(GUARDIAN, MIDDLE, {
    request: up, kid: 'kid-1', sealed: SEALED, until: Date.parse(up.expiresAt), by: GUARDIAN, byName: 'the guardian', viaChild: MIDDLE, chain: up.chain ?? [],
  }, now + 1000);
  const grant = held(GUARDIAN, MIDDLE).secrets?.grants[0];
  assert.equal(grant?.source, 'forwarded');
  assert.equal(grant?.grantedBy, GUARDIAN);
  assert.equal(grant?.grantedByName, 'the guardian');
  assert.equal(grant?.viaChild, MIDDLE);
  assert.match(describeSecrets(held(GUARDIAN, MIDDLE), new Date(now + 1000)).join('\n'), /granted by the guardian/);
});

test('a refusal from above says which guardian declined', () => {
  const now = Date.parse('2026-11-28T12:00:00.000Z');
  const request = asked(now);
  const up = addForwardedRequest(GUARDIAN, MIDDLE, askFor(request, now), now);
  markForwardedAnswered(GUARDIAN, MIDDLE, up.id, { state: 'declined', by: GUARDIAN, name: 'the guardian', at: now + 1000, reason: 'that variable is not for this task' });
  const refused = held(GUARDIAN, MIDDLE).secrets?.requests[0];
  assert.equal(refused?.state, 'declined');
  assert.equal(refused?.refusedBy?.name, 'the guardian');
  assert.equal(refused?.refusal, 'that variable is not for this task');
  assert.equal(storedParent(GUARDIAN).children.find((entry) => entry.id === MIDDLE)?.secrets?.grants.length ?? 0, 0);
});

test('the daemon refuses to forward past the hop limit, with the limit and the deadline', async () => {
  const now = Date.now();
  const request = asked(now);
  const atLimit = addForwardedRequest(MIDDLE_PARENT, CHILD, { ...askFor(request, now), request: 'sr_limit01', hopsLeft: 0 }, now);
  const transport = { forward: async () => ({ forwarded: true }) } as unknown as SecretTransport;
  await assert.rejects(
    () => secretForward({ parentId: MIDDLE_PARENT, secretTransport: transport }, { child: 'bench', request: atLimit.id }, { childId: MIDDLE }),
    new RegExp(`limit of ${SECRET_MAX_FORWARD_HOPS} hops`),
  );
  assert.equal(held(MIDDLE_PARENT, CHILD).secrets?.requests[0]?.state, 'open', 'a refused forward changes nothing');
});

test("a forwarded request that arrives from another machine is written on the forwarding session's record", () => {
  const now = Date.now();
  const request = asked(now);
  const outcome = acceptSecretForward(GUARDIAN, MIDDLE, askFor(request, now));
  assert.ok(outcome.answer, outcome.refused);
  const up = held(GUARDIAN, MIDDLE).secrets?.requests[0];
  assert.equal(up?.state, 'open');
  assert.equal(up?.requestedBy, 'forwarded');
  assert.equal(up?.kid, 'kid-1');
  assert.equal(up?.expiresAt, request.expiresAt);
  assert.ok(fs.readFileSync(spoolPath(GUARDIAN), 'utf8').includes(request.id), 'the guardian was told');
});

test('a forward that must cross machines waits in the relay outbox, with no value', async () => {
  const now = Date.now();
  const request = asked(now);
  const outbox = new RelayOutbox();
  const text = await outbox.secretForward({ schema: 1, childId: MIDDLE, name: 'builder', kind: 'pi', parentId: GUARDIAN, registeredAt: new Date(now).toISOString() }, askFor(request, now));
  assert.match(text, /Forwarded|The guardian above|Do not forward it again/);
  const entry = listForwards().find((candidate) => candidate.secretForward);
  assert.equal(entry?.secretForward?.request, request.id);
  assert.equal(entry?.secretForward?.kid, 'kid-1');
  assert.equal(entry?.secretForward?.chainOrigin.childName, 'bench');
  assert.equal(entry?.secretForward?.hopsLeft, SECRET_MAX_FORWARD_HOPS - 1);
});
