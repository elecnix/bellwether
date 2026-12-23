// Tier 1: the feature table that turns a daemon's refusal into a message
// naming the operation and the release that brought it.
import assert from 'node:assert/strict';
import test from 'node:test';
import { FEATURES, featureNamed, missingFeatureMessage, missingFrom, serves, unknownTo, unservedArgument, unservedSessionRestart } from '../../src/daemon/features.ts';
import { refusalMessage } from '../../src/daemon/client.ts';
import { DAEMON_PROTOCOL, MIN_CLIENT_PROTOCOL, ProtocolError, parseRequest } from '../../src/daemon/protocol.ts';
import { daemonCallNames, toolNames } from '../../src/integrations/tools.ts';

test('every tool and every request type this install has is in the feature table', () => {
  for (const name of toolNames()) assert.equal(featureNamed(name)?.kind, 'tool', name);
  for (const name of daemonCallNames()) assert.ok(featureNamed(name), `${name} is a call the daemon runs, so the table needs it`);
  const requests = FEATURES.filter((feature) => feature.kind === 'request').map((feature) => feature.name);
  for (const name of requests) {
    try {
      parseRequest(JSON.stringify({ type: name }));
    } catch (error) {
      assert.notEqual((error as ProtocolError).code, 'unknown_type', `${name} is in the table but the daemon does not parse it`);
    }
  }
  assert.throws(() => parseRequest(JSON.stringify({ type: 'not-a-request' })), (error: unknown) => (error as ProtocolError).code === 'unknown_type');
  for (const feature of FEATURES) {
    assert.ok(feature.protocol >= MIN_CLIENT_PROTOCOL && feature.protocol <= DAEMON_PROTOCOL, `${feature.name} names protocol ${feature.protocol}`);
  }
});

test('a missing feature is named with the protocol and release that brought it, and the upgrade can wait', () => {
  assert.equal(
    missingFeatureMessage('agent_move', { protocol: 3, version: '0.1.4' }),
    '`agent_move` needs protocol 4 (Bellwether 0.1.5); this daemon serves protocol 3 (Bellwether 0.1.4). Upgrade the machine holding the daemon when convenient. Every other tool keeps working.',
  );
});

test('a daemon that lists its features is judged by its list, and an older one by its protocol, never its version', () => {
  const move = featureNamed('agent_move')!;
  assert.equal(serves({ protocol: 4, version: '0.1.5', features: ['agent_list'] }, move), false);
  assert.equal(serves({ protocol: 4, version: '0.1.5' }, move), true);
  // A build between releases carries the previous release's number, so the version proves nothing.
  assert.equal(serves({ protocol: 4, version: '0.1.4' }, move), true);
  assert.equal(serves({ protocol: 3, version: '0.1.4' }, move), false);
  assert.deepEqual(missingFrom({ protocol: 3, version: '0.1.4' }, 'tool').map((feature) => feature.name), ['agent_restart', 'agent_move', 'agent_request_depth', 'agent_grant_depth', 'secret_request', 'secret_grant', 'secret_recipient', 'secret_revoke', 'agent_teleport', 'agent_free', 'peer_send', 'agent_watch', 'agent_give', 'agent_return', 'watch_add', 'watch_list', 'watch_read', 'watch_remove', 'knowledge_write', 'search_agent', 'workflow_start', 'workflow_list', 'workflow_stop', 'agent_peer', 'agent_patch', 'cron_add', 'cron_list', 'cron_remove', 'agent_compact']);
  assert.deepEqual(unknownTo({ protocol: 5, features: ['agent_list', 'agent_clone'] }), ['agent_clone']);
});

test('a refusal quotes the range the daemon serves and names the install to update, without blaming either side', () => {
  const text = refusalMessage('/h/daemon.sock', { daemonProtocol: 6, minProtocol: 5, version: '0.3.0', reason: 'the client spoke protocol 4, and this daemon serves 5 to 6' }, { version: '0.1.5', protocol: 4 }, '/opt/bellwether');
  assert.match(text, /the daemon on \/h\/daemon\.sock \(Bellwether 0\.3\.0\) serves protocols 5 to 6/);
  assert.match(text, /this session speaks protocols \d+ to 4 \(Bellwether 0\.1\.5\)/);
  assert.match(text, /Update the Bellwether install at \/opt\/bellwether, then start this session again\./);
  assert.doesNotMatch(text, /newer than this client/);
  const old = refusalMessage('/h/daemon.sock', { daemonProtocol: 1, reason: 'the client spoke another protocol' }, { version: '0.1.5', protocol: 4 }, '/opt/bellwether');
  assert.match(old, /serves protocol 1,/);
  assert.match(old, /Upgrade the Bellwether install that started that daemon/);
});

test('an argument an older daemon would ignore is refused by name before the call, and an unset one passes', () => {
  const old = { protocol: 3, version: '0.1.4' };
  assert.equal(unservedArgument(old, 'agent_spawn', { kind: 'pi', name: 'x', workspace: 'new' }), 'agent_spawn.workspace');
  assert.equal(unservedArgument(old, 'agent_spawn', { kind: 'pi', name: 'x', workspace: undefined }), undefined);
  // A daemon from before this argument, on the same protocol, lists what it reads.
  assert.equal(unservedArgument({ protocol: 4, version: '0.1.5', features: ['agent_spawn'] }, 'agent_spawn', { workspace_label: 'x' }), 'agent_spawn.workspace_label');
  assert.equal(unservedArgument({ protocol: 4, features: FEATURES.map((feature) => feature.name) }, 'agent_spawn', { workspace: 'new', workspace_label: 'x' }), undefined);
  assert.equal(
    missingFeatureMessage('agent_spawn.workspace', old),
    '`agent_spawn.workspace` needs protocol 4 (Bellwether 0.1.5); this daemon serves protocol 3 (Bellwether 0.1.4). Upgrade the machine holding the daemon when convenient. Every other tool keeps working.',
  );

  // An older daemon would drop via and key_file and start the child bare, so each is refused by name.
  const beforeRoutes = { protocol: 4, version: '0.1.5', features: FEATURES.filter((feature) => !/\.(via|key_file)$/.test(feature.name)).map((feature) => feature.name) };
  assert.equal(unservedArgument(beforeRoutes, 'agent_spawn', { kind: 'claude', name: 'x', via: 'example-router' }), 'agent_spawn.via');
  assert.equal(unservedArgument(beforeRoutes, 'agent_spawn', { kind: 'claude', name: 'x', key_file: '/k' }), 'agent_spawn.key_file');
  assert.equal(unservedArgument(beforeRoutes, 'agent_restart', { target: 'x', via: 'none' }), 'agent_restart.via');
  assert.equal(unservedArgument(beforeRoutes, 'agent_spawn', { kind: 'claude', name: 'x' }), undefined);
});

test('a session restarting itself is refused a route or model the daemon predates, and a call that names a target is left to that daemon', () => {
  const older = { protocol: 6, version: '0.1.22', features: ['agent_restart.via', 'agent_restart.model'] };
  assert.equal(unservedSessionRestart(older, 'agent_restart', { via: 'none' }, undefined), 'agent_restart.session_route');
  assert.equal(unservedSessionRestart(older, 'agent_restart', { model: 'example-small' }, undefined), 'agent_restart.session_route');
  // A session with a child id is a child restarting itself, which an older daemon serves.
  assert.equal(unservedSessionRestart(older, 'agent_restart', { via: 'none' }, 'child-1'), undefined);
  // A call that names a target may be a child's, and the daemon's own answer names a parent's refusal.
  assert.equal(unservedSessionRestart(older, 'agent_restart', { target: 'lead', via: 'none' }, undefined), undefined);
  assert.equal(unservedSessionRestart(older, 'agent_restart', {}, undefined), undefined);
  const newer = { protocol: 6, version: '0.1.23', features: ['agent_restart.session_route'] };
  assert.equal(unservedSessionRestart(newer, 'agent_restart', { via: 'none' }, undefined), undefined);
});

test('kind "opencode" is refused by name on a daemon that predates the OpenCode harness, and other kinds pass', () => {
  // A 0.1.5 daemon without the harness lists its features, and this one is not among them.
  const before = { protocol: 4, version: '0.1.5', features: FEATURES.map((feature) => feature.name).filter((name) => name !== 'agent_spawn.kind=opencode') };
  assert.equal(unservedArgument(before, 'agent_spawn', { kind: 'opencode', name: 'oc' }), 'agent_spawn.kind=opencode');
  assert.equal(unservedArgument(before, 'agent_spawn', { kind: 'pi', name: 'p' }), undefined);
  assert.equal(unservedArgument(before, 'agent_spawn', { kind: 'claude', name: 'c' }), undefined);
  // A daemon too old to list its features is judged by protocol.
  assert.equal(unservedArgument({ protocol: 3, version: '0.1.4' }, 'agent_spawn', { kind: 'opencode', name: 'oc' }), 'agent_spawn.kind=opencode');
  assert.equal(unservedArgument({ protocol: 4, features: FEATURES.map((feature) => feature.name) }, 'agent_spawn', { kind: 'opencode', name: 'oc' }), undefined);
  assert.match(missingFeatureMessage('agent_spawn.kind=opencode', before), /^`agent_spawn\.kind=opencode` needs Bellwether 0\.1\.5 \(protocol 4\); this daemon is an earlier build on protocol 4 \(Bellwether 0\.1\.5\)\./);
});

test('a restart that asks for a nudge an older daemon would not send is refused by name, and nudge false passes', () => {
  // A daemon from before the nudge lists every other feature it reads.
  const before = { protocol: 6, version: '0.1.40', features: FEATURES.filter((feature) => !feature.name.startsWith('agent_restart.nudge')).map((feature) => feature.name) };
  assert.equal(unservedArgument(before, 'agent_restart', { target: 'worker', nudge_text: 'Carry on.' }), 'agent_restart.nudge_text');
  assert.equal(unservedArgument(before, 'agent_restart', { target: 'worker', nudge: true }), 'agent_restart.nudge=true');
  // An older daemon sends no nudge, which is what nudge false asks for.
  assert.equal(unservedArgument(before, 'agent_restart', { target: 'worker', nudge: false }), undefined);
  assert.equal(unservedArgument({ protocol: 6, features: FEATURES.map((feature) => feature.name) }, 'agent_restart', { target: 'worker', nudge: true, nudge_text: 'Carry on.' }), undefined);
});
