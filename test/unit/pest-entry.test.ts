// Tier 1: the pest entry (src/core/harnesses/pest.ts) and its command-line
// code (pest-store.ts). A pest child has no pane: the entry declares where its
// run lives, how its session id is chosen, how a message reaches it and why
// its server's absence between tool calls is not a mute child (docs/pest.md).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { harnessFor, panelessRefusal, serverRuns } from '../../src/core/harnesses/index.ts';
import { parseStatusLine, pestBinary, pestMcpConfig, pestMessageName, pestSessionFolder, pestSessionId, pestStateDir } from '../../src/core/harnesses/pest-store.ts';
import { judgedForMute } from '../../src/core/mute.ts';
import type { ChildRecord } from '../../src/core/types.ts';
import { parseRequest } from '../../src/daemon/protocol.ts';
import { featureNamed } from '../../src/daemon/features.ts';
import { isolate } from '../fixtures/isolated.ts';

test('the pest entry runs its children on pest\'s server, not in a pane', () => {
  const entry = harnessFor('pest');
  assert.ok(entry);
  assert.equal(entry.runs?.where, 'server');
  assert.equal(entry.runs?.adapter, 'on-demand');
  assert.equal(entry.classify.status, 'server');
  assert.equal(entry.inbox.via, 'command');
  assert.equal(entry.session.from, 'store');
  assert.equal(entry.reports.via, 'mcp-config');
  assert.equal(entry.adoption.can, false);
  assert.equal(entry.movable, false);
  assert.equal(entry.resume, undefined);
  assert.deepEqual(entry.launchArgs({ files: {} }), []);
  // A pane-based kind declares no run on a server.
  assert.equal(serverRuns({ kind: 'claude' }), undefined);
  assert.ok(serverRuns({ kind: 'pest' }));
});

test('a pest session id comes from the child id, in the form pest takes, so a retried spawn finds one session', () => {
  const entry = harnessFor('pest');
  assert.ok(entry?.session.from === 'store');
  assert.equal(entry.session.mint?.({ id: '0a1b2c3d4e5f6789' }), 'bw-0a1b2c3d4e5f6789');
  assert.equal(pestSessionId('Example_Child.ID'), 'bw-examplechildid');
  assert.match(pestSessionId('x'.repeat(100)), /^[a-z0-9-]{1,64}$/);
  assert.equal(pestMessageName('m-1a2b'), 'd-m-1a2b');
  assert.equal(pestMessageName('m.odd id'), 'd-m_odd_id');
});

test('pest\'s preflight refuses another machine, a missing cwd and extra arguments', async () => {
  const entry = harnessFor('pest');
  const ask = { name: 'tern', cwd: '/work', host: 'local', args: [] as string[] };
  await entry?.preflight?.(ask, {});
  await assert.rejects(entry!.preflight!({ ...ask, host: 'example-host' }, {}), /this machine only/);
  await assert.rejects(entry!.preflight!({ ...ask, cwd: undefined }, {}), /needs cwd/);
  await assert.rejects(entry!.preflight!({ ...ask, args: ['--yolo'] }, {}), /no extra arguments/);
});

test('a status line reads as a run state, and a line that is not one reads as nothing', () => {
  const line = JSON.stringify({ id: 'bw-a', name: 'tern', parent: null, cwd: '/w', model: 'example-model', served: true, state: 'idle', doing: '', turn: 3, inbox: 1, failed: null, activity: 1_700_000_000_000 });
  assert.deepEqual(parseStatusLine(line), { session: 'bw-a', served: true, state: 'idle', turn: 3, inbox: 1, activity: 1_700_000_000_000 });
  assert.equal(parseStatusLine(JSON.stringify({ id: 'bw-a', state: 'idle', failed: 'the provider refused the request' }))?.failed, 'the provider refused the request');
  assert.equal(parseStatusLine('not json'), undefined);
  assert.equal(parseStatusLine(JSON.stringify({ id: 'bw-a', state: 'thinking' })), undefined);
});

test('the binary and the state folder follow the variables, and the folder of a session sits under the state', () => {
  assert.equal(pestBinary({ BELLWETHER_PEST_BINARY: '/opt/example/pest' }), '/opt/example/pest');
  assert.throws(() => pestBinary({ PATH: '', BELLWETHER_HARNESS_DIRS: '' }), /not on this machine's PATH/);
  assert.equal(pestStateDir({ PEST_STATE: '/state/example' }), '/state/example');
  assert.equal(pestStateDir({ HOME: '/home/example' }), path.join('/home/example', '.local', 'state', 'pest'));
  assert.equal(pestSessionFolder({ id: 'a', name: 'tern', store: '/state/example', session: { kind: 'id', value: 'bw-a' } }), path.join('/state/example', 'sessions', 'bw-a'));
});

test('without the variable, the lookup finds the program named pest on PATH', (t) => {
  const { root } = isolate(t, 'bellwether-pest-lookup-');
  const binary = path.join(root, 'pest');
  fs.writeFileSync(binary, '#!/bin/sh\n', { mode: 0o755 });
  assert.equal(pestBinary({ PATH: root }), binary);
});

test('the child\'s MCP configuration names its child id, harness and session, and carries the tab\'s variables', () => {
  const config = pestMcpConfig('abc', 'bw-abc', { BELLWETHER_PARENT: 'example-parent', BELLWETHER_CHILD: 'abc' });
  const server = config.mcpServers['bellwether'];
  assert.ok(server);
  assert.deepEqual(server.args.slice(-6), ['--child', 'abc', '--harness', 'pest', '--session', 'bw-abc']);
  assert.equal(server.env['BELLWETHER_PARENT'], 'example-parent');
  assert.equal(server.env['BELLWETHER_CHILD'], 'abc');
});

test('a pest child is never judged mute for having no server connected, because pest starts it for each tool call', () => {
  const child = { id: 'abc', name: 'tern', kind: 'pest', harness: 'pest', host: 'local', paneId: '', startedAt: new Date(0).toISOString() } as unknown as ChildRecord;
  assert.equal(judgedForMute(child, Date.now()), 'skip');
  const claude = { ...child, kind: 'claude', harness: 'claude-code', paneId: 'w1:p1' } as unknown as ChildRecord;
  assert.equal(judgedForMute(claude, Date.now()), 'judge');
});

test('a verb that needs a pane refuses a pest child by name, and leaves a pane child alone', () => {
  assert.match(panelessRefusal({ kind: 'pest', name: 'tern' }, 'restarted') ?? '', /^tern cannot be restarted: it is a pest child/);
  assert.equal(panelessRefusal({ kind: 'claude', name: 'cc' }, 'restarted'), undefined);
});

test('a pest session says hello as itself, and a client asks for agent_spawn.kind=pest by name', () => {
  const parsed = parseRequest(JSON.stringify({ type: 'hello', protocol: 6, parent: { harness: 'pest', session: 'bw-abc', cwd: '/work', host: 'machine', herdrSocket: '/tmp/h.sock', childId: 'abc' } }));
  assert.equal(parsed.type === 'hello' ? parsed.parent.harness : undefined, 'pest');
  assert.equal(featureNamed('agent_spawn.kind=pest')?.version, '0.1.42');
});
