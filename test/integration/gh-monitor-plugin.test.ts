// Tier 2: the supervisor runs the packaged gh-monitor plugin against a fake gh
// (test/fixtures/fake-gh.ts). Each case reads the events the store holds, the
// arguments gh received and the plugin's spool, never the network.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { watchStateDir } from '../../src/core/paths.ts';
import { store } from '../../src/core/store/index.ts';
import { addWatch } from '../../src/core/watches.ts';
import { WatchSupervisor } from '../../src/daemon/watch-supervisor.ts';
import { fakeGhCalls, ghLine, writeFakeGh, type FakeGhRun } from '../fixtures/fake-gh.ts';
import { ISOLATION_ROOT } from '../fixtures/isolation.ts';

const OWNER = 'pi-session-gh-monitor';
const PACKAGED = path.resolve(import.meta.dirname, '../../plugins');

function world(runs: FakeGhRun[]): { home: string; supervisor: WatchSupervisor } {
  const root = fs.mkdtempSync(path.join(ISOLATION_ROOT, 'gh-monitor-'));
  const home = path.join(root, 'home');
  const bin = path.join(root, 'bin');
  fs.mkdirSync(home, { mode: 0o700 });
  writeFakeGh(bin, home, runs);
  const local = path.join(root, 'local');
  fs.mkdirSync(local, { mode: 0o700 });
  const env = { PATH: `${bin}${path.delimiter}${path.dirname(process.execPath)}${path.delimiter}/usr/bin:/bin`, HOME: home, LANG: 'C.UTF-8', TMPDIR: root };
  return { home, supervisor: new WatchSupervisor({ roots: { packaged: PACKAGED, local }, env, backoffStartMs: 50 }) };
}

function watch(params: Record<string, unknown>, since = 'now'): string {
  return addWatch(store(), { name: `gh-${Math.random().toString(36).slice(2, 8)}`, ownerId: OWNER, plugin: 'gh-monitor', source: 'package', params, since }).id;
}

const pluginEvents = (watchId: string) => store().watchEvents(OWNER, { watchId }).filter((event) => event.origin === 'plugin');

async function waitFor<T>(what: string, read: () => T | undefined | false, ms = 15_000): Promise<T> {
  const until = Date.now() + ms;
  for (;;) {
    const value = read();
    if (value) return value;
    if (Date.now() > until) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

test('each gh monitor line arrives once with its kind, and the merge ends the watch with gh’s own words', async () => {
  const { home, supervisor } = world([{ lines: [ghLine('first-poll', 'Monitoring'), ghLine('new-general-comments', '💬 1 new comment', { detail: 'example-user: looks good' }), ghLine('merged', '🔀 PR example-owner/example-repo#42 was merged. Monitoring stopped.')], exit: 0 }]);
  const id = watch({ target: 'example-owner/example-repo#42' });
  try {
    supervisor.start(id);
    await waitFor('the done state', () => store().watch(id)?.watchState === 'done');
    assert.deepEqual(pluginEvents(id).map((event) => event.kind), ['new-general-comments', 'merged']);
    assert.equal(pluginEvents(id)[0]?.text, '💬 1 new comment\nexample-user: looks good');
    assert.equal(pluginEvents(id)[0]?.meta?.['target'], 'example-owner/example-repo#42');
    assert.match(store().watch(id)?.doneReason ?? '', /was merged/);
    assert.deepEqual(fakeGhCalls(home), [['monitor', 'example-owner/example-repo#42', '--instance', `bw-${id}`]]);
    assert.equal(fs.readFileSync(path.join(watchStateDir(id), 'unacked.ndjson'), 'utf8'), '', 'every line the daemon acknowledged leaves the spool');
  } finally {
    await supervisor.stopAll();
  }
});

test('lines a crashed run spooled go first and once, and a line the daemon already holds does not arrive twice', async () => {
  const comment = ghLine('new-general-comments', '💬 a comment from before the crash', { timestamp: '2026-12-02T09:00:00Z' });
  const review = ghLine('review-approved', '✅ approved', { timestamp: '2026-12-02T09:01:00Z' });
  const { supervisor } = world([{ lines: [review, ghLine('closed', '🚫 closed')], exit: 0 }]);
  const id = watch({ target: 'example-owner/example-repo#42' });
  // What a run that died after reading two lines and before their acks left behind.
  fs.mkdirSync(watchStateDir(id), { recursive: true, mode: 0o700 });
  const { eventFromLine } = (await import('../../plugins/gh-monitor/monitor.js')) as { eventFromLine: (line: string) => { id: string } };
  fs.writeFileSync(path.join(watchStateDir(id), 'unacked.ndjson'), [comment, review].map((line) => `${JSON.stringify({ id: eventFromLine(line).id, line })}\n`).join(''), { mode: 0o600 });
  try {
    supervisor.start(id);
    await waitFor('the done state', () => store().watch(id)?.watchState === 'done');
    assert.deepEqual(pluginEvents(id).map((event) => event.kind), ['new-general-comments', 'review-approved', 'closed']);
  } finally {
    await supervisor.stopAll();
  }
});

test('since beginning replays gh’s backlog on the first start only, and a crash restarts gh on the same instance', async () => {
  const { home, supervisor } = world([{ lines: [ghLine('new-commit', '📝 a commit')], stderr: 'gh: example failure', exit: 1 }, { lines: [ghLine('merged', '🔀 merged')], exit: 0 }]);
  const id = watch({ target: 'example-owner/example-repo#42' }, 'beginning');
  try {
    supervisor.start(id);
    await waitFor('the done state', () => store().watch(id)?.watchState === 'done');
    const calls = fakeGhCalls(home);
    assert.equal(calls.length, 2);
    assert.ok(calls[0]?.includes('--from-beginning'));
    assert.ok(!calls[1]?.includes('--from-beginning'), 'a restart resumes from gh’s own cursor');
    assert.deepEqual(pluginEvents(id).map((event) => event.kind), ['new-commit', 'merged']);
    const health = store().watchEvents(OWNER, { watchId: id }).filter((event) => event.kind === 'health');
    assert.match(health[0]?.text ?? '', /exited with code 1/);
  } finally {
    await supervisor.stopAll();
  }
});

test('parameters that name no target end the watch with the reason, and gh never runs', async () => {
  const { home, supervisor } = world([{ lines: [], exit: 0 }]);
  const id = watch({ issue: 9 });
  try {
    supervisor.start(id);
    await waitFor('the done state', () => store().watch(id)?.watchState === 'done');
    assert.match(store().watch(id)?.doneReason ?? '', /issue needs repo/);
    assert.deepEqual(fakeGhCalls(home), []);
  } finally {
    await supervisor.stopAll();
  }
});
