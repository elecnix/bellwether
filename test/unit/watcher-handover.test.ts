// Tier 1: the watcher's subscription handover (issue #386). When the panes it
// watches change, the watcher must keep watching the panes in both sets until
// the next subscription is acknowledged: herdr never replays an event it sent
// into a gap, so a status change emitted there would never wake the parent.
// The stub models herdr faithfully: a subscription takes a connection, and it
// starts delivering once connected, before its acknowledgement arrives.
import assert from 'node:assert/strict';
import test from 'node:test';
import { HerdrClient } from '../../src/core/herdr-client.ts';
import { emptyParent, mutateParent, saveParent } from '../../src/core/registry.ts';
import { BLANK_SCREEN } from '../../src/core/screen.ts';
import { Watcher } from '../../src/core/watcher.ts';
import type { ChildRecord, OutboxEntry } from '../../src/core/types.ts';

const ONE = 'aaaa1111aaaa1111';
const TWO = 'bbbb2222bbbb2222';
const PANE_ONE = 'w1:p1';
const PANE_TWO = 'w1:p2';
const LATER = '2026-11-29T07:00:00.000Z';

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

/** A herdr whose subscriptions the test connects and acknowledges by hand. */
class StubHerdr {
  readonly subs: StubSubscription[] = [];
  readonly gates: { connect: () => void; ack: () => void }[] = [];
  snapshots = 0;
  readonly panes = [{ pane_id: PANE_ONE }, { pane_id: PANE_TWO }];

  subscribe = (subscriptions: unknown[], onEvent: (event: { event: string; data: Record<string, unknown> }) => void): Promise<StubSubscription> => {
    const sub: StubSubscription = { subscriptions, onEvent, open: false, closed: new Promise<never>(() => {}), closedByWatcher: false, close: () => { sub.closedByWatcher = true; } };
    this.subs.push(sub);
    return new Promise((resolve) => {
      this.gates.push({ connect: () => { sub.open = true; }, ack: () => resolve(sub) });
    });
  };

  request = async (method: string): Promise<unknown> => (method === 'pane.list' ? { panes: this.panes } : {});

  snapshot = async (): Promise<unknown> => {
    this.snapshots += 1;
    return { snapshot: { panes: this.panes, agents: this.panes.map((pane) => ({ ...pane, agent: 'claude', agent_status: 'idle' })) } };
  };

  paneRead = async (): Promise<typeof BLANK_SCREEN> => BLANK_SCREEN;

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

/** Get the first subscription live, then start the handover that drops the second child. */
async function handover(space: Space): Promise<void> {
  await until('the first subscription', () => (space.herdr.gates.length === 1 ? true : undefined));
  space.herdr.gates[0]?.connect();
  space.herdr.gates[0]?.ack();
  await until('the first reconcile', () => (space.herdr.snapshots >= 1 ? true : undefined));
  mutateParent(space.parentId, (parent) => {
    parent.children = parent.children.filter((entry) => entry.id !== TWO);
  });
  await until('the next subscription', () => (space.herdr.gates.length === 2 ? true : undefined));
  assert.equal(space.herdr.subs[0]?.closedByWatcher, false, 'the watcher keeps the panes it watched open until the next subscription is acknowledged');
}

function turn(space: Space, extra = 0): void {
  space.herdr.emit({ event: 'pane_agent_status_changed', data: { pane_id: PANE_ONE, agent_status: 'working', state_change_seq: 2 + extra } });
  space.herdr.emit({ event: 'pane_agent_status_changed', data: { pane_id: PANE_ONE, agent_status: 'idle', state_change_seq: 3 + extra, completion_seq: 1 + extra } });
}

test('a status change emitted while the watcher hands its subscription over still wakes the parent', async (t) => {
  const world = space(t, 'handover-one');
  await handover(world);
  // The next subscription is connecting. Its acknowledgement comes later, so
  // this event reaches herdr while the last connection is the only one open.
  turn(world);
  world.herdr.gates[1]?.connect();
  world.herdr.gates[1]?.ack();
  const event = await until('the idle event of the child that stayed', () => world.entries().find((entry) => entry.childId === ONE && entry.event === 'idle'));
  assert.match(event.text, /^one \(w1:p1\) went idle/);
  assert.equal(world.herdr.subs[0]?.closedByWatcher, true, 'the old subscription closes once the next one is acknowledged');
});

test('a status change delivered twice across the handover wakes the parent once', async (t) => {
  const world = space(t, 'handover-two');
  await handover(world);
  // The event arrives while the next subscription connects, and again once it
  // is connected: on the fixed watcher both connections deliver it.
  turn(world);
  world.herdr.gates[1]?.connect();
  world.herdr.emit({ event: 'pane_agent_status_changed', data: { pane_id: PANE_ONE, agent_status: 'idle', state_change_seq: 3, completion_seq: 1 } });
  world.herdr.gates[1]?.ack();
  await until('the idle event of the child that stayed', () => world.entries().find((entry) => entry.childId === ONE && entry.event === 'idle'));
  await new Promise((resolve) => setTimeout(resolve, 200));
  const idles = world.entries().filter((entry) => entry.childId === ONE && entry.event === 'idle');
  assert.equal(idles.length, 1, `one wake-up, not two: ${idles.map((entry) => entry.text).join(' | ')}`);
});
