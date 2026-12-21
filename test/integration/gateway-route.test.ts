// Tier 2: agent_list shows the gateway each agent's model requests go through,
// with a count per route on each machine (issue #813). A daemon on a fake herdr
// spawns, adopts and lists, and each session's adapter is a daemon client that
// says hello with the route its process reports. Every gateway is synthetic.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type { GatewayReport } from '../../src/core/gateway.ts';
import { emptyParent, readParent, saveParent } from '../../src/core/registry.ts';
import type { ChildRecord } from '../../src/core/types.ts';
import { DaemonClient } from '../../src/daemon/client.ts';
import { startDaemon } from '../../src/daemon/server.ts';
import { startFakeHerdr } from '../fixtures/fake-herdr.ts';
import { fakeWorld } from '../fixtures/fake-world.ts';
import { isolate } from '../fixtures/isolated.ts';

const KEY = 'sk-example-secret-value';
const PLUGIN = { name: 'Example Gateway', hosts: ['*.example.test'], launchers: ['example-router'] };

async function room(t: test.TestContext) {
  const { root, home } = isolate(t, 'bellwether-gateway-');
  const plugin = path.join(root, '.config', 'bellwether', 'plugins', 'example');
  fs.mkdirSync(plugin, { recursive: true });
  fs.writeFileSync(path.join(plugin, 'gateway.json'), JSON.stringify(PLUGIN));
  const beforePlugins = process.env['BELLWETHER_PLUGINS'];
  process.env['BELLWETHER_PLUGINS'] = path.dirname(plugin);
  t.after(() => {
    if (beforePlugins === undefined) delete process.env['BELLWETHER_PLUGINS'];
    else process.env['BELLWETHER_PLUGINS'] = beforePlugins;
  });
  const routes = path.join(root, 'routes.json');
  fs.writeFileSync(routes, JSON.stringify({ routes: { 'example-router': { launcher: ['/usr/local/bin/example-router'] } } }));
  const before = process.env['BELLWETHER_ROUTES'];
  process.env['BELLWETHER_ROUTES'] = routes;
  t.after(() => {
    if (before === undefined) delete process.env['BELLWETHER_ROUTES'];
    else process.env['BELLWETHER_ROUTES'] = before;
  });
  const world = fakeWorld('w1');
  world.add({ pane_id: 'w1:p7', agent: 'claude', name: 'hand-claude', agent_session: { agent: 'claude', kind: 'id', source: 'herdr:claude', value: 'hand-session-1' } });
  world.add({ pane_id: 'w1:p8', agent: 'claude', name: 'bare-claude', agent_session: { agent: 'claude', kind: 'id', source: 'herdr:claude', value: 'hand-session-2' } });
  const fake = await startFakeHerdr({ respond: (request) => world.respond(request) });
  world.emit = (frame) => fake.send(frame);
  process.env['HERDR_SOCKET_PATH'] = fake.socketPath;
  const socketPath = path.join(home, 'daemon.sock');
  const daemon = await startDaemon({ socketPath, home, pruneEveryMs: false });
  const session = `parent-${path.basename(root)}`;
  const parentId = saveParent(emptyParent('claude-code', session, root, { paneId: 'w1:p0', workspaceId: 'w1' })).id;
  const clients: DaemonClient[] = [];
  const connect = async (hello: { session: string; paneId: string; childId?: string; gateway?: unknown }): Promise<DaemonClient> => {
    const client = await DaemonClient.connect({ harness: 'claude-code', cwd: root, host: os.hostname(), depth: 0, herdrSocket: fake.socketPath, accepts: ['tools'], ...hello, gateway: hello.gateway as GatewayReport | undefined }, { socketPath, home, spawn: false });
    clients.push(client);
    return client;
  };
  const parent = await connect({ session, paneId: 'w1:p0' });
  t.after(async () => {
    for (const client of clients) await client.close();
    await daemon.close();
    await fake.stop();
  });
  const child = (name: string): ChildRecord => {
    const found = readParent(parentId)?.children.find((entry) => entry.name === name);
    assert.ok(found, `${name} is on the record`);
    return found;
  };
  const list = (): Promise<string> => parent.tool('agent_list', {});
  return { root, home, connect, parent, child, list };
}

/** Each row's route, by the child's name. */
function routesOf(listed: string): Record<string, string> {
  const [header = '', ...rows] = listed.split('\n\n')[0]!.split('\n');
  const at = header.split('\t').indexOf('route');
  assert.ok(at > 0, `a route column: ${header}`);
  return Object.fromEntries(rows.map((row) => [row.split('\t')[0]!.split(' ')[0]!, row.split('\t')[at]!]));
}

function everythingUnder(dir: string): string {
  return fs.readdirSync(dir, { withFileTypes: true, recursive: true }).filter((entry) => entry.isFile()).map((entry) => fs.readFileSync(path.join(entry.parentPath, entry.name), 'utf8')).join('\n');
}

test('a spawned child reads the route it launched with until its adapter says what its process uses', async (t) => {
  const r = await room(t);
  await r.parent.tool('agent_spawn', { kind: 'claude', name: 'plain', cwd: '/work/a' });
  await r.parent.tool('agent_spawn', { kind: 'claude', name: 'routed', cwd: '/work/b', via: 'example-router' });
  assert.deepEqual(routesOf(await r.list()), { plain: 'unknown', routed: 'Example Gateway' });
  const plain = r.child('plain');
  await r.connect({ session: plain.session?.value ?? 'plain-session', paneId: plain.paneId, childId: plain.id, gateway: { kind: 'subscription', vendor: 'Anthropic' } });
  const routed = r.child('routed');
  await r.connect({ session: routed.session?.value ?? 'routed-session', paneId: routed.paneId, childId: routed.id, gateway: { kind: 'host', host: 'api.anthropic.com' } });
  const listed = await r.list();
  assert.deepEqual(routesOf(listed), { plain: 'Anthropic subscription', routed: 'api.anthropic.com' }, 'what the process says beats how it was launched');
  assert.match(listed, /\nRoutes by machine:\nlocal: Anthropic subscription 1, api\.anthropic\.com 1$/m);
});

test('an adopted child takes its route from its adapter at adoption, and reads unknown without one', async (t) => {
  const r = await room(t);
  await r.connect({ session: 'hand-session-1', paneId: 'w1:p7', gateway: { kind: 'host', host: 'api.example.test' } });
  await r.parent.tool('agent_adopt', { target: 'w1:p7', name: 'held' });
  await r.parent.tool('agent_adopt', { target: 'w1:p8', name: 'silent' });
  assert.deepEqual(r.child('held').gateway, { kind: 'host', host: 'api.example.test' });
  assert.equal(r.child('silent').gateway, undefined);
  const listed = await r.list();
  assert.deepEqual(routesOf(listed), { held: 'Example Gateway', silent: 'unknown' });
  assert.match(listed, /^local: Example Gateway 1, unknown 1$/m);
});

test('a session that changes model says so, and no key reaches a record or the output', async (t) => {
  const r = await room(t);
  await r.parent.tool('agent_spawn', { kind: 'claude', name: 'worker', cwd: '/work/a' });
  const worker = r.child('worker');
  const session = await r.connect({ session: worker.session?.value ?? 'worker-session', paneId: worker.paneId, childId: worker.id, gateway: { kind: 'host', host: 'api.example.test', token: KEY } });
  assert.equal(routesOf(await r.list())['worker'], 'Example Gateway');
  session.setGateway({ kind: 'host', host: 'other.test' });
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(routesOf(await r.list())['worker'], 'other.test');
  session.setGateway({ kind: 'host', host: `https://${KEY}@other.test` });
  await new Promise((resolve) => setTimeout(resolve, 50));
  const listed = await r.list();
  assert.equal(routesOf(listed)['worker'], 'unknown');
  assert.doesNotMatch(listed, new RegExp(KEY));
  assert.doesNotMatch(everythingUnder(r.home), new RegExp(KEY));
});

test('the package ships no gateway plugin', () => {
  const packaged = new URL('../../plugins/', import.meta.url).pathname;
  assert.deepEqual(fs.readdirSync(packaged).filter((name) => fs.existsSync(path.join(packaged, name, 'gateway.json'))), []);
});
