// Tier 1: the daemon's wire protocol. Each case parses or refuses one line,
// with no socket and no herdr, so a malformed frame is caught before it can
// reach a client connection.
import assert from 'node:assert/strict';
import test from 'node:test';
import { DAEMON_PROTOCOL, formatRequest, MIN_RELAY_PROTOCOL, parseRelayReport, parseRequest, ProtocolError } from '../../src/daemon/protocol.ts';
import type { HelloRequest, ResumeRequest } from '../../src/daemon/protocol.ts';

const hello: HelloRequest = {
  type: 'hello',
  protocol: DAEMON_PROTOCOL,
  client: '0.1.0',
  parent: { harness: 'pi', session: 'session-1', cwd: '/tmp', host: 'machine', depth: 0, herdrSocket: '/tmp/herdr.sock' },
};

test('a resume request keeps every field it was sent with (issue #1032)', () => {
  const request: Required<ResumeRequest> = { type: 'resume', id: 'r1', target: 'pi-example', herdrSocket: '/tmp/herdr.sock', label: 'lead', cwd: '/work/repo', commandPid: 4242 };
  assert.deepEqual(parseRequest(formatRequest(request)), request);
});

test('a hello carries every channel entry its command line loaded, once each, and one that names none leaves the list out', () => {
  const hello = (parent: Record<string, unknown>): Record<string, unknown> => ({
    type: 'hello' as const,
    protocol: 6,
    parent: { harness: 'claude-code', session: 's1', cwd: '/work', host: 'machine', herdrSocket: '/tmp/h.sock', ...parent },
  });
  const parsed = parseRequest(JSON.stringify(hello({ channels: ['plugin:example-a@example-owner', 'plugin:example-a@example-owner', 'plugin:example-b@example-owner', ' '] })));
  assert.equal(parsed.type, 'hello');
  if (parsed.type !== 'hello') return;
  assert.deepEqual(parsed.parent.channels, ['plugin:example-a@example-owner', 'plugin:example-b@example-owner']);
  const none = parseRequest(JSON.stringify(hello({})));
  if (none.type !== 'hello') throw new Error('a hello parses as a hello');
  assert.equal(none.parent.channels, undefined);
  const guessed = parseRequest(JSON.stringify(hello({ channels: 'example-one' })));
  if (guessed.type !== 'hello') throw new Error('a hello parses as a hello');
  assert.equal(guessed.parent.channels, undefined, 'a list that is not a list is left out rather than guessed');
});

test('a hello parses with its parent fields', () => {
  const parsed = parseRequest(JSON.stringify(hello));
  assert.equal(parsed.type, 'hello');
  if (parsed.type !== 'hello') return;
  assert.equal(parsed.parent.session, 'session-1');
  assert.equal(parsed.parent.herdrSocket, '/tmp/herdr.sock');
});

test('a call carries its id, tool and arguments', () => {
  const parsed = parseRequest(JSON.stringify({ type: 'call', id: 'c1', tool: 'agent_list', args: {} }));
  assert.deepEqual(parsed, { type: 'call', id: 'c1', tool: 'agent_list', args: {} });
});

test('a call carries the identity of the session that made it', () => {
  const parsed = parseRequest(JSON.stringify({ type: 'call', id: 'c2', tool: 'parent_report', args: {}, caller: { childId: 'kid-1', paneId: 'w1:p4', extra: 'dropped' } }));
  assert.deepEqual(parsed, { type: 'call', id: 'c2', tool: 'parent_report', args: {}, caller: { childId: 'kid-1', paneId: 'w1:p4' } });
});

test('a call carries the provider and model the calling session runs on, only as a pair', () => {
  const parsed = parseRequest(JSON.stringify({ type: 'call', id: 'c3', tool: 'agent_spawn', args: {}, caller: { paneId: 'w1:p4', model: { provider: 'example-cloud', id: 'example-large' } } }));
  assert.deepEqual(parsed, { type: 'call', id: 'c3', tool: 'agent_spawn', args: {}, caller: { paneId: 'w1:p4', model: { provider: 'example-cloud', id: 'example-large' } } });
  const half = parseRequest(JSON.stringify({ type: 'call', id: 'c4', tool: 'agent_spawn', args: {}, caller: { paneId: 'w1:p4', model: { id: 'example-large' } } }));
  assert.deepEqual(half, { type: 'call', id: 'c4', tool: 'agent_spawn', args: {}, caller: { paneId: 'w1:p4' } });
});

test('a hello keeps the child id a spawned session names', () => {
  const parsed = parseRequest(JSON.stringify({ ...hello, parent: { ...hello.parent, childId: 'kid-1' } }));
  assert.equal(parsed.type === 'hello' ? parsed.parent.childId : undefined, 'kid-1');
});

test('a receipt carries its ids', () => {
  const parsed = parseRequest(JSON.stringify({ type: 'receipt', receipts: ['bw-1', 'bw-2'] }));
  assert.deepEqual(parsed, { type: 'receipt', receipts: ['bw-1', 'bw-2'] });
});

test('an unknown type is refused with a code', () => {
  assert.throws(() => parseRequest(JSON.stringify({ type: 'shutdown-all' })), (error: unknown) => error instanceof ProtocolError && error.code === 'unknown_type');
});

test('a hello without a protocol is refused', () => {
  const { protocol: _protocol, ...rest } = hello;
  assert.throws(() => parseRequest(JSON.stringify(rest)), (error: unknown) => error instanceof ProtocolError && error.code === 'invalid_hello');
});

test('a hello without a session is refused', () => {
  const broken = { ...hello, parent: { ...hello.parent, session: '' } };
  assert.throws(() => parseRequest(JSON.stringify(broken)), (error: unknown) => error instanceof ProtocolError && error.code === 'invalid_hello');
});

test('a call without a tool is refused', () => {
  assert.throws(() => parseRequest(JSON.stringify({ type: 'call', id: 'c1', args: {} })), (error: unknown) => error instanceof ProtocolError && error.code === 'invalid_call');
});

test('a line that is not JSON is refused', () => {
  assert.throws(() => parseRequest('not json'), (error: unknown) => error instanceof ProtocolError && error.code === 'invalid_json');
});

test('an ancestry request carries the agent, and one without it is refused', () => {
  assert.deepEqual(parseRequest(JSON.stringify({ type: 'ancestry', id: 'a1', agent: ' claude:abc ' })), { type: 'ancestry', id: 'a1', agent: 'claude:abc' });
  assert.throws(() => parseRequest(JSON.stringify({ type: 'ancestry', id: 'a1' })), (error: unknown) => error instanceof ProtocolError && error.code === 'invalid_ancestry');
});

test('a hello keeps what the session accepts, and an older hello without it parses as before', () => {
  const parsed = parseRequest(JSON.stringify({ ...hello, parent: { ...hello.parent, childId: 'child-1', accepts: ['message', 7, ''] } }));
  assert.equal(parsed.type, 'hello');
  if (parsed.type !== 'hello') return;
  assert.deepEqual(parsed.parent.accepts, ['message']);
  const older = parseRequest(JSON.stringify(hello));
  if (older.type !== 'hello') return;
  assert.equal(older.parent.accepts, undefined, 'a session that names nothing gets no message pushed');
});

test('a message acknowledgement carries its outcome, and a bad one is refused by name', () => {
  assert.deepEqual(parseRequest(JSON.stringify({ type: 'message-ack', id: 'm-1', outcome: 'queued', via: 'claude-channel' })), { type: 'message-ack', id: 'm-1', outcome: 'queued', via: 'claude-channel' });
  assert.deepEqual(parseRequest(JSON.stringify({ type: 'message-ack', id: 'm-1', outcome: 'refused', reason: 'no handler' })), { type: 'message-ack', id: 'm-1', outcome: 'refused', reason: 'no handler' });
  assert.throws(() => parseRequest(JSON.stringify({ type: 'message-ack', id: 'm-1', outcome: 'seen' })), (error: unknown) => error instanceof ProtocolError && error.code === 'invalid_ack');
  assert.throws(() => parseRequest(JSON.stringify({ type: 'message-ack', outcome: 'read' })), (error: unknown) => error instanceof ProtocolError && error.code === 'invalid_ack');
});

test('a relay message carries the parent, the child and the message, and one without text is refused by name', () => {
  const message = { id: 'm-1', from: 'your parent', text: 'Pull first.', at: '2026-11-27T00:00:00.000Z' };
  assert.deepEqual(parseRequest(JSON.stringify({ type: 'relay-message', id: 'r1', parentId: 'p', childId: 'c', message })), { type: 'relay-message', id: 'r1', parentId: 'p', childId: 'c', message });
  // A start's brief asks the far daemon to wait for the child's session (issue #162); only true carries.
  assert.deepEqual(parseRequest(JSON.stringify({ type: 'relay-message', id: 'r1', parentId: 'p', childId: 'c', message, awaitSession: true })), { type: 'relay-message', id: 'r1', parentId: 'p', childId: 'c', message, awaitSession: true });
  assert.deepEqual(parseRequest(JSON.stringify({ type: 'relay-message', id: 'r1', parentId: 'p', childId: 'c', message, awaitSession: 'yes' })), { type: 'relay-message', id: 'r1', parentId: 'p', childId: 'c', message });
  assert.deepEqual(parseRequest(JSON.stringify({ type: 'relay-message-again', id: 'r2', parentId: 'p', childId: 'c', message })), { type: 'relay-message-again', id: 'r2', parentId: 'p', childId: 'c', message });
  assert.throws(() => parseRequest(JSON.stringify({ type: 'relay-message', id: 'r1', parentId: 'p', childId: 'c', message: { ...message, text: ' ' } })), (error: unknown) => error instanceof ProtocolError && error.code === 'invalid_message');
  assert.throws(() => parseRequest(JSON.stringify({ type: 'relay-message', id: 'r1', childId: 'c', message })), (error: unknown) => error instanceof ProtocolError && error.code === 'invalid_message');
});

test('a relay report carries a restart request from another machine with only the fields the tool takes (issue #880)', () => {
  const report = { receipt: 'rp-1', childId: 'c', parentId: 'p', status: 'needs-input', text: 'asked to be restarted', at: '2026-12-21T00:00:00.000Z' };
  const ask = { via: 'example-router', model: 'example-fast', keyFile: '/k', provider: 'example-provider', addChannels: ['server:example-inbox'], removeChannels: ['extension:example-old'], nudge: false };
  assert.deepEqual(parseRelayReport({ ...report, restart: ask }), { ...report, restart: ask });
  const parsed = parseRelayReport({ ...report, restart: { ...ask, nudge: 'Carry on.', extra: true, addChannels: 'none' } });
  assert.deepEqual(parsed?.restart, { via: 'example-router', model: 'example-fast', keyFile: '/k', provider: 'example-provider', removeChannels: ['extension:example-old'], nudge: 'Carry on.' });
  assert.equal(parseRelayReport(report)?.restart, undefined, 'a report with no restart field carries none');
});

test('relay-restart parses with the child it restarts, and refuses one without a session', () => {
  const child = { name: 'mate', kind: 'claude', harness: 'claude-code', paneId: 'w1:p3', tabId: 'w1:t3', cwd: '/work', depth: 1, session: { kind: 'id', value: 's1' } };
  assert.deepEqual(parseRequest(JSON.stringify({ type: 'relay-restart', id: 'r1', parentId: 'p', childId: 'c', child, herdrSession: 'default', waitTimeoutMs: 30000 })), { type: 'relay-restart', id: 'r1', parentId: 'p', childId: 'c', child, herdrSession: 'default', waitTimeoutMs: 30000 });
  // A pi child's model and provider ride along; a field this daemon does not know is dropped.
  const pi = { ...child, kind: 'pi', harness: 'pi', model: { provider: 'example-provider', id: 'example-model' }, extra: true };
  assert.deepEqual((parseRequest(JSON.stringify({ type: 'relay-restart', id: 'r1', parentId: 'p', childId: 'c', child: pi })) as { child: unknown }).child, { ...child, kind: 'pi', harness: 'pi', model: { provider: 'example-provider', id: 'example-model' } });
  // A parent from before a far child could run on a route names the pair as `launch`, which parses to the same model.
  const older = { ...child, kind: 'pi', harness: 'pi', launch: { harnessModel: 'example-model', provider: 'example-provider' } };
  assert.deepEqual((parseRequest(JSON.stringify({ type: 'relay-restart', id: 'r1', parentId: 'p', childId: 'c', child: older })) as { child: { model?: unknown } }).child.model, { provider: 'example-provider', id: 'example-model' });
  // The route travels by name, with the change a caller asked for, and a launcher's definition never does.
  const routed = { ...child, route: { name: 'example-router', tier: 'example-fast', keyFile: '/home/op/keys/tenant.key' }, change: { via: 'example-router', model: 'example-fast' }, launcher: ['example-router'] };
  assert.deepEqual((parseRequest(JSON.stringify({ type: 'relay-restart', id: 'r1', parentId: 'p', childId: 'c', child: routed, machine: 'hawthorne' })) as { child: unknown; machine?: string }), {
    type: 'relay-restart', id: 'r1', parentId: 'p', childId: 'c', machine: 'hawthorne',
    child: { ...child, route: { name: 'example-router', tier: 'example-fast', keyFile: '/home/op/keys/tenant.key' }, change: { via: 'example-router', model: 'example-fast' } },
  });
  // A route with no name is refused, not dropped: a restart that quietly started the child bare would hide the mistake.
  assert.throws(() => parseRequest(JSON.stringify({ type: 'relay-restart', id: 'r1', parentId: 'p', childId: 'c', child: { ...child, route: { tier: 'example-fast' } } })), (error: unknown) => error instanceof ProtocolError && error.code === 'invalid_restart');
  assert.throws(() => parseRequest(JSON.stringify({ type: 'relay-restart', id: 'r1', parentId: 'p', childId: 'c', child: { ...child, session: undefined } })), (error: unknown) => error instanceof ProtocolError && error.code === 'invalid_restart');
  assert.throws(() => parseRequest(JSON.stringify({ type: 'relay-restart', id: 'r1', parentId: 'p', childId: 'c' })), (error: unknown) => error instanceof ProtocolError && error.code === 'invalid_restart');
  // The request id names the restart, so the far daemon keeps its answer for a parent whose connection ends (issue #211).
  assert.equal((parseRequest(JSON.stringify({ type: 'relay-restart', id: 'r1', parentId: 'p', childId: 'c', child, requestId: 'rs-example' })) as { requestId?: string }).requestId, 'rs-example');
  // The bare model the child's last launch named travels with the restart, and an old parent that names none parses as before (issue #883).
  assert.equal((parseRequest(JSON.stringify({ type: 'relay-restart', id: 'r1', parentId: 'p', childId: 'c', child: { ...child, bareModel: 'example-model' } })) as { child: { bareModel?: string } }).child.bareModel, 'example-model');
  assert.equal((parseRequest(JSON.stringify({ type: 'relay-restart', id: 'r1', parentId: 'p', childId: 'c', child })) as { child: { bareModel?: string } }).child.bareModel, undefined);
});

test('a relay subscribe that offers a newer protocol than this daemon speaks still parses, so the pair can negotiate down (issue #414)', () => {
  // A bump is additive: an upgraded machine must not split the fleet it dials.
  const parsed = parseRequest(JSON.stringify({ type: 'relay-subscribe', protocol: DAEMON_PROTOCOL + 1, parentIds: ['p1'] }));
  assert.deepEqual(parsed, { type: 'relay-subscribe', protocol: DAEMON_PROTOCOL + 1, parentIds: ['p1'] });
});

test('a relay subscribe below the relay floor is refused by name, and one at it parses (issue #414)', () => {
  // The relay began at protocol 4, so nothing lower has one to speak.
  assert.equal(MIN_RELAY_PROTOCOL, 4);
  assert.throws(
    () => parseRequest(JSON.stringify({ type: 'relay-subscribe', protocol: MIN_RELAY_PROTOCOL - 1, parentIds: ['p1'] })),
    (error: unknown) => error instanceof ProtocolError && error.code === 'protocol_mismatch' && /relay begins at protocol 4/.test(error.message),
  );
  const parsed = parseRequest(JSON.stringify({ type: 'relay-subscribe', protocol: MIN_RELAY_PROTOCOL, parentIds: ['p1'] }));
  assert.deepEqual(parsed, { type: 'relay-subscribe', protocol: MIN_RELAY_PROTOCOL, parentIds: ['p1'] });
  const owned = parseRequest(JSON.stringify({ type: 'relay-subscribe', protocol: MIN_RELAY_PROTOCOL, parentIds: ['p1'], owner: ['p1', ''] }));
  assert.deepEqual(owned, { type: 'relay-subscribe', protocol: MIN_RELAY_PROTOCOL, parentIds: ['p1'], owner: ['p1'] }, 'a subscribe names the parents it serves, and an empty id names none (issue #819)');
});

test("a relay acknowledgement keeps the parent daemon's answer for the child, and a refusal beside it (issue #227)", () => {
  assert.deepEqual(parseRequest(JSON.stringify({ type: 'relay-ack', receipt: 'rp-1', answer: 'Retirement requested.' })), { type: 'relay-ack', receipt: 'rp-1', answer: 'Retirement requested.' });
  assert.deepEqual(parseRequest(JSON.stringify({ type: 'relay-ack', receipt: 'rp-2', refused: 'no such child' })), { type: 'relay-ack', receipt: 'rp-2', refused: 'no such child' });
  assert.deepEqual(parseRequest(JSON.stringify({ type: 'relay-ack', receipt: 'rp-3', answer: '  ' })), { type: 'relay-ack', receipt: 'rp-3' }, 'an empty answer is no answer');
  assert.deepEqual(parseRequest(JSON.stringify({ type: 'relay-ack', receipt: 'rp-4', owner: true })), { type: 'relay-ack', receipt: 'rp-4', owner: true }, 'an answer says whether its daemon serves the parent (issue #819)');
  assert.deepEqual(parseRequest(JSON.stringify({ type: 'relay-ack', receipt: 'rp-5', owner: 'yes' })), { type: 'relay-ack', receipt: 'rp-5' }, 'anything but a boolean says nothing');
});

test('a relay freeing asks for the mirror records it dropped, and one that does not ask carries no field', () => {
  const ask = { type: 'relay-free', id: 'r1', parentId: 'parent-1', childId: 'kid-1', token: 't'.repeat(64), by: 'parent-1', at: '2026-11-30T00:00:00.000Z', mirrors: true };
  assert.deepEqual(parseRequest(JSON.stringify(ask)), { ...ask, byName: 'parent-1' });
  const quiet = parseRequest(JSON.stringify({ ...ask, mirrors: false }));
  assert.equal('mirrors' in quiet, false, 'a falsy field is not the request');
  const absent = parseRequest(JSON.stringify({ ...ask, mirrors: undefined }));
  assert.equal('mirrors' in absent, false, 'a daemon that predates the field sends none');
});

test('an attached plugin\'s resume-request carries by: person and nothing else in by, and the host a start names (issue #596, #861)', () => {
  assert.deepEqual(parseRequest(JSON.stringify({ type: 'resume-request', key: 'c1:a1', to: 'session:x', text: 'yes', card: 'c1', by: 'person', host: 'example-self' })), { type: 'resume-request', key: 'c1:a1', to: 'session:x', text: 'yes', card: 'c1', by: 'person', host: 'example-self' });
  assert.deepEqual(parseRequest(JSON.stringify({ type: 'resume-request', key: 'c1:a1', to: 'session:x', text: 'yes', card: 'c1', by: 'person' })), { type: 'resume-request', key: 'c1:a1', to: 'session:x', text: 'yes', card: 'c1', by: 'person' });
  assert.throws(() => parseRequest(JSON.stringify({ type: 'resume-request', key: 'c1:a1', to: 'session:x', text: 'yes', by: 'agent' })), (error: unknown) => error instanceof ProtocolError && /by is person or absent/.test(error.message));
});

test('a relay status request asks for closed links only when it says so (issue #699)', () => {
  assert.deepEqual(parseRequest(JSON.stringify({ type: 'relay-status', id: 's1' })), { type: 'relay-status', id: 's1' });
  assert.deepEqual(parseRequest(JSON.stringify({ type: 'relay-status', id: 's1', closed: true })), { type: 'relay-status', id: 's1', closed: true });
  assert.deepEqual(parseRequest(JSON.stringify({ type: 'relay-status', id: 's1', closed: 'yes' })), { type: 'relay-status', id: 's1' }, 'anything but true asks for open links only');
});
