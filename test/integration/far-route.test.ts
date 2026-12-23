// Tier 2: a launcher route resolves on the machine where the child will run.
// Two machines are two Bellwether homes in one temporary root, joined by the
// fake ssh, as remote-report.test.ts and remote-restart.test.ts are. The
// parent's daemon runs in this process, and the child's machine runs this
// checkout's CLI for every remote command, reading the routes file that
// machine's shell names.
//
// The route's name and its tier cross to the child's machine, and never a
// launcher's definition. That machine answers with its own route, so the
// launcher that runs is the one its operator installed, whatever the parent's
// routes file holds. A machine that does not define the route refuses, and the
// refusal names the routes it does have.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { HerdrClient } from '../../src/core/herdr-client.ts';
import { registryPath } from '../../src/core/paths.ts';
import { emptyParent, readParent, saveParent } from '../../src/core/registry.ts';
import { remoteOps } from '../../src/core/remote.ts';
import { spawnChild } from '../../src/core/spawn.ts';
import { installFakeSsh, type FakeSsh } from '../fixtures/fake-ssh.ts';
import { startFakeHerdr, type FakeHerdr, type RecordedRequest } from '../fixtures/fake-herdr.ts';
import { stopDaemonsUnder } from '../fixtures/daemons.ts';
import { LIVE_HOME } from '../fixtures/isolation.ts';

const PARENT_ID = 'claude-code-the-parent';

/** A route the child's machine defines, with a launcher only that machine has. */
const FAR_ROUTER = {
  launcher: ['example-far-router', '--yes'],
  tierArgs: ['--tier', '{tier}'],
  tiers: ['example-deep', 'example-fast'],
  defaultTier: 'example-deep',
  key: { env: 'EXAMPLE_TENANT_KEY' },
};

/** A route the parent defines under the same name, behind another launcher. */
const PARENT_ROUTER = { launcher: ['example-parent-router'], tiers: ['example-parent'], defaultTier: 'example-parent' };

const machines = async (label: string) => ({ id: label, label, target: label, session: 'default', enabled: true });

interface Homes {
  root: string;
  parentHome: string;
  childHome: string;
  /** The child's machine, where its routes file lives. */
  childUserHome: string;
  ssh: FakeSsh;
  herdr: FakeHerdr;
  client: HerdrClient;
}

interface HomesOptions {
  /** What the child's machine defines. A missing file leaves it with no routes at all. */
  farRoutes?: Record<string, unknown>;
  /** What the parent's own file defines, which no far child may depend on. */
  parentRoutes?: Record<string, unknown>;
}

async function homes(t: test.TestContext, options: HomesOptions = {}): Promise<Homes> {
  // Under /tmp, because macOS caps a Unix socket path at 104 bytes.
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-route-'));
  assert.ok(!root.startsWith(LIVE_HOME));
  const parentHome = path.join(root, 'parent', '.bellwether');
  const childHome = path.join(root, 'child', '.bellwether');
  for (const home of [childHome, parentHome]) fs.mkdirSync(home, { recursive: true });
  const childUserHome = path.dirname(childHome);
  const parentRoutes = path.join(root, 'parent-routes.json');
  const childRoutes = path.join(childUserHome, 'routes.json');
  if (options.parentRoutes) fs.writeFileSync(parentRoutes, JSON.stringify({ routes: options.parentRoutes }));
  if (options.farRoutes) fs.writeFileSync(childRoutes, JSON.stringify({ routes: options.farRoutes }));
  const ssh = installFakeSsh(t, root, { 'child-box': { home: childHome, userHome: childUserHome, env: { BELLWETHER_ROUTES: childRoutes } } });

  const saved = { home: process.env['BELLWETHER_HOME'], socket: process.env['BELLWETHER_DAEMON_SOCKET'], routes: process.env['BELLWETHER_ROUTES'] };
  process.env['BELLWETHER_HOME'] = parentHome;
  process.env['BELLWETHER_DAEMON_SOCKET'] = path.join(parentHome, 'daemon.sock');
  // The parent's own file, which a far child must never be started from.
  process.env['BELLWETHER_ROUTES'] = parentRoutes;
  let herdr: FakeHerdr | undefined;
  t.after(async () => {
    await ssh.drop();
    await herdr?.stop();
    process.env['BELLWETHER_HOME'] = saved.home;
    process.env['BELLWETHER_DAEMON_SOCKET'] = saved.socket;
    if (saved.routes === undefined) delete process.env['BELLWETHER_ROUTES'];
    else process.env['BELLWETHER_ROUTES'] = saved.routes;
    // relay-bridge starts the far machine's daemon, which waits out its idle
    // time by design, so the case stops every daemon under its root before it
    // removes the root (issue #583).
    await stopDaemonsUnder(root);
    fs.rmSync(root, { recursive: true, force: true });
  });

  // herdr on the child's machine finds the harness in the launcher's line as
  // it would in `command pi`, says so, and reports it working.
  let started: FakeHerdr | undefined;
  started = await startFakeHerdr({
    respond: (request: RecordedRequest) => {
      if (request.method !== 'pane.send_input') return undefined;
      const paneId = String(request.params['pane_id'] ?? '');
      const text = String(request.params['text'] ?? '');
      const agent = text.includes(' pi') || text.endsWith(' pi') ? 'pi' : 'claude';
      const emit = (frame: unknown): void => started?.send(frame);
      setTimeout(() => emit({ event: 'pane_agent_detected', data: { pane_id: paneId, agent, workspace_id: 'w1' } }), 20);
      setTimeout(() => emit({ event: 'pane_agent_status_changed', data: { pane_id: paneId, agent, workspace_id: 'w1', agent_status: 'working' } }), 40);
      return undefined;
    },
  });
  herdr = started;
  return { root, parentHome, childHome, childUserHome, ssh, herdr: started, client: new HerdrClient({ socketPath: started.socketPath }) };
}

/** The line Bellwether typed at the shell prompt of the child's pane. */
function typedLine(herdr: FakeHerdr): string {
  const sent = herdr.requests.filter((request) => request.method === 'pane.send_input' && Array.isArray(request.params['keys']) && (request.params['keys'] as string[]).includes('Enter'));
  assert.equal(sent.length, 1, `one launch line went into the pane: ${JSON.stringify(sent.map((request) => request.params['text']))}`);
  return String(sent[0]?.params['text'] ?? '');
}

function parent(workspaceId = 'w1') {
  return saveParent(emptyParent('claude-code', 'route-spawner', '/work', { workspaceId: workspaceId === 'w1' ? 'w1' : undefined }));
}

test("a child spawned on another machine starts behind the route that machine defines, not behind the parent's route of the same name", async (t) => {
  const w = await homes(t, { farRoutes: { 'example-router': FAR_ROUTER }, parentRoutes: { 'example-router': PARENT_ROUTER } });
  const holder = parent();
  const ops = remoteOps(machines);
  const { child, routeNote } = await spawnChild(w.client, holder, { kind: 'pi', name: 'routed', host: 'child-box', via: 'example-router', model: 'example-fast' }, undefined, {
    registerRemote: (entry, brief) => ops.register(holder, entry, brief),
    resolveRemoteRoute: (host, request) => ops.route(host, request),
  });

  // 1. The child's machine answered first, and only its name crossed to it.
  assert.equal(w.ssh.remoteCalls()[0]?.argv[0], 'relay-route', 'the route was resolved on the child\'s machine before its record was written');
  const ask = w.ssh.remoteCalls()[0]?.argv ?? [];
  assert.equal(ask[ask.indexOf('--route') + 1], 'example-router');
  assert.equal(ask[ask.indexOf('--machine') + 1], 'child-box');
  assert.ok(!ask.join(' ').includes('example-far-router') && !ask.join(' ').includes('example-parent-router'), `the parent sent a launcher definition: ${ask.join(' ')}`);

  // 2. That machine's launcher ran, with its own tier arguments, on the one
  //    line every routed start types: the tab's variables, then the launcher
  //    through `env`, which no shell function of its name can take (issue #681).
  assert.match(typedLine(w.herdr), new RegExp(`^BELLWETHER_PARENT=${holder.id} BELLWETHER_CHILD=${child.id} .* env (-u \\S+ )*example-far-router --yes --tier example-fast pi `));
  assert.ok(!typedLine(w.herdr).includes('example-parent-router'), 'the parent\'s launcher never ran');
  assert.deepEqual(child.route, { name: 'example-router', tier: 'example-fast' });
  assert.equal(child.host, 'child-box');

  // 3. The record and the reply say which machine's file it came from, and
  //    neither holds the launcher itself.
  const recorded = fs.readFileSync(registryPath(holder.id), 'utf8');
  assert.ok(recorded.includes('"example-router"'), 'the record names the route');
  assert.ok(!recorded.includes('example-far-router') && !recorded.includes('example-parent-router'), 'the record holds no launcher');
  assert.match(routeNote ?? '', /Route example-router is the one machine child-box defines in .*child\/routes\.json/);
});

test("a child spawned on another machine that does not define the route is refused, and the refusal names the routes that machine has", async (t) => {
  // The parent defines example-router. That changes nothing: the child's machine is asked.
  const w = await homes(t, { farRoutes: { 'example-plain': { launcher: ['example-plain'] } }, parentRoutes: { 'example-router': PARENT_ROUTER } });
  const holder = parent();
  const ops = remoteOps(machines);
  await assert.rejects(
    spawnChild(w.client, holder, { kind: 'pi', name: 'routed', host: 'child-box', via: 'example-router', model: 'example-fast' }, undefined, {
      registerRemote: (entry, brief) => ops.register(holder, entry, brief),
      resolveRemoteRoute: (host, request) => ops.route(host, request),
    }),
    {
      message: `routed was not started: route example-router is not defined on machine child-box; its routes are example-plain. Add example-router to ${path.join(w.childUserHome, 'routes.json')} on child-box, or pass via none for a bare start.`,
    },
  );
  assert.equal(w.herdr.requests.filter((request) => request.method === 'tab.create').length, 0, 'no tab was opened');
  assert.deepEqual(readParent(holder.id)?.children, [], 'the record went with the refusal');
  assert.equal(w.ssh.remoteCalls().filter((call) => call.argv[0] === 'relay-register').length, 0, 'nothing was registered there');
});

test("a machine with no routes file refuses the route by naming the file to create, and names no route", async (t) => {
  const w = await homes(t, { parentRoutes: { 'example-router': PARENT_ROUTER } });
  const holder = parent();
  const ops = remoteOps(machines);
  await assert.rejects(
    spawnChild(w.client, holder, { kind: 'pi', name: 'routed', host: 'child-box', via: 'example-router' }, undefined, {
      registerRemote: (entry, brief) => ops.register(holder, entry, brief),
      resolveRemoteRoute: (host, request) => ops.route(host, request),
    }),
    /route example-router is not defined on machine child-box; that machine has no routes file .*child\/routes\.json\. Create it there with a route named example-router/,
  );
  assert.equal(w.herdr.requests.some((request) => request.method === 'tab.create'), false, 'no tab was opened');
  assert.deepEqual(readParent(holder.id)?.children, []);
});

test("a bare child on another machine reads no routes file, so a tier the parent's file names cannot decide a start there", async (t) => {
  // The parent's file makes example-deep a tier of its own route. The child starts bare on its machine,
  // whose file has no such tier, and the parent's file is never consulted.
  const w = await homes(t, { farRoutes: {}, parentRoutes: { 'example-router': { launcher: ['example-parent-router'], tiers: ['example-deep'] } } });
  const holder = parent();
  const ops = remoteOps(machines);
  const { child, routeNote } = await spawnChild(w.client, holder, { kind: 'pi', name: 'bare', host: 'child-box', model: 'example-deep', provider: 'example-provider' }, undefined, {
    registerRemote: (entry, brief) => ops.register(holder, entry, brief),
    resolveRemoteRoute: (host, request) => ops.route(host, request),
  });
  assert.deepEqual(w.ssh.remoteCalls().map((call) => call.argv[0]), ['relay-register'], 'only the registration ran there: no route was named');
  assert.match(typedLine(w.herdr), /^command pi --provider example-provider --model example-deep /);
  assert.equal(child.route, undefined, 'a bare child records no route');
  assert.equal(routeNote, undefined, 'and no routes file is named for it');
});

test('a key file named for a route resolves and is checked on the machine that runs the child', async (t) => {
  // ~ is the parent's home here and the child machine's home there, so only the check made there finds the file.
  const w = await homes(t, { farRoutes: { 'example-router': FAR_ROUTER }, parentRoutes: { 'example-router': PARENT_ROUTER } });
  const key = path.join(w.childUserHome, 'tenant.key');
  fs.writeFileSync(key, 'example-key-value\n', { mode: 0o600 });
  const holder = parent();
  const ops = remoteOps(machines);
  const { child } = await spawnChild(w.client, holder, { kind: 'pi', name: 'keyed', host: 'child-box', via: 'example-router', keyFile: '~/tenant.key' }, undefined, {
    registerRemote: (entry, brief) => ops.register(holder, entry, brief),
    resolveRemoteRoute: (host, request) => ops.route(host, request),
  });
  assert.equal(child.route?.keyFile, key, 'the record keeps the path that machine resolved');
  assert.equal(child.route?.tier, 'example-deep', 'and the route\'s own default tier');
  assert.ok(typedLine(w.herdr).includes(` EXAMPLE_TENANT_KEY="$(cat ${key})" env `), typedLine(w.herdr));
  assert.match(typedLine(w.herdr), / env (-u \S+ )*example-far-router --yes --tier example-deep pi /);
  assert.ok(!typedLine(w.herdr).includes('example-key-value'));
});

test('a route on another machine hands claude one settings document, which that machine writes with the route\'s own (issue #330)', async (t) => {
  // The launcher there supplies a credential through --settings of its own, and
  // the child's file there holds it beside Bellwether's hook: one flag reaches
  // Claude Code, so neither side is dropped.
  const credential = { apiKeyHelper: '/usr/local/bin/example-far-token', modelOverrides: { 'claude-opus-5': 'example-fast[1m]' } };
  const w = await homes(t, { farRoutes: { 'example-router': { ...FAR_ROUTER, harnessArgs: { claude: ['--settings', JSON.stringify(credential)] } } } });
  // The spawning session runs with the same credential, which is what lets it hand the route's to a child (issue #909).
  const own = path.join(process.env['CLAUDE_CONFIG_DIR'] as string, 'settings.json');
  fs.mkdirSync(path.dirname(own), { recursive: true });
  fs.writeFileSync(own, JSON.stringify(credential));
  t.after(() => fs.rmSync(own, { force: true }));
  const holder = parent();
  const ops = remoteOps(machines);
  const { child } = await spawnChild(w.client, holder, { kind: 'claude', name: 'credentialed', host: 'child-box', via: 'example-router', model: 'example-fast' }, undefined, {
    registerRemote: (entry, brief, settings) => ops.register(holder, entry, brief, settings),
    resolveRemoteRoute: (host, request) => ops.route(host, request),
  });

  // 1. The registration there was told what the route hands the harness, and the
  //    document it wrote is the one both sides share.
  const register = w.ssh.remoteCalls().find((call) => call.argv[0] === 'relay-register')?.argv ?? [];
  const sent = register[register.indexOf('--settings') + 1];
  assert.deepEqual(JSON.parse(sent ?? '{}'), { route: 'example-router', values: [JSON.stringify(credential)] }, `the route's documents crossed to that machine: ${sent}`);
  const written = JSON.parse(fs.readFileSync(path.join(w.childHome, 'claude-settings', `${child.id}.json`), 'utf8')) as Record<string, any>;
  assert.equal(written['apiKeyHelper'], '/usr/local/bin/example-far-token', "the route's credential is in the child's file there");
  // That machine writes Bellwether's own part of the document too: the read
  // set, from its own home. The dialog hook is the one part a child there does
  // not get, because the hook reports to the daemon that holds its record.
  assert.equal(written['hooks'], undefined, 'a child on another machine gets no dialog hook');
  assert.deepEqual(written['permissions']?.additionalDirectories, [path.resolve(w.childHome)], 'and so is the read set, from that machine\'s home');

  // 2. Exactly one --settings reaches the harness, and it names that file.
  const line = typedLine(w.herdr);
  assert.equal(line.split('--settings').length - 1, 1, `one --settings reaches Claude Code: ${line}`);
  assert.ok(line.includes(`--settings=${path.join(w.childHome, 'claude-settings', `${child.id}.json`)}`), line);
  assert.ok(!line.includes('example-far-token'), 'the credential is in the file, not on the command line');
});
