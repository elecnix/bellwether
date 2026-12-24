// Tier 1: routes. A route is a launcher wrapper from this machine's routes
// file. These cases cover the arguments a routed child starts with, each
// refusal by its message, the key file kept by path, and the doctor line read
// from the route's own config. Every name here is synthetic.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { describeRoutes, inPlaceLine, launchLine, readRoutes, resolveRoute, resolveRouteOn, routeExplanation, routeLabel, routeLaunch, routeOfArgv, routeSettings, routeSettingsArgs, routesPath, type RoutesFile } from '../../src/core/routes.ts';

const ROUTER = {
  launcher: ['example-router', '--yes'],
  tiers: ['example-deep', 'example-fast'],
  defaultTier: 'example-deep',
  key: { env: 'EXAMPLE_ROUTER_KEY' },
  description: 'Its requests go through the example router, which picks the provider.',
};

function routes(extra: Record<string, unknown> = {}): RoutesFile {
  return { file: '/config/bellwether/routes.json', routes: { 'example-router': ROUTER, ...extra } as RoutesFile['routes'] };
}

function keyFile(t: test.TestContext, contents = 'example-key-value\n'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-key-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'tenant.key');
  fs.writeFileSync(file, contents, { mode: 0o600 });
  return file;
}

test('the routes file is BELLWETHER_ROUTES when set, and ~/.config/bellwether/routes.json otherwise', () => {
  assert.equal(routesPath({ BELLWETHER_ROUTES: '/tmp/r.json' }), '/tmp/r.json');
  assert.equal(routesPath({ XDG_CONFIG_HOME: '/xdg' }), '/xdg/bellwether/routes.json');
  assert.equal(routesPath({}), path.join(os.homedir(), '.config', 'bellwether', 'routes.json'));
});

test('a missing routes file defines no routes, and a broken one is refused by its path', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-routes-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  assert.deepEqual(readRoutes(path.join(dir, 'absent.json')), { file: path.join(dir, 'absent.json'), missing: true, routes: {} });
  const file = path.join(dir, 'routes.json');
  fs.writeFileSync(file, '{"routes":{"example-router":{"launcher":[]}}}');
  assert.throws(() => readRoutes(file), new RegExp(`${file} cannot be used: route example-router needs launcher`));
  fs.writeFileSync(file, '{"routes":{"none":{"launcher":["x"]}}}');
  assert.throws(() => readRoutes(file), /"none" is reserved/);
  fs.writeFileSync(file, JSON.stringify({ routes: { 'example-router': { ...ROUTER, defaultTier: 'example-other' } } }));
  assert.throws(() => readRoutes(file), /defaultTier example-other, which is not one of its tiers/);
  fs.writeFileSync(file, JSON.stringify({ routes: { 'example-router': ROUTER } }));
  assert.deepEqual(readRoutes(file).routes['example-router'], ROUTER);
});

test('via a route starts the launcher, then the default tier, then the harness and its own arguments', () => {
  const resolved = resolveRoute({ name: 'worker', kind: 'claude', via: 'example-router' }, routes());
  assert.deepEqual(resolved, { route: { name: 'example-router', tier: 'example-deep' } });
  const launch = routeLaunch(ROUTER, resolved.route!, 'claude', ['--mcp-config=/m.json', '@/brief.md']);
  assert.deepEqual(launch.argv, ['example-router', '--yes', '--model', 'example-deep', 'claude', '--mcp-config=/m.json', '@/brief.md']);
  assert.deepEqual(launch.envFromFile, {});
});

test('via a route with a tier passes that tier, and the harness gets no model of its own', () => {
  const resolved = resolveRoute({ name: 'worker', kind: 'claude', via: 'example-router', model: 'example-fast' }, routes());
  assert.deepEqual(resolved, { route: { name: 'example-router', tier: 'example-fast' } });
  assert.equal((resolved as { harnessModel?: string }).harnessModel, undefined);
  assert.deepEqual(routeLaunch(ROUTER, resolved.route!, 'claude', ['--resume', 'sess-1']).argv, ['example-router', '--yes', '--model', 'example-fast', 'claude', '--resume', 'sess-1']);
});

test('a route places the tier where its tierArgs say, and pi runs behind it the same way', () => {
  const config = { launcher: ['example-wrap'], tierArgs: ['--tier={tier}'] };
  const resolved = resolveRoute({ name: 'worker', kind: 'pi', via: 'example-wrap', model: 'example-any' }, routes({ 'example-wrap': config }));
  assert.deepEqual(routeLaunch(config, resolved.route!, 'pi', ['--session', '/s.jsonl']).argv, ['example-wrap', '--tier=example-any', 'pi', '--session', '/s.jsonl']);
});

test('bare, the harness gets the model, and no launcher', () => {
  assert.deepEqual(resolveRoute({ name: 'worker', kind: 'claude', model: 'haiku' }, routes()), { harnessModel: 'haiku' });
  assert.deepEqual(resolveRoute({ name: 'worker', kind: 'claude', via: 'none', model: 'haiku' }, routes()), { harnessModel: 'haiku' });
  assert.deepEqual(resolveRoute({ name: 'worker', kind: 'claude' }, routes()), {});
});

test('a tier passed without via is refused, and the refusal names the route to add', () => {
  assert.throws(() => resolveRoute({ name: 'worker', kind: 'claude', model: 'example-fast' }, routes()), {
    message: 'worker was not started: model example-fast is a tier of route example-router, not a model claude knows. Add via example-router.',
  });
  assert.throws(() => resolveRoute({ name: 'worker', kind: 'claude', via: 'none', model: 'example-fast' }, routes()), /via none starts claude bare, which does not know that tier\. Pass via example-router, or drop via none\./);
});

test('via a route with a model that is not one of its tiers is refused, and says to drop model or via', () => {
  assert.throws(() => resolveRoute({ name: 'worker', kind: 'claude', via: 'example-router', model: 'haiku' }, routes()), {
    message: 'worker was not started: model haiku is not a tier of route example-router, which takes example-deep, example-fast. Drop model to run on its default tier example-deep, or drop via to run haiku bare.',
  });
});

test('a key file that does not exist, or is empty, is refused by its path', (t) => {
  const missing = path.join(os.tmpdir(), 'bw-no-such-key', 'tenant.key');
  assert.throws(() => resolveRoute({ name: 'worker', kind: 'claude', via: 'example-router', keyFile: missing }, routes()), {
    message: `worker was not started: key_file ${missing} does not exist. Pass the path of a file that holds the key, or drop key_file.`,
  });
  const empty = keyFile(t, '');
  assert.throws(() => resolveRoute({ name: 'worker', kind: 'claude', via: 'example-router', keyFile: empty }, routes()), {
    message: `worker was not started: key_file ${empty} is empty. Put the key in it, or drop key_file.`,
  });
});

test('a key file needs via, and a route that declares a key', (t) => {
  const file = keyFile(t);
  assert.throws(() => resolveRoute({ name: 'worker', kind: 'claude', keyFile: file }, routes()), /key_file needs via, a route whose launcher takes a key/);
  assert.throws(() => resolveRoute({ name: 'worker', kind: 'claude', via: 'example-plain', keyFile: file }, routes({ 'example-plain': { launcher: ['example-plain'] } })), /route example-plain declares no key, so it cannot take key_file/);
});

test('an unknown route names the routes the file does define', () => {
  assert.throws(() => resolveRoute({ name: 'worker', kind: 'claude', via: 'example-other' }, routes()), {
    message: 'worker was not started: via example-other names no route in /config/bellwether/routes.json. Routes defined there: example-router. Pass one of them, add example-other to that file, or pass via none for a bare start.',
  });
});

test('a route asked for with no routes file, or with a file that defines none, says which and what to do', () => {
  assert.throws(() => resolveRoute({ name: 'worker', kind: 'claude', via: 'example-router' }, { file: '/r.json', missing: true, routes: {} }), {
    message: 'worker was not started: via example-router names a route, and the routes file /r.json does not exist. Create it with a route named example-router (docs/routes.md gives the fields), or pass via none for a bare start.',
  });
  assert.throws(() => resolveRoute({ name: 'worker', kind: 'claude', via: 'example-router' }, { file: '/r.json', routes: {} }), {
    message: 'worker was not started: via example-router names a route, and the routes file /r.json defines none. Add a route named example-router there, or pass via none for a bare start.',
  });
  assert.deepEqual(describeRoutes(() => ({ file: '/r.json', missing: true, routes: {} }), []), ['info  routes: /r.json does not exist, so every child starts bare']);
});

test('a route is refused for a harness it does not run', () => {
  assert.throws(() => resolveRoute({ name: 'worker', kind: 'cline', via: 'example-router' }, routes()), /route example-router runs claude, pi, codex, not cline/);
});

test('a route on another machine is refused in that machine\'s words, naming the routes it does define', () => {
  assert.throws(
    () => resolveRoute({ name: 'worker', kind: 'claude', via: 'example-router', machine: 'example-box' }, { file: '/home/op/.config/bellwether/routes.json', routes: { 'example-plain': { launcher: ['example-plain'] } } }),
    { message: 'worker was not started: route example-router is not defined on machine example-box; its routes are example-plain. Add example-router to /home/op/.config/bellwether/routes.json on example-box, or pass via none for a bare start.' },
  );
  assert.throws(
    () => resolveRoute({ name: 'worker', kind: 'claude', via: 'example-router', machine: 'example-box' }, { file: '/home/op/.config/bellwether/routes.json', missing: true, routes: {} }),
    { message: 'worker was not started: route example-router is not defined on machine example-box; that machine has no routes file /home/op/.config/bellwether/routes.json. Create it there with a route named example-router (docs/routes.md gives the fields), or pass via none for a bare start.' },
  );
});

test('a route resolves on the machine the child runs on, and a machine with no such route is asked, not assumed', async () => {
  // This machine's file has no say in a child that runs elsewhere: the name travels, and that machine answers.
  const asked: { machine: string; via?: string; model?: string }[] = [];
  const placed = await resolveRouteOn('example-box', { name: 'worker', kind: 'claude', via: 'example-router', model: 'example-fast' }, async (machine, request) => {
    asked.push({ machine, ...(request.via ? { via: request.via } : {}), ...(request.model ? { model: request.model } : {}) });
    return { route: { name: 'example-router', tier: 'example-fast' }, config: ROUTER, machine, file: '/home/op/.config/bellwether/routes.json', names: ['example-router'] };
  });
  assert.deepEqual(asked, [{ machine: 'example-box', via: 'example-router', model: 'example-fast' }]);
  assert.deepEqual(placed.route, { name: 'example-router', tier: 'example-fast' });
  assert.equal(placed.config?.launcher.join(' '), 'example-router --yes');
  assert.equal(placed.machine, 'example-box');
  assert.equal(placed.file, '/home/op/.config/bellwether/routes.json');
  // The refusal is that machine's, and it names the routes it does have.
  await assert.rejects(
    resolveRouteOn('example-box', { name: 'worker', kind: 'claude', via: 'missing-there' }, async () => {
      throw new Error('worker was not started: route missing-there is not defined on machine example-box; its routes are example-plain.');
    }),
    /route missing-there is not defined on machine example-box; its routes are example-plain/,
  );
  // With no connection to ask, the refusal says so rather than reading this machine's file.
  await assert.rejects(resolveRouteOn('example-box', { name: 'worker', kind: 'claude', via: 'example-router' }), /resolves on machine example-box, where worker will run, and this session holds no connection to that machine/);
});

test('a bare child on another machine reads no routes file, so a tier named here cannot decide a start there', async () => {
  // example-deep is a tier of this machine's route example-router, and a child that runs elsewhere starts bare anyway.
  const placed = await resolveRouteOn('example-box', { name: 'worker', kind: 'pi', model: 'example-deep' }, async () => {
    throw new Error('a bare start asks no machine for a route');
  });
  assert.deepEqual(placed, { harnessModel: 'example-deep', machine: 'example-box', file: '', names: [] });
  assert.deepEqual(await resolveRouteOn('example-box', { name: 'worker', kind: 'pi', via: 'none', model: 'example-deep' }), { harnessModel: 'example-deep', machine: 'example-box', file: '', names: [] });
  // key_file still needs a route, and that refusal never needed a file.
  await assert.rejects(resolveRouteOn('example-box', { name: 'worker', kind: 'pi', keyFile: '/k' }), /key_file needs via, a route whose launcher takes a key/);
});

test('a key reaches the launcher from its file when the line runs, and the line never holds the key', (t) => {
  const file = keyFile(t, 'example-secret-value');
  const resolved = resolveRoute({ name: 'worker', kind: 'claude', via: 'example-router', keyFile: file }, routes());
  assert.deepEqual(resolved.route, { name: 'example-router', tier: 'example-deep', keyFile: file });
  const launch = routeLaunch(ROUTER, resolved.route!, 'claude', ['@/brief.md']);
  assert.deepEqual(launch.envFromFile, { EXAMPLE_ROUTER_KEY: file });
  const line = launchLine(launch);
  assert.equal(line, `EXAMPLE_ROUTER_KEY="$(cat ${file})" example-router --yes --model example-deep claude @/brief.md`);
  assert.doesNotMatch(line, /example-secret-value/);
  assert.doesNotMatch(JSON.stringify(resolved), /example-secret-value/);
});

test('a start that keeps a pane changes into the child\'s directory and clears what an earlier child left', (t) => {
  const file = keyFile(t, 'example-secret-value');
  const resolved = resolveRoute({ name: 'worker', kind: 'claude', via: 'example-router', keyFile: file }, routes());
  const launch = routeLaunch(ROUTER, resolved.route!, 'claude', ['--resume', 'example-session']);
  const line = inPlaceLine(launch, {
    cwd: '/work/example repo',
    env: { BELLWETHER_CHILD: 'child-worker', BELLWETHER_CHILD_NAME: "worker's" },
    unset: ['BELLWETHER_ROUTE', 'BELLWETHER_PI_EXTENSION'],
  });
  assert.equal(
    line,
    `cd '/work/example repo' && BELLWETHER_CHILD=child-worker BELLWETHER_CHILD_NAME='worker'\\''s' EXAMPLE_ROUTER_KEY="$(cat ${file})" env -u BELLWETHER_ROUTE -u BELLWETHER_PI_EXTENSION example-router --yes --model example-deep claude --resume example-session`,
  );
  assert.doesNotMatch(line, /example-secret-value/, 'a key never reaches the line');
});

test('a start that keeps a pane without a directory stays where the shell is', () => {
  const line = inPlaceLine({ envFromFile: {}, argv: ['claude', '--resume', 'example-session'] }, { env: {}, unset: ['BELLWETHER_ROUTE'] });
  assert.equal(line, 'env -u BELLWETHER_ROUTE claude --resume example-session');
});

test('a route whose key is a flag passes the file path with it', (t) => {
  const file = keyFile(t);
  const config = { launcher: ['example-wrap'], key: { flag: '--key-file' } };
  const resolved = resolveRoute({ name: 'worker', kind: 'claude', via: 'example-wrap', keyFile: file }, routes({ 'example-wrap': config }));
  assert.deepEqual(routeLaunch(config, resolved.route!, 'claude', []).argv, ['example-wrap', '--key-file', file, 'claude']);
});

test('a route adds its own arguments for a harness right after the harness name', () => {
  const config = { launcher: ['example-wrap'], harnessArgs: { claude: ['--example-flag=one'] } };
  const resolved = resolveRoute({ name: 'worker', kind: 'claude', via: 'example-wrap' }, routes({ 'example-wrap': config }));
  assert.deepEqual(routeLaunch(config, resolved.route!, 'claude', ['@/b.md']).argv, ['example-wrap', 'claude', '--example-flag=one', '@/b.md']);
  assert.deepEqual(routeLaunch(config, resolved.route!, 'pi', ['@/b.md']).argv, ['example-wrap', 'pi', '@/b.md']);
});

test('a route hands a harness its --settings as arguments that stay, and the documents fold into the child\'s own file', () => {
  const route = { name: 'example-router', tier: 'example-deep' };
  const inline = '{"apiKeyHelper":"/usr/local/bin/example-token"}';
  const withFlags = { ...ROUTER, harnessArgs: { claude: ['--settings', inline, '--dangerously-load-development-channels=server:example-one', '--settings=/etc/example/filed.json'] } };
  // Both spellings are documents, and neither stays on the launch line: one
  // --settings reaches the harness, the child's own (issue #330).
  assert.deepEqual(routeSettingsArgs(withFlags, 'claude'), { documents: [inline, '/etc/example/filed.json'], args: ['--dangerously-load-development-channels=server:example-one'] });
  assert.deepEqual(routeLaunch(withFlags, route, 'claude', ['--settings=/home/op/.bellwether/claude-settings/c.json']).argv, [
    'example-router', '--yes', '--model', 'example-deep', 'claude',
    '--dangerously-load-development-channels=server:example-one',
    '--settings=/home/op/.bellwether/claude-settings/c.json',
  ]);
  assert.deepEqual(routeSettings(withFlags, route, 'claude'), { route: 'example-router', values: [inline, '/etc/example/filed.json'] });
  // A route that hands none asks for nothing, and a bare child has no route at all.
  assert.deepEqual(routeSettingsArgs(ROUTER, 'claude'), { documents: [], args: [] });
  assert.equal(routeSettings(ROUTER, route, 'claude'), undefined);
  assert.equal(routeSettings(undefined, undefined, 'claude'), undefined);
  // Another kind's flags are its own: one harness's document never moves to another.
  assert.deepEqual(routeSettingsArgs(withFlags, 'pi'), { documents: [], args: [] });
  // Arguments after -- are positional, so a --settings there is part of a prompt and stays.
  const positional = { ...ROUTER, harnessArgs: { codex: ['--', '--settings=not-a-document'] } };
  assert.deepEqual(routeSettingsArgs(positional, 'codex'), { documents: [], args: ['--', '--settings=not-a-document'] });
});

test('a route that names --settings for a harness with no settings document is refused before anything is written', () => {
  const router = { ...ROUTER, harnessArgs: { pi: ['--settings', '{"apiKeyHelper":"/x"}'] } };
  assert.throws(() => resolveRoute({ name: 'worker', kind: 'pi', via: 'example-router' }, routes({ 'example-router': router })), {
    message: 'worker was not started: route example-router hands pi a --settings, and a pi child\'s launch takes no settings document to fold it into. Drop it from harnessArgs for pi in /config/bellwether/routes.json.',
  });
});

test('a harnessArgs --settings with no value is refused by name when the file is read', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-routes-settings-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'routes.json');
  fs.writeFileSync(file, JSON.stringify({ routes: { 'example-router': { ...ROUTER, harnessArgs: { claude: ['--settings'] } } } }));
  assert.throws(() => readRoutes(file), /route example-router names --settings at the end of harnessArgs for claude, so the flag has no value/);
});

test('the launch line quotes each word for the shell', () => {
  assert.equal(launchLine({ envFromFile: { EXAMPLE_KEY: "/a b/it's" }, argv: ['example-router', '@"/x y.md"'] }), `EXAMPLE_KEY="$(cat '/a b/it'\\''s')" example-router '@"/x y.md"'`);
});

test('agent_list shows the route in one short column', () => {
  assert.equal(routeLabel(undefined), 'bare');
  assert.equal(routeLabel({ name: 'example-router', tier: 'example-fast' }), 'example-router:example-fast');
  assert.equal(routeLabel({ name: 'example-router', tier: 'example-fast', keyFile: '/k' }), 'example-router:example-fast (key file)');
});


test('a running command line names the route it starts with, and the tier its arguments name', () => {
  const withTier = routes({ 'example-router': { ...ROUTER, tierArgs: ['--model', '{tier}'] } });
  assert.deepEqual(routeOfArgv(['example-router', '--yes', '--model', 'example-fast', 'claude', '--resume', 'abc'], withTier), { name: 'example-router', tier: 'example-fast' });
  assert.deepEqual(routeOfArgv(['example-router', '--yes', 'claude'], withTier), { name: 'example-router' }, 'a line with no tier names the route alone');
  assert.equal(routeOfArgv(['claude', '--resume', 'abc'], withTier), undefined, 'a bare line names no route');
  assert.equal(routeOfArgv(['example-router', '--no', 'claude'], withTier), undefined, 'one word of the launcher is not the launcher');
  // The tier argument may be glued, as tierArgs writes it.
  const glued = routes({ 'example-router': { ...ROUTER, tierArgs: ['--model={tier}'] } });
  assert.deepEqual(routeOfArgv(['example-router', '--yes', '--model=example-deep', 'claude'], glued), { name: 'example-router', tier: 'example-deep' });
  // A tier the file no longer lists is still the tier the pane runs; the route name is what the record needs.
  assert.deepEqual(routeOfArgv(['example-router', '--yes', '--model', 'example-gone', 'claude'], withTier), { name: 'example-router', tier: 'example-gone' });
});

test('doctor explains each route from its own config, and names the children on it', () => {
  assert.equal(
    routeExplanation('example-router', ROUTER),
    'a child on route example-router runs under `example-router --yes`, on tier example-deep unless the spawn names one of example-deep, example-fast, and a key file reaches it as EXAMPLE_ROUTER_KEY, where a bare child runs the harness directly. Its requests go through the example router, which picks the provider.',
  );
  const lines = describeRoutes(() => routes(), [{ name: 'a' }, { name: 'b', route: { name: 'example-router' } }, { name: 'c', route: { name: 'example-gone' } }]);
  assert.equal(lines[0], 'ok    routes: /config/bellwether/routes.json defines example-router');
  assert.match(lines[1] ?? '', /^info {2}route example-router \(b\): a child on route example-router runs under/);
  assert.match(lines[2] ?? '', /^fail {2}route example-gone \(c\): route example-gone is not defined in this machine's routes file/);
  assert.deepEqual(describeRoutes(() => ({ file: '/r.json', routes: {} }), []), ['info  routes: /r.json defines none, so every child starts bare']);
  assert.match(describeRoutes(() => { throw new Error('broken'); }, [])[0] ?? '', /^fail {2}routes: broken/);
});

test('a resume on another machine resolves the route there, and keeps its tier and key file without being asked again', async () => {
  const { nextLaunchFor } = await import('../../src/core/spawn.ts');
  const asked: Record<string, unknown>[] = [];
  const launch = await nextLaunchFor('example-box', { name: 'worker', kind: 'claude', route: { name: 'example-router', tier: 'example-fast', keyFile: '/home/op/keys/tenant.key' }, model: undefined, bareModel: undefined }, {}, 'resumed', async (machine, request) => {
    asked.push({ machine, ...request });
    return { route: { name: 'example-router', tier: 'example-fast', keyFile: '/home/op/keys/tenant.key' }, config: ROUTER, machine, file: '/home/op/.config/bellwether/routes.json', names: ['example-router'] };
  });
  // A resume that names no route keeps the child's, and that machine answers with its own definition.
  assert.deepEqual(asked, [{ machine: 'example-box', name: 'worker', kind: 'claude', via: 'example-router', model: 'example-fast', keyFile: '/home/op/keys/tenant.key', verb: 'resumed' }]);
  assert.deepEqual(launch.route, { name: 'example-router', tier: 'example-fast', keyFile: '/home/op/keys/tenant.key' });
  assert.deepEqual(launch.config, ROUTER);
  assert.deepEqual(launch.from, { machine: 'example-box', file: '/home/op/.config/bellwether/routes.json' });
  // `via none` leaves the route, and a pi child needs its pair named, as it does on this machine.
  await assert.rejects(
    nextLaunchFor('example-box', { name: 'worker', kind: 'pi', route: { name: 'example-router', tier: 'example-fast' }, model: undefined, bareModel: undefined }, { via: 'none' }, 'resumed', async () => {
      throw new Error('a bare start asks no machine for a route');
    }),
    /it ran on route example-router, and its pi session names that route's provider, which a bare pi cannot reach/,
  );
});

test('doctor does not fail a route for a child on another machine, whose route that machine defines', () => {
  const lines = describeRoutes(() => routes(), [
    { name: 'here', route: { name: 'example-router' } },
    { name: 'there', host: 'hawthorne', route: { name: 'example-router', tier: 'example-fast' } },
    { name: 'elsewhere', host: 'hawthorne', route: { name: 'example-only-there' } },
  ]);
  assert.match(lines.join('\n'), /info {2}route example-router \(here\): a child on route example-router runs under `example-router --yes`.*there \(on machine hawthorne\) also runs on it/);
  assert.match(lines.join('\n'), /info {2}route example-only-there: elsewhere \(on machine hawthorne\) runs on it on another machine, and that machine's own routes file answers for the route\./);
  assert.ok(!lines.some((line) => line.startsWith('fail')), lines.join('\n'));
  // A child here on a route this file dropped still fails, because a restart here could not start it again.
  assert.match(describeRoutes(() => routes(), [{ name: 'gone', route: { name: 'example-gone' } }]).join('\n'), /fail {2}route example-gone \(gone\):/);
});
