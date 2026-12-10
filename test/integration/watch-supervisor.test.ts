// Tier 2: the supervisor runs real plugin processes, the scripted fake in
// test/fixtures/fake-plugin.ts (docs/design/watch-plugins.md, "Life cycle").
// Each case reads what reached the store and what the plugin wrote to its
// trace, so it sees both sides of the pipe.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { watchPidPath, watchStateDir, watchStderrPath } from '../../src/core/paths.ts';
import { store } from '../../src/core/store/index.ts';
import { addWatch, removeWatch } from '../../src/core/watches.ts';
import type { WatchEvent } from '../../src/core/watch-types.ts';
import { processStartTime } from '../../src/daemon/process-keeper.ts';
import { WatchSupervisor, endOrphan } from '../../src/daemon/watch-supervisor.ts';
import { fakePluginCommand, writePlugin, type PluginOverrides } from '../fixtures/fake-plugin.ts';
import { ISOLATION_ROOT } from '../fixtures/isolation.ts';

const OWNER = 'pi-session-supervised';

function setup(overrides: PluginOverrides = {}, name = 'example-fake'): { roots: { packaged: string; local: string }; presets: string; root: string } {
  // Under the preload's root, which goes when the process exits, even after a failure.
  const root = fs.mkdtempSync(path.join(ISOLATION_ROOT, 'supervisor-'));
  const roots = { packaged: path.join(root, 'packaged'), local: path.join(root, 'local') };
  fs.mkdirSync(roots.packaged, { mode: 0o700 });
  fs.mkdirSync(roots.local, { mode: 0o700 });
  writePlugin(roots.local, name, { runnable: true, ...overrides });
  return { roots, presets: path.join(root, 'watches.json'), root };
}

function watch(params: Record<string, unknown>, extra: { plugin?: string; preset?: string; name?: string } = {}): string {
  return addWatch(store(), { name: extra.name ?? `w-${Math.random().toString(36).slice(2, 8)}`, ownerId: OWNER, plugin: extra.plugin ?? 'example-fake', source: 'local', params, since: 'now', ...(extra.preset ? { preset: extra.preset } : {}) }).id;
}

async function waitFor<T>(what: string, read: () => T | undefined | false, ms = 15_000): Promise<T> {
  const until = Date.now() + ms;
  for (;;) {
    const value = read();
    if (value) return value;
    if (Date.now() > until) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

const trace = (watchId: string): string => {
  try {
    return fs.readFileSync(path.join(watchStateDir(watchId), 'trace.log'), 'utf8');
  } catch {
    return '';
  }
};

const items = (...ids: string[]): { id: string; text: string }[] => ids.map((id) => ({ id, text: `body of ${id}` }));
const ids = (watchId: string): string[] => store().watchEvents(OWNER, { watchId }).filter((event) => event.origin === 'plugin').map((event) => event.id);

test('an event is committed with its cursor before its ack, and goes to the owner once', async () => {
  const { roots } = setup();
  const seen: WatchEvent[] = [];
  const supervisor = new WatchSupervisor({ roots, onEvent: (event) => seen.push(event) });
  const id = watch({ items: items('e1', 'e2') });
  try {
    supervisor.start(id);
    await waitFor('two events', () => ids(id).length === 2);
    assert.deepEqual(ids(id), ['e1', 'e2']);
    assert.deepEqual(store().watchCursor(id), { cursor: { n: 1 } });
    assert.match(trace(id), new RegExp(`owner=${OWNER} `), 'init names the owner, for a plugin that tells others who holds a resource');
    await waitFor('the acks in the trace', () => trace(id).includes('ack e2'));
    assert.match(trace(id), /ack e1\nack e2/);
    assert.equal(store().watch(id)?.watchState, 'running');
    assert.deepEqual(seen.filter((event) => event.origin === 'plugin').map((event) => event.id), ['e1', 'e2']);
  } finally {
    await supervisor.stopAll();
  }
});

test('a crash raises a health event, waits, and starts again from the committed cursor, losing and doubling nothing', async () => {
  const { roots } = setup();
  const supervisor = new WatchSupervisor({ roots, backoffStartMs: 50 });
  const id = watch({ items: items('a', 'b', 'c'), crashAfter: 1 });
  try {
    supervisor.start(id);
    await waitFor('all three events', () => ids(id).length === 3);
    assert.deepEqual(ids(id), ['a', 'b', 'c']);
    assert.match(trace(id), /init run=1 cursor=null/);
    assert.match(trace(id), /init run=2 cursor=\{"n":0\}/, 'the second run starts from the cursor the first committed');
    const health = store().watchEvents(OWNER, { watchId: id }).filter((event) => event.kind === 'health');
    assert.match(health[0]?.text ?? '', /exited with code 3 without saying done; the supervisor starts it again in 50 ms/);
    await waitFor('the return to running', () => store().watch(id)?.watchState === 'running');
    assert.equal(store().watch(id)?.pluginRestarts, 1);
  } finally {
    await supervisor.stopAll();
  }
});

test('a plugin past the memory ceiling its manifest sets is ended as a crash, and the others run on', async () => {
  const { roots } = setup({ memoryMb: 64 });
  writePlugin(roots.local, 'example-uncapped', { runnable: true });
  const supervisor = new WatchSupervisor({ roots, backoffStartMs: 60_000, memoryCheckMs: 100 });
  const greedy = watch({ items: items('g1'), allocateMb: 160 });
  const plain = watch({ items: items('p1'), allocateMb: 96 }, { plugin: 'example-uncapped' });
  try {
    supervisor.start(greedy);
    supervisor.start(plain);
    await waitFor('the greedy plugin ended for its memory', () => store().watchEvents(OWNER, { watchId: greedy }).some((event) => event.kind === 'health' && /MiB ceiling/.test(event.text)));
    const health = store().watchEvents(OWNER, { watchId: greedy }).filter((event) => event.kind === 'health');
    assert.match(health.at(-1)?.text ?? '', /used \d+ MiB, over the 64 MiB ceiling its manifest sets; the supervisor starts it again in 60 s/);
    assert.equal(store().watch(greedy)?.watchState, 'degraded');
    assert.equal(supervisor.isRunning(greedy), false);
    await waitFor('the plain plugin allocating', () => trace(plain).includes('allocated 96 MiB'));
    await new Promise((resolve) => setTimeout(resolve, 500));
    assert.equal(supervisor.isRunning(plain), true, 'a plugin whose manifest sets no ceiling has none');
  } finally {
    await supervisor.stopAll();
  }
});

test('a manifest key the daemon does not know raises one warning that names it, and the plugin still runs', async () => {
  const { roots } = setup({ futureKey: true } as PluginOverrides);
  const supervisor = new WatchSupervisor({ roots });
  const id = watch({ items: items('k1') });
  try {
    supervisor.start(id);
    await waitFor('the event', () => ids(id).length === 1);
    const warnings = store().watchEvents(OWNER, { watchId: id }).filter((event) => event.kind === 'health' && /futureKey/.test(event.text));
    assert.equal(warnings.length, 1);
    assert.match(warnings[0]?.text ?? '', /manifest sets futureKey, which this daemon \(Bellwether [0-9.]+\) does not know and ignores; a newer release may use it/);
    assert.equal(store().watch(id)?.watchState, 'running');
  } finally {
    await supervisor.stopAll();
  }
});

test('five exits within ten minutes put a watch in failing, and it keeps retrying', async () => {
  const { roots } = setup();
  const supervisor = new WatchSupervisor({ roots, backoffStartMs: 10, backoffMaxMs: 200 });
  const id = watch({ items: items('x'), crashAfter: 0, crashRuns: [1, 2, 3, 4, 5, 6, 7, 8] });
  try {
    supervisor.start(id);
    await waitFor('failing', () => store().watch(id)?.watchState === 'failing');
    assert.match(store().watch(id)?.watchStateReason ?? '', /five times within ten minutes/);
    await waitFor('a retry after failing', () => /init run=6/.test(trace(id)));
  } finally {
    await supervisor.stopAll();
  }
});

test('a plugin silent for three heartbeat periods stalls, and the supervisor starts it again', async () => {
  const { roots } = setup({ heartbeatSeconds: 1 });
  const supervisor = new WatchSupervisor({ roots, backoffStartMs: 10 });
  const id = watch({ items: items('s1'), silent: true });
  try {
    supervisor.start(id);
    await waitFor('the stall', () => store().watch(id)?.watchState === 'stalled', 10_000);
    await waitFor('the second run', () => /init run=2/.test(trace(id)), 10_000);
    const health = store().watchEvents(OWNER, { watchId: id }).filter((event) => event.kind === 'health');
    assert.ok(health.some((event) => /stalled: no frame for 3 s/.test(event.text)));
  } finally {
    await supervisor.stopAll();
  }
});

test('a flood pauses the plugin at the inbox cap, and reading below half resumes it with nothing lost', async () => {
  const { roots } = setup();
  const supervisor = new WatchSupervisor({ roots });
  const id = watch({ flood: 1_100 });
  try {
    supervisor.start(id);
    await waitFor('the pause', () => store().watch(id)?.watchState === 'paused', 30_000);
    await waitFor('the pause frame', () => trace(id).includes('pause'));
    const atPause = ids(id).length;
    assert.equal(atPause, 1_000, 'the inbox stops at its cap');
    for (const event of store().watchEvents(OWNER, { watchId: id, unread: true }).slice(0, 600)) store().markWatchEventRead(id, event.id);
    supervisor.readSome(id);
    await waitFor('every event', () => ids(id).length === 1_100, 30_000);
    assert.match(trace(id), /resume/);
    assert.equal(new Set(ids(id)).size, 1_100, 'no event twice');
    assert.equal(store().watch(id)?.watchState, 'running');
  } finally {
    await supervisor.stopAll();
  }
});

test('done ends the watch with its last event, and nothing starts it again', async () => {
  const { roots } = setup();
  const supervisor = new WatchSupervisor({ roots, backoffStartMs: 10 });
  const id = watch({ items: items('d1'), done: 'merged' });
  try {
    supervisor.start(id);
    await waitFor('done', () => store().watch(id)?.watchState === 'done');
    await waitFor('the process to end', () => !supervisor.isRunning(id));
    const last = store().watchEvents(OWNER, { watchId: id }).at(-1);
    assert.equal(last?.kind, 'health');
    assert.match(last?.text ?? '', /source ended: merged/);
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.doesNotMatch(trace(id), /run=2/);
  } finally {
    await supervisor.stopAll();
  }
});

test('secrets come from the preset on standard input, never the environment, and leave the log as names', async () => {
  const { roots, presets, root } = setup({ secrets: ['EXAMPLE_TOKEN'] });
  const tokenFile = path.join(root, 'tokens.env');
  fs.writeFileSync(tokenFile, 'EXAMPLE_TOKEN=example-secret-value-1234\n', { mode: 0o600 });
  fs.writeFileSync(presets, JSON.stringify({ presets: { 'example-preset': { plugin: 'example-fake', params: { items: items('p1'), printSecret: true }, secrets: { EXAMPLE_TOKEN: `file:${tokenFile}#EXAMPLE_TOKEN` } } } }), { mode: 0o600 });
  const supervisor = new WatchSupervisor({ roots, presets, env: { ...process.env, EXAMPLE_API_KEY: 'inherited-key', GH_TOKEN: 'inherited-token' } });
  const id = watch({ items: items('p1'), printSecret: true }, { preset: 'example-preset' });
  const bare = watch({ items: items('q1') });
  try {
    supervisor.start(id);
    supervisor.start(bare);
    await waitFor('the event', () => ids(id).length === 1);
    assert.match(trace(id), /secrets=EXAMPLE_TOKEN env=\n/, 'the value arrived in init, and no inherited key is in the environment');
    await waitFor('the log line', () => fs.existsSync(watchStderrPath(id)) && fs.readFileSync(watchStderrPath(id), 'utf8').includes('the secret is'));
    const logged = fs.readFileSync(watchStderrPath(id), 'utf8');
    assert.match(logged, /the secret is \[EXAMPLE_TOKEN\]/);
    assert.ok(!logged.includes('example-secret-value-1234'));
    assert.ok(!JSON.stringify(store().watch(id)).includes('example-secret-value-1234'), 'the record keeps the preset, never the value');
    await waitFor('the waiting bare watch', () => store().watch(bare)?.watchState === 'waiting');
    assert.match(store().watch(bare)?.watchStateReason ?? '', /needs EXAMPLE_TOKEN, which only a preset supplies/);
  } finally {
    await supervisor.stopAll();
  }
});

test('an exclusive plugin runs one watch per machine, and the next starts when it is removed', async () => {
  const { roots } = setup({ exclusive: 'machine' }, 'example-exclusive');
  const supervisor = new WatchSupervisor({ roots });
  const first = watch({ items: items('x1') }, { plugin: 'example-exclusive' });
  const second = watch({ items: items('y1') }, { plugin: 'example-exclusive' });
  try {
    supervisor.start(first);
    await waitFor('the first', () => ids(first).length === 1);
    supervisor.start(second);
    assert.equal(store().watch(second)?.watchState, 'waiting');
    assert.match(store().watch(second)?.watchStateReason ?? '', /holds this machine/);
    await supervisor.forget(first);
    removeWatch(store(), first);
    await waitFor('the second', () => ids(second).length === 1);
  } finally {
    await supervisor.stopAll();
  }
});

test("a call is checked against the tool's schema and answered by the plugin, and a stopped plugin refuses it", async () => {
  const { roots } = setup();
  const supervisor = new WatchSupervisor({ roots });
  const id = watch({ items: items('a1') });
  const caller = { session: 'pi-session-supervised', harness: 'pi' };
  try {
    supervisor.start(id);
    await waitFor('the event', () => ids(id).length === 1);
    assert.deepEqual(await supervisor.call(id, 'echo', { text: 'hello' }, caller), { ok: true, text: 'echo: hello (for pi-session-supervised)' });
    await assert.rejects(supervisor.call(id, 'echo', { text: 'x', extra: 1 }, caller), /args\.extra is not in the plugin's schema/);
    await assert.rejects(supervisor.call(id, 'deploy', {}, caller), /has no tool "deploy"/);
    await supervisor.stop(id);
    await assert.rejects(supervisor.call(id, 'echo', { text: 'x' }, caller), /is not running/);
  } finally {
    await supervisor.stopAll();
  }
});

test('a frame the protocol refuses ends the run as a crash, named in the log and the health event', async () => {
  const { roots } = setup();
  const supervisor = new WatchSupervisor({ roots, backoffStartMs: 5_000 });
  const id = watch({ raw: ['{"type":"exec","command":"rm"}'] });
  try {
    supervisor.start(id);
    await waitFor('the refusal', () => store().watch(id)?.watchState === 'degraded');
    assert.match(store().watch(id)?.watchStateReason ?? '', /refused: a frame of type "exec" is not in plugin\/1/);
    assert.match(fs.readFileSync(watchStderrPath(id), 'utf8'), /refused/);
  } finally {
    await supervisor.stopAll();
  }
});

test('a lines plugin turns each line into an event, and a clean exit ends it when its manifest says so', async () => {
  const { roots } = setup({ protocol: 'lines', doneOnExit: true, tools: {}, linesKind: 'alert', command: ['/bin/sh', '-c', 'printf "first line\\nsecond line\\n"'] }, 'example-lines');
  const supervisor = new WatchSupervisor({ roots });
  const id = watch({}, { plugin: 'example-lines' });
  try {
    supervisor.start(id);
    await waitFor('done', () => store().watch(id)?.watchState === 'done');
    const events = store().watchEvents(OWNER, { watchId: id }).filter((event) => event.origin === 'plugin');
    assert.deepEqual(events.map((event) => `${event.kind}: ${event.text}`), ['alert: first line', 'alert: second line']);
  } finally {
    await supervisor.stopAll();
  }
});

test('a leftover plugin process whose pid, start time and command match is ended, and another pid is left alone', async () => {
  const { roots } = setup();
  const id = watch({ items: items('o1') });
  const [program, ...args] = fakePluginCommand() as [string, ...string[]];
  const leftover = spawn(program, args, { detached: true, stdio: ['pipe', 'ignore', 'ignore'] });
  const pid = leftover.pid as number;
  const exited = new Promise<void>((resolve) => leftover.on('exit', () => resolve()));
  fs.writeFileSync(watchPidPath(id), JSON.stringify({ pid, startTime: processStartTime(pid), command: fakePluginCommand() }), { mode: 0o600 });
  assert.equal(endOrphan(id), true);
  await exited;
  const stranger = spawn('sleep', ['30'], { stdio: 'ignore' });
  fs.writeFileSync(watchPidPath(id), JSON.stringify({ pid: stranger.pid, startTime: processStartTime(stranger.pid as number), command: fakePluginCommand() }), { mode: 0o600 });
  assert.equal(endOrphan(id), false, 'a process with another command is not the plugin');
  assert.equal(stranger.exitCode, null);
  stranger.kill();
  void roots;
});

test('a watch that hears of other machines gets them in init, and a machines frame only when they change', async () => {
  const { roots } = setup();
  let machines = ['example-far'];
  const supervisor = new WatchSupervisor({ roots, machinesFor: (record) => (record.ownerId === OWNER ? machines : undefined) });
  const id = watch({ items: [] });
  try {
    supervisor.start(id);
    await waitFor('the init', () => /init run=1 .*machines=example-far /.test(trace(id)));
    supervisor.tellMachines();
    machines = ['example-beta', 'example-far'];
    supervisor.tellMachines();
    supervisor.tellMachines();
    await waitFor('the machines frame', () => trace(id).includes('machines example-beta,example-far'));
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(trace(id).match(/^machines /gm)?.length, 1, 'the same list goes once');
  } finally {
    await supervisor.stopAll();
  }
});
