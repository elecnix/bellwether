// The watcher's side of the inactivity notification, on a fake clock. A stub
// herdr client answers the few calls the watcher makes and reads a screen the
// test controls, so "activity" is a screen change the watcher really observes.
// The registry is the file-backed one pointed at a scratch home. The watcher
// is never started, so no timer runs; the test steps its evaluation directly.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import type { HerdrClient } from '../../src/core/herdr-client.ts';
import { spawnChild } from '../../src/core/spawn.ts';
import { emptyParent, readParent, saveParent } from '../../src/core/registry.ts';
import { ActivityBook } from '../../src/core/turn-clock.ts';
import { Watcher } from '../../src/core/watcher.ts';
import type { OutboxEntry } from '../../src/core/types.ts';
import { typedLaunchStub } from '../fixtures/typed-launch.ts';
import { parseScreen } from '../../src/core/screen.ts';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'bellwether-inactivity-watch-'));
process.env['BELLWETHER_HOME'] = home;
after(() => fs.rmSync(home, { recursive: true, force: true }));

const MINUTE = 60_000;

/** The herdr calls a spawn and a watcher pass make, answered in memory. */
function stubClient() {
  const launch = typedLaunchStub();
  const stub = {
    /** What the child's pane shows. A test changes it to simulate output. */
    screen: 'quiet',
    tabCreate: async () => ({ tabId: 'tab-1', paneId: 'w1:p1' }),
    sendInput: launch.sendInput,
    agentRename: launch.agentRename,
    agentList: async () => [],
    tabClose: async () => undefined,
    subscribe: launch.subscribe,
    // The pane the spawn made runs, so the watcher's pane check before an
    // alert finds it, as it would with a real herdr.
    request: async (method: string) => (method === 'pane.list' ? { panes: [{ pane_id: 'w1:p1' }] } : {}),
    snapshot: async () => ({}),
    paneRead: async () => parseScreen(stub.screen, 'ansi'),
  };
  return stub;
}

function watcherFor(parentId: string, stub: ReturnType<typeof stubClient>, clock: { now: number }, published: OutboxEntry[] = [], activity?: ActivityBook): Watcher {
  return new Watcher({
    client: stub as unknown as HerdrClient,
    parentId,
    ...(activity ? { activity } : {}),
    now: () => clock.now,
    // Any positive value makes every pass read the screen, so output is seen.
    screenPollMs: 1,
    tickMs: 1_000_000,
    onEntries: (entries) => void published.push(...entries),
  });
}

/** One classifier pass over the children, as a tick would run it. */
async function evaluate(watcher: Watcher): Promise<void> {
  await (watcher as unknown as { evaluate(): Promise<void> }).evaluate();
}

function inactiveEntries(watcher: Watcher): OutboxEntry[] {
  return watcher.outboxEntries().filter((entry) => entry.event === 'inactive');
}

/** The entry receipts the watcher would hand the adapter now. */
function releaseNow(watcher: Watcher): string[] {
  return watcher.pendingEntries().map((entry) => entry.receipt);
}

test('the watcher sends one inactive notice at the default five minutes, and not again across a restart', async () => {
  const parent = saveParent(emptyParent('pi', 'watch-quiet', '/work'));
  const stub = stubClient();
  await spawnChild(stub as unknown as HerdrClient, parent, { kind: 'pi', name: 'quiet-worker' });
  const child = readParent(parent.id)?.children[0];
  assert.ok(child);
  assert.equal(child.inactiveMs, 5 * MINUTE, 'the spawn stored the default');

  // The spawn set the activity time, so the fake clock starts there.
  const base = Date.parse(child.lastBusyAt);
  const clock = { now: base };

  const first = watcherFor(parent.id, stub, clock);
  clock.now = base + 5 * MINUTE - 1_000;
  await evaluate(first);
  assert.equal(inactiveEntries(first).length, 0, 'nothing one second before five minutes');

  clock.now = base + 5 * MINUTE;
  await evaluate(first);
  const [notice] = inactiveEntries(first);
  assert.ok(notice, 'the notice is queued at five minutes');
  assert.match(notice.text, /no activity for 5 min/);
  assert.equal(readParent(parent.id)?.children[0]?.inactiveNotifiedFor, new Date(base).toISOString());

  // Keep evaluating in the same period.
  clock.now = base + 9 * MINUTE;
  await evaluate(first);
  assert.equal(inactiveEntries(first)[0]?.receipt, notice.receipt, 'the same entry, not a second one');

  // A restarted parent loads the outbox and the registry, and must not repeat it.
  const restarted = watcherFor(parent.id, stub, clock);
  // Seven minutes, not ten: a quiet working child reaches the stuck threshold
  // at ten, and that event would replace the notice in the outbox.
  clock.now = base + 7 * MINUTE;
  await evaluate(restarted);
  assert.deepEqual(
    inactiveEntries(restarted).map((entry) => entry.receipt),
    [notice.receipt],
    'a restart keeps the one notice and sends nothing new for the same quiet period',
  );
});

test('a new turn with no status change is persisted as activity', async () => {
  const parent = saveParent(emptyParent('pi', 'watch-turn', '/work'));
  const stub = stubClient();
  await spawnChild(stub as unknown as HerdrClient, parent, { kind: 'pi', name: 'turn-worker' });
  const before = readParent(parent.id)?.children[0];
  assert.ok(before);

  // The pane stays idle, but herdr reports a new completion_seq for it.
  const snapshotStub = stub as unknown as { snapshot: () => Promise<unknown> };
  snapshotStub.snapshot = async () => ({ agents: [{ pane_id: 'w1:p1', agent_status: 'idle', completion_seq: 2 }] });
  const clock = { now: Date.parse(before.lastBusyAt) };
  const watcher = watcherFor(parent.id, stub, clock);
  await (watcher as unknown as { reconcile(client: unknown, children: unknown[], signal: AbortSignal): Promise<void> }).reconcile(
    stub,
    [before],
    new AbortController().signal,
  );

  const after = readParent(parent.id)?.children[0];
  assert.equal(after?.completionSeq, 2);
  assert.notEqual(after?.lastBusyAt, before.lastBusyAt, 'the new turn moved the persisted activity time');
});

test('what the turn produced restarts the clock, and the next quiet period notifies again', async () => {
  const parent = saveParent(emptyParent('pi', 'watch-active', '/work'));
  const stub = stubClient();
  await spawnChild(stub as unknown as HerdrClient, parent, { kind: 'pi', name: 'chatty-worker' });
  const child = readParent(parent.id)?.children[0];
  assert.ok(child);
  const base = Date.parse(child.lastBusyAt);
  const clock = { now: base };

  const book = new ActivityBook();
  const watcher = watcherFor(parent.id, stub, clock, [], book);
  clock.now = base + 1 * MINUTE;
  await evaluate(watcher);

  // The child's pi extension reports a model message at six minutes (issue #693).
  clock.now = base + 6 * MINUTE;
  book.note(child.id, child.paneId, [{ kind: 'produced', at: clock.now }]);
  await evaluate(watcher);
  assert.equal(inactiveEntries(watcher).length, 0, 'a message at six minutes is activity, so nothing is due');

  // Five minutes after that message, the notice is due.
  clock.now = base + 11 * MINUTE;
  await evaluate(watcher);
  const [notice] = inactiveEntries(watcher);
  assert.ok(notice, 'the second quiet period notifies at its own five minutes');
  assert.match(notice.text, /no activity for 5 min/);
});

test('#584: a counter that only ticks on the screen restarts nothing, so the notice comes at its threshold', async () => {
  const parent = saveParent(emptyParent('pi', 'watch-ticking', '/work'));
  const stub = stubClient();
  await spawnChild(stub as unknown as HerdrClient, parent, { kind: 'pi', name: 'ticking-worker' });
  const child = readParent(parent.id)?.children[0];
  assert.ok(child);
  const base = Date.parse(child.lastBusyAt);
  const clock = { now: base };
  const watcher = watcherFor(parent.id, stub, clock);
  // A spinner and an elapsed counter redraw every pass, and the turn produces nothing.
  for (let minute = 1; minute < 5; minute += 1) {
    clock.now = base + minute * MINUTE;
    stub.screen = `▶ jobs attach b2z23ymwu (${minute}m10s)`;
    await evaluate(watcher);
    assert.equal(inactiveEntries(watcher).length, 0, `nothing before the threshold, at ${minute} min`);
  }
  clock.now = base + 5 * MINUTE;
  stub.screen = '▶ jobs attach b2z23ymwu (5m10s)';
  await evaluate(watcher);
  const [notice] = inactiveEntries(watcher);
  assert.ok(notice, 'the counter did not hold the notice back');
  assert.match(notice.text, /no activity for 5 min/);
});

test('the notices repeat at doubling gaps, and a repeat due after fifteen minutes waits fifteen minutes at most', async () => {
  const parent = saveParent(emptyParent('pi', 'watch-backoff', '/work'));
  const stub = stubClient();
  await spawnChild(stub as unknown as HerdrClient, parent, { kind: 'pi', name: 'still-quiet', stuckMinutes: 1_000 });
  const child = readParent(parent.id)?.children[0];
  assert.ok(child);
  const base = Date.parse(child.lastBusyAt);
  const clock = { now: base };
  const watcher = watcherFor(parent.id, stub, clock);

  clock.now = base + 5 * MINUTE;
  await evaluate(watcher);
  const [first] = inactiveEntries(watcher);
  assert.ok(first, 'the first notice at five minutes');
  assert.match(first.text, /no activity for 5 min/);
  assert.match(first.text, /Notice 1, and the next 5 min after it/);
  assert.equal(first.notice, 1);
  assert.equal(first.inactiveSince, new Date(base).toISOString());
  assert.equal(first.batchedUntil, undefined, 'five minutes is below the batching point, so it goes at once');
  assert.deepEqual(releaseNow(watcher), [first.receipt]);

  clock.now = base + 10 * MINUTE;
  await evaluate(watcher);
  const second = inactiveEntries(watcher).at(-1);
  assert.equal(second?.notice, 2);
  assert.equal(second?.batchedUntil, undefined, 'ten minutes is still below the batching point');
  assert.deepEqual(releaseNow(watcher), [second?.receipt]);

  clock.now = base + 20 * MINUTE;
  await evaluate(watcher);
  const third = inactiveEntries(watcher).at(-1);
  assert.equal(third?.notice, 3);
  assert.equal(third?.batchedUntil, new Date(base + 35 * MINUTE).toISOString());
  assert.deepEqual(releaseNow(watcher), [], 'a notice due after fifteen minutes of quiet waits to ride along');
  assert.equal(readParent(parent.id)?.children[0]?.inactiveNotices, 3, 'the count is on the record before the notice waits');

  clock.now = base + 35 * MINUTE;
  await evaluate(watcher);
  assert.deepEqual(releaseNow(watcher), [third?.receipt], 'the wait ends fifteen minutes after the notice was due');
});

test('a batched notice rides along with another child\'s event', async () => {
  const parent = saveParent(emptyParent('pi', 'watch-ride', '/work'));
  const stub = stubClient();
  await spawnChild(stub as unknown as HerdrClient, parent, { kind: 'pi', name: 'quiet-one', stuckMinutes: 1_000 });
  await spawnChild(stub as unknown as HerdrClient, parent, { kind: 'pi', name: 'other-one' });
  const children = readParent(parent.id)?.children ?? [];
  assert.equal(children.length, 2);
  const quiet = children[0];
  assert.ok(quiet);
  const clock = { now: Date.parse(quiet.lastBusyAt) + 20 * MINUTE };
  const watcher = watcherFor(parent.id, stub, clock);

  await evaluate(watcher);
  const held = inactiveEntries(watcher).filter((entry) => entry.childId === quiet.id).at(-1);
  assert.ok(held?.batchedUntil, 'the third notice is held');

  const other = children[1];
  assert.ok(other);
  (watcher as unknown as { acceptReport(report: unknown): void }).acceptReport({ childId: other.id, childName: other.name, status: 'progress', text: 'step two done', at: new Date(clock.now).toISOString(), seq: 1 });
  const released = releaseNow(watcher);
  assert.ok(released.includes(held.receipt), 'the held notice rides with the other child\'s report');
  const report = watcher.outboxEntries().find((entry) => entry.childId === other.id && entry.event === 'report');
  assert.ok(report && released.includes(report.receipt));
});

test('a batched notice reaches the parent only with another event, or after its wait', async () => {
  const parent = saveParent(emptyParent('pi', 'watch-publish', '/work'));
  const stub = stubClient();
  await spawnChild(stub as unknown as HerdrClient, parent, { kind: 'pi', name: 'quiet-publish', stuckMinutes: 1_000 });
  const child = readParent(parent.id)?.children[0];
  assert.ok(child);
  const base = Date.parse(child.lastBusyAt);
  const clock = { now: base };
  const published: OutboxEntry[] = [];
  const watcher = watcherFor(parent.id, stub, clock, published);

  // One entry per notice, however many passes hand the same unread one again.
  const notices = (): (number | undefined)[] => [...new Set(published.filter((entry) => entry.event === 'inactive').map((entry) => entry.notice))];

  // Five and ten minutes go out as they come.
  clock.now = base + 5 * MINUTE;
  await evaluate(watcher);
  clock.now = base + 10 * MINUTE;
  await evaluate(watcher);
  assert.deepEqual(notices(), [1, 2]);

  // The notice due at twenty minutes is held, and no pass hands it over.
  clock.now = base + 20 * MINUTE;
  await evaluate(watcher);
  assert.deepEqual(notices(), [1, 2], 'the third notice has not gone out');
  clock.now = base + 25 * MINUTE;
  await evaluate(watcher);
  assert.deepEqual(notices(), [1, 2], 'a held notice does not wake the parent alone');

  // At its wait's end, the same entry goes out.
  clock.now = base + 35 * MINUTE;
  await evaluate(watcher);
  assert.deepEqual(notices(), [1, 2, 3], 'the wait ends fifteen minutes after the notice was due');
});
