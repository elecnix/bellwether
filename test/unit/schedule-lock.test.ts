// Tier 1: a replace waits for the job's lock (issue #631). The end and the
// stop an hour later run under the lock a tick takes, so a replace that met
// one half way could reactivate a job whose stop then closes its agent.
import assert from 'node:assert/strict';
import test from 'node:test';
import { withChildLock } from '../../src/core/child-lock.ts';
import { underJobLock } from '../../src/core/schedule-lock.ts';
import { ScheduleRefused } from '../../src/core/schedules.ts';

const job = { id: 'j-0000abcd', name: 'nightly-triage' };

test('a replace waits while a stop holds the job, then runs once it lets go', async () => {
  const order: string[] = [];
  let release = (): void => {};
  const held = withChildLock(`schedule:${job.id}`, `job ${job.name}`, 'ended', () => new Promise<void>((resolve) => {
    release = () => {
      order.push('stop done');
      resolve();
    };
  }));
  await new Promise((resolve) => setImmediate(resolve));
  const replaced = underJobLock(job, 'replaced', async () => void order.push('replace'), { waitMs: 5_000, stepMs: 10 });
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.deepEqual(order, [], 'the replace waits for the stop');
  release();
  await held;
  await replaced;
  assert.deepEqual(order, ['stop done', 'replace']);
});

test('a replace that waits past its bound is refused, and names what holds the job', async () => {
  let release = (): void => {};
  const held = withChildLock(`schedule:${job.id}`, `job ${job.name}`, 'ticked', () => new Promise<void>((resolve) => void (release = resolve)));
  await new Promise((resolve) => setImmediate(resolve));
  await assert.rejects(underJobLock(job, 'replaced', async () => {}, { waitMs: 60, stepMs: 10 }), (error: Error) => error instanceof ScheduleRefused && /^Job nightly-triage is busy: its tick holds it\. Call again in a minute\.$/.test(error.message));
  release();
  await held;
});
