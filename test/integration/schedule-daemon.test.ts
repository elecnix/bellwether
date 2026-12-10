// Tier 2: the daemon runs the clock over the scheduled jobs
// (docs/design/scheduled-spawns.md, "Options for the clock" and "Each tick").
// A daemon start runs one catch-up tick per overdue job, and a daemon that
// holds an active job does not exit for lack of a connected session. A tick
// whose owner has no registry here holds, because a child it started would
// have nobody to report to (issue #629).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { startDaemon, type ParentService, type ServiceFactory } from '../../src/daemon/server.ts';
import { bellwetherHome } from '../../src/core/paths.ts';
import { openStore } from '../../src/core/store/index.ts';
import { addJob } from '../../src/core/schedules.ts';
import type { JobDraft } from '../../src/core/schedule-types.ts';

/** The home the daemon's store reads, which the test preload puts under a scratch root. */
function workspace(): { home: string; socket: string; store: ReturnType<typeof openStore>; cleanup: () => void } {
  const home = bellwetherHome();
  fs.mkdirSync(home, { recursive: true });
  const store = openStore(home);
  // Each case starts from no job, since the whole file shares one home.
  for (const job of store.jobs()) store.removeJob(job.id);
  return { home, socket: path.join(home, 'daemon.sock'), store, cleanup: () => {} };
}

async function until(predicate: () => boolean, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('the condition never became true');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

function draft(extra: Partial<JobDraft> = {}): JobDraft {
  return {
    name: 'nightly-triage',
    owner: 'pi-session-example',
    schedule: { every: '1h' },
    until: new Date(Date.now() + 7 * 86_400_000).toISOString(),
    spawn: { kind: 'pi', cwd: '/tmp' },
    brief: 'Triage what arrived.',
    retireWhen: 'nothing is left',
    tickText: 'Triage what arrived.',
    ...extra,
  };
}

const factory: ServiceFactory = (): ParentService => ({
  pending: () => [],
  async tool() {
    throw new Error('no tool in this case');
  },
  markRead() {},
  onEvents() {},
  watchPane() {
    return () => {};
  },
  stop() {},
});

test('a daemon start catches up an overdue job in one tick that says how many due times it covers', async () => {
  const space = workspace();
  const store = space.store;
  const created = Date.now() - 3 * 3_600_000;
  const job = addJob(store, draft(), created);
  store.updateJob(job.id, (record) => ({ ...record, nextDueAt: new Date(created + 3_600_000).toISOString() }));
  const daemon = await startDaemon({ socketPath: space.socket, factory, home: space.home, idleMs: 60_000 });
  try {
    await until(() => (store.job(job.id)?.history.length ?? 0) === 1);
    const after = store.job(job.id);
    assert.equal(after?.history[0]?.action, 'held', 'the tick holds, since this machine holds no record of the owner session');
    assert.match(after?.history[0]?.evidence ?? '', /holds no record of the owner session, so nothing can start or be sent/);
    assert.equal(after?.history[0]?.covers, 3, 'the due times from the one the record held through the one at its start');
    assert.equal(after?.coalesced, 2);
    assert.ok(Date.parse(after?.nextDueAt ?? '') > Date.now(), 'the next due time comes from now');
  } finally {
    await daemon.close();
    space.cleanup();
  }
});

test('a daemon that holds an active job stays up past its idle threshold, and leaves once the job has ended', async () => {
  const space = workspace();
  const store = space.store;
  const job = addJob(store, draft({ schedule: { every: '1d' } }), Date.now());
  const daemon = await startDaemon({ socketPath: space.socket, factory, home: space.home, idleMs: 50, idleCheckMs: 10 });
  try {
    await new Promise((resolve) => setTimeout(resolve, 400));
    assert.equal(daemon.closed, false, 'a job that still ticks keeps the daemon from its idle exit');
    store.updateJob(job.id, (record) => ({ ...record, state: 'ended' }));
    await until(() => daemon.closed, 3000);
  } finally {
    await daemon.close();
    space.cleanup();
  }
});
