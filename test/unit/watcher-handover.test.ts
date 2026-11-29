// Tier 1: the watcher's subscription handover (issue #386). When the panes it
// watches change, the watcher must keep watching the panes in both sets until
// the next subscription is acknowledged: herdr never replays an event it sent
// into a gap, so a status change emitted there would never wake the parent.
// The stub models herdr faithfully: a subscription takes a connection, and it
// starts delivering once connected, before its acknowledgement arrives.
//
// The cases wait on what the watcher reports about its own subscription, never
// on a count of the subscriptions the stub was handed (issue #392). That count
// climbs 0, 1, 2, 3 as the watcher's 20 ms tick opens another subscription, so
// it equals one only inside one tick, and a runner that stalls the loop for
// that long before the test's first poll misses it and waits out the timeout.
import assert from 'node:assert/strict';
import test from 'node:test';
import { HerdrClient } from '../../src/core/herdr-client.ts';
import { LOCAL_HOST } from '../../src/core/machine.ts';
import { emptyParent, mutateParent, saveParent } from '../../src/core/registry.ts';
import { BLANK_SCREEN } from '../../src/core/screen.ts';
import { Watcher } from '../../src/core/watcher.ts';
import type { ChildRecord, OutboxEntry } from '../../src/core/types.ts';

const ONE = 'aaaa1111aaaa1111';
const TWO = 'bbbb2222bbbb2222';
const PANE_ONE = 'w1:p1';
const PANE_TWO = 'w1:p2';

async function until<T>(what: string, check: () => T | undefined, timeoutMs = 4_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = check();
    if (value !== undefined) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

interface StubSubscription {
  subscriptions: unknown[];
  onEvent: (event: { event: string; data: Record<string, unknown> }) => void;
  open: boolean;
  /** A subscription's stream, which nothing ends in this test. */
  closed: Promise<never>;
  closedByWatcher: boolean;
  close: () => void;
}

/** A subscription the watcher asked for, and herdr has not acknowledged yet. */
interface Held {
  sub: StubSubscription;
  /** The connection starts delivering, as herdr's subscriptions do before they acknowledge. */
  connect: () => void;
  /** herdr's acknowledgement of the request, which the watcher awaits. */
  ack: () => void;
}

/**
 * A herdr whose subscription requests answer at once, unless the test sets
 * `hold`: a held request then waits in `held` until the test acknowledges it.
 * It only grows until the test acts, so a poll that arrives late finds it, and
 * a request is known by its place in that queue rather than by a count that
 * the watcher's own tick can advance.
 */
class StubHerdr {
  readonly subs: StubSubscription[] = [];
  /** The requests the test has not answered, oldest first, as herdr queues them. */
  readonly held: Held[] = [];
  /** Hold each request for the test instead of answering it at once. */
  hold = false;
  readonly panes = [{ pane_id: PANE_ONE }, { pane_id: PANE_TWO }];

  subscribe = (subscriptions: unknown[], onEvent: (event: { event: string; data: Record<string, unknown> }) => void): Promise<StubSubscription> => {
    const sub: StubSubscription = { subscriptions, onEvent, open: false, closed: new Promise<never>(() => {}), closedByWatcher: false, close: () => { sub.closedByWatcher = true; } };
    this.subs.push(sub);
    if (!this.hold) {
      sub.open = true;
      return Promise.resolve(sub);
    }
    return new Promise((resolve) => {
      this.held.push({ sub, connect: () => { sub.open = true; }, ack: () => resolve(sub) });
    });
  };

  request = async (method: string): Promise<unknown> => (method === 'pane.list' ? { panes: this.panes } : {});

  snapshot = async (): Promise<unknown> => ({ snapshot: { panes: this.panes, agents: this.panes.map((pane) => ({ ...pane, agent: 'claude', agent_status: 'idle' })) } });

  paneRead = async (): Promise<typeof BLANK_SCREEN> => BLANK_SCREEN;

  /** Connect every held request, as herdr starts delivering before it acknowledges. */
  connectHeld(): void {
    for (const request of this.held) request.connect();
  }

  /** Acknowledge every held request in the order the watcher made them; from then on requests answer at once. */
  ackHeld(): void {
    for (const request of this.held.splice(0)) {
      request.connect();
      request.ack();
    }
    this.hold = false;
  }

  /** Emit on every subscription that is connected and not closed, as herdr does. */
  emit(event: { event: string; data: Record<string, unknown> }): void {
    for (const sub of this.subs) if (sub.open && !sub.closedByWatcher) sub.onEvent(event);
  }
}

function child(id: string, name: string, paneId: string): ChildRecord {
  const long = new Date(Date.now() - 60_000).toISOString();
  return { id, name, kind: 'claude', harness: 'claude-code', paneId, host: 'local', startedAt: long, lastStatus: 'idle', statusChangedAt: long, lastBusyAt: long, depth: 1, session: { kind: 'id', value: `session-${id}` } };
}

interface Space {
  herdr: StubHerdr;
  parentId: string;
  entries: () => OutboxEntry[];
  watcher: Watcher;
}

function space(t: test.TestContext, session: string): Space {
  const parent = emptyParent('claude-code', session, '/work', { host: 'local' });
  parent.children.push(child(ONE, 'one', PANE_ONE), child(TWO, 'two', PANE_TWO));
  saveParent(parent);
  const herdr = new StubHerdr();
  let entries: OutboxEntry[] = [];
  const watcher = new Watcher({ client: herdr as unknown as HerdrClient, parentId: parent.id, onEntries: (next) => (entries = next), tickMs: 20, limits: { idleMs: 150, blockedMs: 150, stuckMs: 600_000, inactiveMs: 600_000 } });
  t.after(() => watcher.stop());
  watcher.start();
  return { herdr, parentId: parent.id, entries: () => entries, watcher };
}

/** Whether the watcher reports a live subscription for exactly these panes. */
function watches(space: Space, panes: string[]): boolean {
  const watched = (space.watcher.subscribedPanes(LOCAL_HOST) ?? []).sort();
  return watched.join(',') === [...panes].sort().join(',');
}

/**
 * Get the first subscription live, then hold the next one, which drops the
 * second child. The panes of the open subscription stay watched until the test
 * lets herdr acknowledge the next one.
 */
async function handover(space: Space): Promise<void> {
  await until('the live subscription for both panes', () => (watches(space, [PANE_ONE, PANE_TWO]) ? true : undefined));
  space.herdr.hold = true;
  mutateParent(space.parentId, (parent) => {
    parent.children = parent.children.filter((entry) => entry.id !== TWO);
  });
  await until('the next subscription', () => (space.herdr.held.length >= 1 ? true : undefined));
  assert.deepEqual(space.watcher.subscribedPanes(LOCAL_HOST)?.sort(), [PANE_ONE, PANE_TWO], 'the panes it watched before stay watched until the next subscription is acknowledged');
}

function turn(space: Space, extra = 0): void {
  space.herdr.emit({ event: 'pane_agent_status_changed', data: { pane_id: PANE_ONE, agent_status: 'working', state_change_seq: 2 + extra } });
  space.herdr.emit({ event: 'pane_agent_status_changed', data: { pane_id: PANE_ONE, agent_status: 'idle', state_change_seq: 3 + extra, completion_seq: 1 + extra } });
}

/** The idle that ended the turn, as herdr sends it again to a connection that just opened. */
function idle(space: Space): void {
  space.herdr.emit({ event: 'pane_agent_status_changed', data: { pane_id: PANE_ONE, agent_status: 'idle', state_change_seq: 3, completion_seq: 1 } });
}

test('a status change emitted while the watcher hands its subscription over still wakes the parent', async (t) => {
  const world = space(t, 'handover-one');
  await handover(world);
  // The next subscription is connecting. Its acknowledgement comes later, so
  // this event reaches herdr while the last connection is the only one open.
  turn(world);
  world.herdr.connectHeld();
  world.herdr.ackHeld();
  const event = await until('the idle event of the child that stayed', () => world.entries().find((entry) => entry.childId === ONE && entry.event === 'idle'));
  assert.match(event.text, /^one \(w1:p1\) went idle/);
  // The record of the watcher's own subscription catches up with herdr's answer.
  await until('the live subscription for the child that stayed', () => (watches(world, [PANE_ONE]) ? true : undefined));
  assert.equal(world.herdr.subs[0]?.closedByWatcher, true, 'the old subscription closes once the next one is acknowledged');
});

test('a status change delivered twice across the handover wakes the parent once', async (t) => {
  const world = space(t, 'handover-two');
  await handover(world);
  // The event arrives while the next subscription connects, and again once it
  // is connected: on the fixed watcher both connections deliver it.
  turn(world);
  world.herdr.connectHeld();
  idle(world);
  world.herdr.ackHeld();
  await until('the idle event of the child that stayed', () => world.entries().find((entry) => entry.childId === ONE && entry.event === 'idle'));
  await new Promise((resolve) => setTimeout(resolve, 200));
  const idles = world.entries().filter((entry) => entry.childId === ONE && entry.event === 'idle');
  assert.equal(idles.length, 1, `one wake-up, not two: ${idles.map((entry) => entry.text).join(' | ')}`);
});
