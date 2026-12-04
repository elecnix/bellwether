// A job's schedule: a five-field cron expression in a time zone, or an
// interval, and the next due time after an instant
// (docs/design/scheduled-spawns.md, "The job record"). The daemon computes
// `nextDueAt` here and writes it into the record, so no reader parses cron to
// learn when a job fires next.
//
// A cron expression is read as a wall clock in its zone, the way every cron
// reads one. A wall time the spring change skips fires once, shifted forward by
// the gap, and a wall time the autumn change repeats fires once, the first
// time. That is the "compatible" answer the Temporal proposal names, and it is
// what keeps a job from running twice in an hour or not at all on a day.
import type { JobSchedule } from './schedule-types.ts';

/** A schedule that cannot be read, refused with a sentence that names the part. */
export class ScheduleError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ScheduleError';
  }
}

/** The shortest period a job may have, which `cron_add` states in its reply. */
export const MIN_PERIOD_MS = 5 * 60_000;

/** A period is read as a duration such as `15m`, `1h30m` or `2d`. */
const DURATION = /^(?:(\d+)d)?(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?$/;

interface CronSpec {
  kind: 'cron';
  minutes: ReadonlySet<number>;
  hours: ReadonlySet<number>;
  daysOfMonth: ReadonlySet<number>;
  months: ReadonlySet<number>;
  daysOfWeek: ReadonlySet<number>;
  /** Whether the day field is a bare `*`, which is what makes the other day field decide alone. */
  anyDayOfMonth: boolean;
  anyDayOfWeek: boolean;
  zone: string;
  formatter: Intl.DateTimeFormat;
}

interface EverySpec {
  kind: 'every';
  periodMs: number;
}

export type ParsedSchedule = CronSpec | EverySpec;

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const WEEKDAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];

const formatters = new Map<string, Intl.DateTimeFormat>();

function formatterFor(zone: string): Intl.DateTimeFormat {
  const known = formatters.get(zone);
  if (known) return known;
  let formatter: Intl.DateTimeFormat;
  try {
    formatter = new Intl.DateTimeFormat('en-CA', {
      timeZone: zone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
    });
  } catch {
    throw new ScheduleError(`the time zone ${JSON.stringify(zone)} cannot be read: name a zone such as America/Toronto, or UTC.`);
  }
  formatters.set(zone, formatter);
  return formatter;
}

/** Read a job's schedule, or refuse it with the part that cannot be read. */
export function parseSchedule(schedule: JobSchedule): ParsedSchedule {
  if (typeof schedule !== 'object' || schedule === null) throw new ScheduleError('a job needs either a schedule, as { "cron" and "zone" } or { "every" }, and this job names neither.');
  const record = schedule as { cron?: unknown; zone?: unknown; every?: unknown };
  const hasCron = record.cron !== undefined || record.zone !== undefined;
  const hasEvery = record.every !== undefined;
  if (hasCron && hasEvery) throw new ScheduleError('a job names either a cron expression with its zone or an interval, never both.');
  if (hasEvery) return { kind: 'every', periodMs: parseDuration(record.every) };
  if (!hasCron) throw new ScheduleError('a job needs either a schedule, as { "cron" and "zone" } or { "every" }, and this job names neither.');
  if (typeof record.cron !== 'string') throw new ScheduleError('a cron schedule needs its expression, as "0 7 * * 1-5", and this job names no expression.');
  if (typeof record.zone !== 'string' || !record.zone) throw new ScheduleError('a cron schedule needs a time zone, as {"cron": "0 7 * * 1-5", "zone": "America/Toronto"}.');
  const formatter = formatterFor(record.zone);
  const fields = record.cron.trim().split(/\s+/);
  if (fields.length !== 5) throw new ScheduleError(`a cron expression holds five fields, as "0 7 * * 1-5", and ${JSON.stringify(record.cron)} holds ${fields.length}.`);
  const [minute, hour, dayOfMonth, month, dayOfWeek] = fields as [string, string, string, string, string];
  return {
    kind: 'cron',
    minutes: field(minute, 'minute', 0, 59),
    hours: field(hour, 'hour', 0, 23),
    daysOfMonth: field(dayOfMonth, 'day of the month', 1, 31),
    months: field(month, 'month', 1, 12, MONTHS),
    daysOfWeek: field(dayOfWeek, 'day of the week', 0, 7, WEEKDAYS, (value) => (value === 7 ? 0 : value)),
    anyDayOfMonth: dayOfMonth === '*',
    anyDayOfWeek: dayOfWeek === '*',
    zone: record.zone,
    formatter,
  };
}

/** Read an interval such as `15m` as a period in milliseconds. */
export function parseDuration(value: unknown): number {
  if (typeof value !== 'string') throw new ScheduleError(`an interval is a duration such as "15m", "1h30m" or "2d", and ${JSON.stringify(value)} is not one.`);
  const matched = DURATION.exec(value.trim());
  if (!matched || !matched.slice(1).some((part) => part !== undefined)) throw new ScheduleError(`an interval is a duration such as "15m", "1h30m" or "2d", and ${JSON.stringify(value)} is not one.`);
  const [, days, hours, minutes, seconds] = matched;
  const period = Number(days ?? 0) * 86_400_000 + Number(hours ?? 0) * 3_600_000 + Number(minutes ?? 0) * 60_000 + Number(seconds ?? 0) * 1_000;
  if (period <= 0) throw new ScheduleError(`an interval must be longer than zero, and ${JSON.stringify(value)} is not.`);
  return period;
}

/** One cron field as a set of values, refusing each part a cron would refuse. */
function field(text: string, name: string, min: number, max: number, names: readonly string[] = [], map: (value: number) => number = (value) => value): Set<number> {
  const values = new Set<number>();
  const read = (raw: string): number => {
    const lowered = raw.toLowerCase();
    const named = names.indexOf(lowered);
    if (named >= 0) return named + (name === 'month' ? 1 : 0);
    if (!/^\d+$/.test(lowered)) throw new ScheduleError(`the ${name} field names ${JSON.stringify(raw)}, which is neither a number nor a name from ${min} to ${max}.`);
    const value = Number(lowered);
    if (value < min || value > max) throw new ScheduleError(`the ${name} field names ${raw}, which is outside ${min}-${max}.`);
    return value;
  };
  for (const part of text.split(',')) {
    const [range, stepText, extra] = part.split('/');
    if (range === undefined || range === '' || extra !== undefined) throw new ScheduleError(`the ${name} field names ${JSON.stringify(part)}, which is not a value, a range or a step.`);
    let step = 1;
    if (stepText !== undefined) {
      if (!/^\d+$/.test(stepText) || Number(stepText) === 0) throw new ScheduleError(`the ${name} field asks for a step of ${JSON.stringify(stepText)}, and a step is a number above zero.`);
      step = Number(stepText);
    }
    let from: number;
    let to: number;
    if (range === '*') {
      from = min;
      to = max;
    } else if (range.includes('-')) {
      const [start, end] = range.split('-');
      if (start === undefined || end === undefined || start === '' || end === '') throw new ScheduleError(`the ${name} field names ${JSON.stringify(range)}, which is not a range.`);
      from = read(start);
      to = read(end);
      if (from > to) throw new ScheduleError(`the ${name} field names ${JSON.stringify(range)}, whose start is past its end.`);
    } else {
      from = read(range);
      to = from;
      // `5/15` is `5-max/15`, as every cron reads it.
      if (stepText !== undefined) to = max;
    }
    for (let value = from; value <= to; value += step) values.add(map(value));
  }
  return values;
}

/** The instant a wall-clock time names in its zone. */
function instantOfWall(wall: number, cron: CronSpec): number {
  const first = offsetAt(wall, cron);
  const candidate = wall - first;
  if (offsetAt(candidate, cron) === first) return candidate;
  const second = offsetAt(candidate, cron);
  const other = wall - second;
  if (offsetAt(other, cron) === second) return Math.min(candidate, other);
  // A wall time the change skipped: shift it forward by the gap, which is the
  // instant the pre-change offset gives it.
  return candidate;
}

/** How far the zone's wall clock stands from UTC at an instant, in milliseconds. */
function offsetAt(instant: number, cron: CronSpec): number {
  const parts = cron.formatter.formatToParts(new Date(instant));
  const read = (type: string): number => Number(parts.find((part) => part.type === type)?.value ?? 0);
  const wall = Date.UTC(read('year'), read('month') - 1, read('day'), read('hour'), read('minute'), read('second'));
  return wall - Math.floor(instant / 1_000) * 1_000;
}

/** The wall-clock time after an instant, rounded up to the start of a minute. */
function wallStart(instant: number, cron: CronSpec): number {
  return Math.ceil(instant / 60_000) * 60_000;
}

/** The first wall time at or after `from` that the expression names, or undefined when it names none in eight years. */
function nextWall(cron: CronSpec, from: number): number | undefined {
  let wall = wallStart(from, cron);
  // Eight years covers a date that comes every four, with a Sunday in the way
  // of the next one, and stops a field that never matches from running forever.
  const limit = wall + 8 * 366 * 86_400_000;
  const sortedMinutes = [...cron.minutes].sort((a, b) => a - b);
  const sortedHours = [...cron.hours].sort((a, b) => a - b);
  while (wall <= limit) {
    const date = new Date(wall);
    if (!cron.months.has(date.getUTCMonth() + 1)) {
      wall = Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 1);
      continue;
    }
    if (!dayMatches(cron, date)) {
      wall = Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate() + 1);
      continue;
    }
    const hour = date.getUTCHours();
    if (!cron.hours.has(hour)) {
      const next = sortedHours.find((value) => value > hour);
      wall = next === undefined ? Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate() + 1) : Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate(), next);
      continue;
    }
    const minute = date.getUTCMinutes();
    if (!cron.minutes.has(minute)) {
      const next = sortedMinutes.find((value) => value > minute);
      wall = next === undefined ? Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate(), hour + 1) : Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate(), hour, next);
      continue;
    }
    return wall;
  }
  return undefined;
}

/**
 * Whether a wall day matches. A day of the month and a day of the week, both
 * restricted, match either one, as every cron reads them; a bare `*` leaves the
 * other field to decide alone.
 */
function dayMatches(cron: CronSpec, date: Date): boolean {
  const dayOfMonth = cron.daysOfMonth.has(date.getUTCDate());
  const dayOfWeek = cron.daysOfWeek.has(date.getUTCDay());
  if (cron.anyDayOfMonth && cron.anyDayOfWeek) return true;
  if (cron.anyDayOfMonth) return dayOfWeek;
  if (cron.anyDayOfWeek) return dayOfMonth;
  return dayOfMonth || dayOfWeek;
}

/**
 * The first due time after `after`. An interval's grid starts at `anchor`, the
 * job's creation, so a job keeps its phase across a restart; a cron expression
 * names a wall time, which the zone maps to an instant.
 */
export function nextDue(schedule: ParsedSchedule, after: number, anchor: number): number | undefined {
  if (schedule.kind === 'every') {
    const elapsed = Math.floor((after - anchor) / schedule.periodMs);
    return anchor + Math.max(1, elapsed + 1) * schedule.periodMs;
  }
  // A cron names a wall time, so the search starts at the wall clock the zone
  // shows at `after`, never at `after` read as a wall time itself.
  let from = after + offsetAt(after, schedule);
  for (let attempt = 0; attempt < 400; attempt += 1) {
    const wall = nextWall(schedule, from);
    if (wall === undefined) return undefined;
    const instant = instantOfWall(wall, schedule);
    if (instant > after) return instant;
    // A repeated wall time maps to its first instant, so the same wall time
    // asked again moves past it.
    from = wall + 60_000;
  }
  return undefined;
}

/**
 * The due times from `first` through `last`, at most `cap` of them. The clock
 * uses it to say how many due times one tick stands for and since when.
 */
export function countDue(schedule: ParsedSchedule, first: number, last: number, anchor: number, cap = 1_000): { count: number; last: number | undefined } {
  if (!Number.isFinite(first) || !Number.isFinite(last) || last < first) return { count: 0, last: undefined };
  let count = 0;
  let latest: number | undefined;
  let at = first;
  while (count < cap) {
    latest = at;
    count += 1;
    const next = nextDue(schedule, at, anchor);
    if (next === undefined || next > last) break;
    at = next;
  }
  return { count, last: latest };
}

/** Whether a schedule comes due again at all, which `cron_add` reads before it writes a job. */
export function comesDue(schedule: ParsedSchedule, after: number, anchor: number, before: number): boolean {
  const next = nextDue(schedule, after, anchor);
  return next !== undefined && next < before;
}
