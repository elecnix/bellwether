// Tier 1: the schedule of a job (docs/design/scheduled-spawns.md, "The job
// record"). A five-field cron expression in a time zone, or an interval, and
// the next due time after an instant, which the daemon writes as `nextDueAt`.
import assert from 'node:assert/strict';
import test from 'node:test';
import { countDue, nextDue, parseSchedule, ScheduleError } from '../../src/core/schedule-time.ts';

const at = (iso: string): number => Date.parse(iso);
const iso = (ms: number | undefined): string | undefined => (ms === undefined ? undefined : new Date(ms).toISOString());
const ANCHOR = at('2026-12-04T15:00:00.000Z');

function next(schedule: Parameters<typeof parseSchedule>[0], after: string, anchor = ANCHOR): string | undefined {
  return iso(nextDue(parseSchedule(schedule), at(after), anchor));
}

test('an interval comes due on the grid its anchor starts, strictly after the instant', () => {
  assert.equal(next({ every: '15m' }, '2026-12-04T15:00:00.000Z'), '2026-12-04T15:15:00.000Z');
  assert.equal(next({ every: '15m' }, '2026-12-04T15:37:00.000Z'), '2026-12-04T15:45:00.000Z');
  assert.equal(next({ every: '15m' }, '2026-12-04T15:45:00.000Z'), '2026-12-04T16:00:00.000Z', 'a due time is never its own next');
  assert.equal(next({ every: '1h30m' }, '2026-12-04T15:00:00.000Z'), '2026-12-04T16:30:00.000Z');
  assert.equal(next({ every: '2d' }, '2026-12-04T14:00:00.000Z'), '2026-12-06T15:00:00.000Z', 'an instant before the anchor waits for its first period');
});

test('a cron expression in UTC skips the days and hours it does not name', () => {
  assert.equal(next({ cron: '0 7 * * 1-5', zone: 'UTC' }, '2026-12-04T08:00:00.000Z'), '2026-12-07T07:00:00.000Z', 'Friday after seven goes to Monday');
  assert.equal(next({ cron: '*/20 * * * *', zone: 'UTC' }, '2026-12-04T08:41:10.000Z'), '2026-12-04T09:00:00.000Z');
  assert.equal(next({ cron: '5,35 9-10 * * *', zone: 'UTC' }, '2026-12-04T10:35:00.000Z'), '2026-12-05T09:05:00.000Z');
  assert.equal(next({ cron: '0 9 * jan,JUL mon', zone: 'UTC' }, '2026-12-04T00:00:00.000Z'), '2027-01-04T09:00:00.000Z', 'month and weekday names');
  assert.equal(next({ cron: '0 0 * * 7', zone: 'UTC' }, '2026-12-04T00:00:00.000Z'), '2026-12-06T00:00:00.000Z', 'seven is Sunday');
  assert.equal(next({ cron: '0 12 1-10/3 * *', zone: 'UTC' }, '2026-12-04T13:00:00.000Z'), '2026-12-07T12:00:00.000Z', 'a stepped range');
});

test('a day of the month and a day of the week, both restricted, match either', () => {
  // 2026-12-04 is a Friday; the 13th of December 2026 is a Sunday.
  assert.equal(next({ cron: '0 0 13 * 5', zone: 'UTC' }, '2026-12-04T01:00:00.000Z'), '2026-12-11T00:00:00.000Z', 'the next Friday comes first');
  assert.equal(next({ cron: '0 0 13 * 5', zone: 'UTC' }, '2026-12-11T01:00:00.000Z'), '2026-12-13T00:00:00.000Z', 'then the 13th');
  assert.equal(next({ cron: '0 0 13 * *', zone: 'UTC' }, '2026-12-04T01:00:00.000Z'), '2026-12-13T00:00:00.000Z', 'a weekday star leaves the day of the month alone');
});

test('a cron expression in a time zone fires at its wall time', () => {
  // 07:00 in Toronto is 12:00 UTC in winter.
  assert.equal(next({ cron: '0 7 * * 1-5', zone: 'America/Toronto' }, '2026-12-04T12:00:00.000Z'), '2026-12-07T12:00:00.000Z');
  assert.equal(next({ cron: '0 7 * * 1-5', zone: 'America/Toronto' }, '2026-12-04T11:59:00.000Z'), '2026-12-04T12:00:00.000Z');
  assert.equal(next({ cron: '0 7 * * *', zone: 'America/Toronto' }, '2026-07-01T12:00:00.000Z'), '2026-07-02T11:00:00.000Z', 'and 11:00 UTC in summer');
  assert.equal(next({ cron: '30 5 * * *', zone: 'Asia/Kolkata' }, '2026-12-04T00:00:00.000Z'), '2026-12-05T00:00:00.000Z', 'a zone half an hour off UTC');
});

test('a wall time the spring change skips fires once, shifted by the gap, and one the autumn change repeats fires once, the first time', () => {
  // Toronto springs forward at 02:00 EST on 2026-03-08, which is 07:00 UTC.
  assert.equal(next({ cron: '30 2 * * *', zone: 'America/Toronto' }, '2026-03-08T05:00:00.000Z'), '2026-03-08T07:30:00.000Z', '02:30 does not exist, so it fires at 03:30 EDT');
  assert.equal(next({ cron: '30 2 * * *', zone: 'America/Toronto' }, '2026-03-08T07:30:00.000Z'), '2026-03-09T06:30:00.000Z', 'and the day after at 02:30 EDT');
  // Toronto falls back at 02:00 EDT on 2026-11-01, which is 06:00 UTC, so 01:30 happens twice.
  assert.equal(next({ cron: '30 1 * * *', zone: 'America/Toronto' }, '2026-11-01T04:00:00.000Z'), '2026-11-01T05:30:00.000Z', 'the first 01:30, in EDT');
  assert.equal(next({ cron: '30 1 * * *', zone: 'America/Toronto' }, '2026-11-01T05:30:00.000Z'), '2026-11-02T06:30:00.000Z', 'the second 01:30 does not fire again');
});

test('a date that comes every four years is found, and one that never comes answers nothing', () => {
  assert.equal(next({ cron: '0 0 29 2 *', zone: 'UTC' }, '2026-03-01T00:00:00.000Z'), '2028-02-29T00:00:00.000Z');
  assert.equal(next({ cron: '0 0 31 2 *', zone: 'UTC' }, '2026-03-01T00:00:00.000Z'), undefined);
});

test('a schedule that cannot be read is refused with a sentence that names the part', () => {
  const refused = (schedule: unknown, pattern: RegExp): void => {
    assert.throws(() => parseSchedule(schedule as never), (error: unknown) => error instanceof ScheduleError && pattern.test(error.message));
  };
  refused({ cron: '0 7 * *', zone: 'UTC' }, /five fields/);
  refused({ cron: '0 0 7 * * *', zone: 'UTC' }, /five fields/);
  refused({ cron: '60 * * * *', zone: 'UTC' }, /minute.*60/);
  refused({ cron: '0 24 * * *', zone: 'UTC' }, /hour/);
  refused({ cron: '0 0 0 * *', zone: 'UTC' }, /day of the month/);
  refused({ cron: '0 0 * 13 *', zone: 'UTC' }, /month/);
  refused({ cron: '0 0 * * 8', zone: 'UTC' }, /day of the week/);
  refused({ cron: '0 0 * * 5-1', zone: 'UTC' }, /day of the week/);
  refused({ cron: '*/0 * * * *', zone: 'UTC' }, /step/);
  refused({ cron: '@daily', zone: 'UTC' }, /five fields/);
  refused({ cron: '0 7 * * *', zone: 'Mars/Olympus' }, /time zone/);
  refused({ cron: '0 7 * * *' }, /time zone/);
  refused({ every: '0m' }, /longer than zero/);
  refused({ every: '15x' }, /duration/);
  refused({ every: 15 }, /duration/);
  refused({ cron: '0 7 * * *', zone: 'UTC', every: '15m' }, /either/);
  refused({}, /either/);
});

test('the due times between two instants are counted, from a due time through the last before or at the end', () => {
  const hourly = parseSchedule({ cron: '0 * * * *', zone: 'UTC' });
  assert.deepEqual(countDue(hourly, at('2026-12-04T02:00:00.000Z'), at('2026-12-04T04:20:00.000Z'), ANCHOR), { count: 3, last: at('2026-12-04T04:00:00.000Z') });
  assert.deepEqual(countDue(hourly, at('2026-12-04T02:00:00.000Z'), at('2026-12-04T02:00:00.000Z'), ANCHOR), { count: 1, last: at('2026-12-04T02:00:00.000Z') });
  assert.deepEqual(countDue(hourly, at('2026-12-04T02:00:00.000Z'), at('2026-12-04T01:59:00.000Z'), ANCHOR), { count: 0, last: undefined });
  const often = parseSchedule({ every: '1m' });
  assert.equal(countDue(often, ANCHOR + 60_000, ANCHOR + 365 * 24 * 3_600_000, ANCHOR, 100).count, 100, 'the count stops at its cap');
});
