// Tier 1: what `bellwether doctor` says about scheduled jobs
// (docs/design/scheduled-spawns.md, "Options for the clock"), stated as lines.
import assert from 'node:assert/strict';
import test from 'node:test';
import { scheduleLines } from '../../src/core/schedule-report.ts';
import { jobRecord } from '../../src/core/store/conformance.ts';
import type { ParentRecord } from '../../src/core/types.ts';

const NOW = Date.parse('2026-12-04T15:00:00.000Z');
const parent = { id: 'pi-session-owner' } as ParentRecord;

test('a job states its name, its owner, its state and the time it next comes due', () => {
  const job = jobRecord('j1', { nextDueAt: '2026-12-04T17:30:00.000Z' });
  assert.deepEqual(scheduleLines({ jobs: [job], parents: [parent], daemonRunning: true, serviceUnit: true, now: NOW }), [
    'ok    schedule: job-j1 (j1) of pi-session-owner, active, next 2026-12-04T17:30:00.000Z (in 3 h), no agent yet, 0 coalesced',
  ]);
});

test('a job says which agent it holds and how many ticks it folded', () => {
  const job = jobRecord('j1', { current: { childId: 'c-41', spawnedAt: '2026-12-04T10:00:00.000Z', tick: 3 }, coalesced: 4 });
  const [line] = scheduleLines({ jobs: [job], parents: [parent], daemonRunning: true, serviceUnit: true, now: NOW });
  assert.match(line ?? '', /agent c-41 since 2026-12-04T10:00:00\.000Z/);
  assert.match(line ?? '', /4 coalesced/);
});

test('a paused job warns, and an ended one only informs', () => {
  const lines = scheduleLines({
    jobs: [jobRecord('j1', { state: 'paused' }), jobRecord('j2', { state: 'ended', createdAt: '2026-01-01T00:00:00.000Z' })],
    parents: [parent],
    daemonRunning: true,
    serviceUnit: true,
    now: NOW,
  });
  assert.match(lines[0] ?? '', /^warn {2}schedule: job-j1/);
  assert.match(lines[1] ?? '', /^info {2}schedule: job-j2/);
});

test('a machine with no service manager, or no daemon, is told which case stops the tick', () => {
  const jobs = [jobRecord('j1')];
  const service = scheduleLines({ jobs, parents: [parent], daemonRunning: true, serviceUnit: false, now: NOW });
  assert.match(service.at(-1) ?? '', /^warn {2}schedule: 1 job on this machine, and no service manager starts the daemon/);
  const none = scheduleLines({ jobs, parents: [parent], daemonRunning: false, now: NOW });
  assert.match(none.at(-1) ?? '', /^warn {2}schedule: 1 job on this machine, and no daemon runs here/);
  const quiet = scheduleLines({ jobs: [jobRecord('j1', { state: 'ended' })], parents: [parent], daemonRunning: false, now: NOW });
  assert.equal(quiet.length, 1, 'an ended job is no reason for the warning');
});

test('an owner with no record on this machine is named, and the job is still listed', () => {
  const [line] = scheduleLines({ jobs: [jobRecord('j1')], parents: [], daemonRunning: true, serviceUnit: true, now: NOW });
  assert.match(line ?? '', /of pi-session-owner \(no record on this machine\)/);
});
