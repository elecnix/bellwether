// Tier 2: a child on a route gets its launcher's environment, whichever path
// starts it (issue #681). The fake herdr answers as usual, and beside it every
// line a start types runs in a real bash, with the variables of the tab
// the spawn opened. On that shell's path, `example-router` exports a variable
// and runs the harness, and a stub `claude` writes the environment it got to
// a file the case reads. The shell also defines a function of the launcher's
// name, as a person's startup files can, which runs the harness without the
// launcher. A line that names the launcher bare runs that function; a line
// that runs it through `env` takes it from the path.
//
// The other cases show that a spawn, a restart and a resume type one line for
// one record, and that a start on a route refuses a model, a provider or an
// address in the harness's own arguments, which would reach the harness
// behind the launcher.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { HerdrClient } from '../../src/core/herdr-client.ts';
import { emptyParent, readParent, saveParent } from '../../src/core/registry.ts';
import { hostName } from '../../src/core/spawn.ts';
import { Watcher } from '../../src/core/watcher.ts';
import type { ChildRecord } from '../../src/core/types.ts';
import type { RestartHooks } from '../../src/core/restart.ts';
import { runBellwetherTool, type ToolContext } from '../../src/integrations/tools.ts';
import { startFakeHerdr, type RecordedRequest } from '../fixtures/fake-herdr.ts';
import { fakeWorld, type FakePane, type FakeWorld } from '../fixtures/fake-world.ts';
import { isolate } from '../fixtures/isolated.ts';

const run = promisify(execFile);

/** The variable the route's launcher exports, which only a harness behind it sees. */
const GATEWAY_VARIABLE = 'EXAMPLE_ROUTER_GATEWAY';
const GATEWAY = 'https://gateway.example.invalid';

const ROUTES = {
  routes: {
    'example-router': {
      launcher: ['example-router', '--yes'],
      tiers: ['example-deep', 'example-fast'],
      defaultTier: 'example-deep',
      key: { env: 'EXAMPLE_ROUTER_KEY' },
    },
  },
};

/** The launcher: it exports its variable, drops its own arguments and runs the harness. */
const LAUNCHER = `#!/bin/sh
${GATEWAY_VARIABLE}=${GATEWAY}
export ${GATEWAY_VARIABLE}
while [ "$#" -gt 0 ] && [ "$1" != claude ]; do shift; done
exec "$@"
`;

/** The harness: it writes the environment it got, one file per start. */
const HARNESS = `#!/bin/sh
env > "$(mktemp "$EXAMPLE_ENV_OUT/start.XXXXXX")"
`;

/** A function of the launcher's name in the shell's startup, which runs the harness without the launcher. */
const STARTUP = `example-router() { while [ "$#" -gt 0 ] && [ "$1" != claude ]; do shift; done; command "$@"; }`;

interface Rig {
  world: FakeWorld;
  root: string;
  work: string;
  keyFile: string;
  parentId: string;
  tool: (name: string, args: Record<string, unknown>) => Promise<string>;
  /** The environment of each harness the shell started since the last call, oldest first. */
  started: () => Promise<Record<string, string>[]>;
}

async function rig(t: test.TestContext, name: string): Promise<Rig> {
  const { root } = isolate(t, 'bellwether-route-env-');
  const before = process.env['BELLWETHER_ROUTES'];
  const routesFile = path.join(root, 'routes.json');
  fs.writeFileSync(routesFile, JSON.stringify(ROUTES));
  process.env['BELLWETHER_ROUTES'] = routesFile;
  t.after(() => {
    if (before === undefined) delete process.env['BELLWETHER_ROUTES'];
    else process.env['BELLWETHER_ROUTES'] = before;
  });
  const keyFile = path.join(root, 'tenant.key');
  fs.writeFileSync(keyFile, 'example-tenant-key-value\n', { mode: 0o600 });
  const bin = path.join(root, 'bin');
  const out = path.join(root, 'started');
  const work = path.join(root, 'work');
  for (const dir of [bin, out, work]) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(bin, 'example-router'), LAUNCHER, { mode: 0o755 });
  fs.writeFileSync(path.join(bin, 'claude'), HARNESS, { mode: 0o755 });

  const world = fakeWorld('w1');
  // The fake world reads the same function into the lines it is typed.
  world.launcherFunctions.add('example-router');
  const tabEnv = new Map<string, Record<string, string>>();
  const runs: Promise<unknown>[] = [];
  const shell = (pane: FakePane, line: string): void => {
    const env = { PATH: `${bin}:/usr/bin:/bin`, HOME: root, EXAMPLE_ENV_OUT: out, ...(tabEnv.get(pane.pane_id) ?? {}) };
    runs.push(run('/bin/bash', ['-c', `${STARTUP}\n${line}`], { env, cwd: work }));
  };
  const respond = (request: RecordedRequest): ReturnType<FakeWorld['respond']> => {
    const answer = world.respond(request);
    if (request.method === 'tab.create' && answer && 'result' in answer) {
      const paneId = (answer.result as { root_pane?: { pane_id?: string } }).root_pane?.pane_id;
      if (paneId) tabEnv.set(paneId, (request.params['env'] ?? {}) as Record<string, string>);
    }
    if (request.method === 'pane.send_input') {
      const pane = world.panes.get(String(request.params['pane_id']));
      const text = request.params['text'];
      // A line the world took as a harness start is one the pane's shell ran.
      if (pane && typeof text === 'string' && pane.typed === text) shell(pane, text);
    }
    return answer;
  };
  const fake = await startFakeHerdr({ respond });
  world.emit = (frame) => fake.send(frame);
  t.after(() => fake.stop());
  const client = new HerdrClient({ socketPath: fake.socketPath });
  const parentId = saveParent(emptyParent('claude-code', name, work, { workspaceId: 'w1', host: hostName() })).id;
  const watcher = new Watcher({ client, parentId, onEntries: () => {} });
  const jobs = new Map<string, Promise<void>>();
  const hooks: RestartHooks = {
    defer: (key, job) => {
      if (!jobs.has(key)) jobs.set(key, job());
    },
    waitTimeoutMs: 300,
    deferTimeoutMs: 2_000,
    startupTimeoutMs: 3_000,
    redrawMs: 10,
  };
  const ctx: ToolContext = { client, clientFor: async () => client, parentId, watcher, restart: hooks };
  const started = async (): Promise<Record<string, string>[]> => {
    await Promise.all(runs.splice(0));
    const files = fs.readdirSync(out).map((file) => path.join(out, file));
    files.sort((a, b) => fs.statSync(a).mtimeMs - fs.statSync(b).mtimeMs);
    const envs = files.map((file) => Object.fromEntries(fs.readFileSync(file, 'utf8').split('\n').filter((line) => line.includes('=')).map((line) => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)])));
    for (const file of files) fs.rmSync(file);
    return envs;
  };
  return { world, root, work, keyFile, parentId, started, tool: (tool, args) => runBellwetherTool(ctx, tool, args) };
}

function child(r: Rig, name: string): ChildRecord | undefined {
  return readParent(r.parentId)?.children.find((entry) => entry.name === name);
}

test("a routed child gets the launcher's environment after a spawn, a restart and a resume, whatever function the shell defines (issue #681)", async (t) => {
  const r = await rig(t, 'route-env');

  await r.tool('agent_spawn', { kind: 'claude', name: 'routed', cwd: r.work, via: 'example-router', key_file: r.keyFile });
  const spawned = await r.started();
  assert.equal(spawned.length, 1, 'the spawn started the harness once');
  assert.equal(spawned[0]?.[GATEWAY_VARIABLE], GATEWAY, "the spawn's harness runs behind the launcher, with its environment");
  assert.equal(spawned[0]?.['BELLWETHER_ROUTE'], 'example-router', "and with the tab's own variables");

  await r.tool('agent_restart', { target: 'routed' });
  const restarted = await r.started();
  assert.equal(restarted.length, 1, 'the restart started the harness once');
  assert.equal(restarted[0]?.[GATEWAY_VARIABLE], GATEWAY, "the restart's harness runs behind the launcher");

  const record = child(r, 'routed');
  assert.ok(record?.paneId);
  r.world.panes.delete(record.paneId);
  await r.tool('agent_spawn', { resume: 'routed', prompt: 'Carry on.' });
  const resumed = await r.started();
  assert.equal(resumed.length, 1, 'the resume started the harness once');
  assert.equal(resumed[0]?.[GATEWAY_VARIABLE], GATEWAY, "the resume's harness runs behind the launcher");
});

/** A typed line with the resume flag a resume and a restart add taken out, which a spawn's line lacks. */
function withoutResume(line: string): string {
  return line.replace(/ --resume \S+/, '');
}

test('a spawn, a restart and a resume in a new tab type one routed line for one record (issue #681)', async (t) => {
  const r = await rig(t, 'route-one-line');
  await r.tool('agent_spawn', { kind: 'claude', name: 'same', cwd: r.work, via: 'example-router', key_file: r.keyFile });
  await r.started();
  const first = child(r, 'same');
  assert.ok(first?.paneId);
  const spawned = r.world.panes.get(first.paneId)?.typed;
  assert.ok(spawned, 'the spawn typed a line');
  assert.match(spawned, new RegExp(`^cd ${r.work.replaceAll('/', '\\/')} && BELLWETHER_PARENT=\\S+ .* EXAMPLE_ROUTER_KEY="\\$\\(cat \\S+\\)" env (-u \\S+ )*example-router --yes --model example-deep claude `), 'the line runs the launcher through env, with the tab\'s variables named');

  await r.tool('agent_restart', { target: 'same' });
  await r.started();
  const after = child(r, 'same');
  assert.ok(after?.paneId);
  const restarted = r.world.panes.get(after.paneId)?.typed;
  assert.equal(restarted && withoutResume(restarted), spawned, 'the restart typed the same line');

  r.world.panes.delete(after.paneId);
  await r.tool('agent_spawn', { resume: 'same', prompt: 'Carry on.' });
  await r.started();
  const again = child(r, 'same');
  assert.ok(again?.paneId && again.paneId !== after.paneId);
  const resumed = r.world.panes.get(again.paneId)?.typed;
  assert.equal(resumed && withoutResume(resumed), spawned, 'the resume in a new tab typed the same line');
});

test("a routed spawn and resume refuse a model in the harness's own arguments, which would reach the harness behind the launcher (issue #681)", async (t) => {
  const r = await rig(t, 'route-args-model');
  for (const args of [['--model', 'example-fast'], ['--model=example-fast']]) {
    await assert.rejects(
      r.tool('agent_spawn', { kind: 'claude', name: 'modelled', cwd: r.work, via: 'example-router', args }),
      /modelled was not started: on route example-router the tier picks the model, and args names one for claude itself \(`--model( |=)example-fast`\), which would reach claude behind the launcher/,
    );
    assert.equal(child(r, 'modelled'), undefined);
  }
  await r.tool('agent_spawn', { kind: 'claude', name: 'kept', cwd: r.work, via: 'example-router' });
  await r.started();
  const record = child(r, 'kept');
  assert.ok(record?.paneId);
  r.world.panes.delete(record.paneId);
  await assert.rejects(r.tool('agent_spawn', { resume: 'kept', prompt: 'Carry on.', args: ['--model', 'example-fast'] }), /kept was not resumed: on route example-router the tier picks the model/);
  assert.equal(child(r, 'kept')?.paneId, record.paneId, 'the refused resume left the record as it was');
  await assert.rejects(
    r.tool('agent_spawn', { kind: 'claude', name: 'addressed', cwd: r.work, via: 'example-router', args: ['--base-url=https://elsewhere.example.invalid'] }),
    /addressed was not started: on route example-router the launcher supplies the provider and its address, and args names one for claude itself \(`--base-url=https:\/\/elsewhere.example.invalid`\)/,
  );
  // Arguments after `--` are positional, and the launcher never reads them as its own.
  await r.tool('agent_spawn', { kind: 'claude', name: 'positional', cwd: r.work, via: 'example-router', args: ['--', '--model', 'example-fast'] });
  await r.started();
  assert.ok(child(r, 'positional'));
});
