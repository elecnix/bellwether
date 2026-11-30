// Doctor's outbox counts (issue #427, face 3): the one unread number split into
// what a parent was given and never stamped read, what nobody delivered while a
// parent could hear it, and what waits for a parent no session runs. Each line
// carries the age of its oldest entry, and a superseded entry stays out.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { ageText, outboxReport, outboxReportLines, standingOf } from '../../src/core/outbox-report.ts';
import { outboxPath } from '../../src/core/paths.ts';
import type { OutboxEntry } from '../../src/core/types.ts';
import { isolate } from '../fixtures/isolated.ts';

const HOUR = 60 * 60_000;
const DAY = 24 * HOUR;
const NOW = Date.parse('2026-11-30T06:00:00.000Z');
const iso = (ms: number): string => new Date(ms).toISOString();

/** One outbox file, written as the daemon writes it: a JSON list of entries. */
function writeOutbox(parentId: string, entries: Partial<OutboxEntry>[]): void {
  const file = outboxPath(parentId);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const full = entries.map((entry, index) => ({
    receipt: `bw-${parentId}-${index}`,
    childId: entry.childId ?? 'c1',
    name: entry.name ?? 'kid',
    kind: 'pi',
    paneId: 'w1:p2',
    event: entry.event ?? 'idle',
    text: entry.text ?? 'a line',
    at: entry.at ?? iso(NOW - HOUR),
    read: entry.read ?? false,
    ...(entry.deliveredAt ? { deliveredAt: entry.deliveredAt } : {}),
    ...(entry.supersededBy ? { supersededBy: entry.supersededBy } : {}),
  }));
  fs.writeFileSync(file, `${JSON.stringify(full, null, 2)}\n`);
}

test('an entry stands by the fields it carries, and a superseded one stays out of the three counts', () => {
  assert.equal(standingOf({ read: false, deliveredAt: iso(NOW - 25 * DAY) }), 'delivered');
  assert.equal(standingOf({ read: true, deliveredAt: iso(NOW - HOUR) }), 'settled');
  assert.equal(standingOf({ read: false }), 'undelivered');
  // The false null `bw-40b5f6989845`: read, no delivery time, and a newer state named.
  assert.equal(standingOf({ read: true, supersededBy: 'bw-8304337dc25d' }), 'superseded');
});

test("the same four groups come out of a home's outbox files, and the watch parent's events count as delivered", (t) => {
  const space = isolate(t, 'bellwether-outbox-report-');
  // Twelve events a `bellwether watch` parent was given on 2026-11-05, of which it never stamped a read.
  writeOutbox('cli-bootstrap', Array.from({ length: 12 }, () => ({ read: false, deliveredAt: iso(NOW - 25 * DAY) })));
  // Two events nobody delivered, for a parent whose session is connected now.
  writeOutbox('pi-sess-live', [{ childId: 'c2', at: iso(NOW - 9 * HOUR) }, { childId: 'c3', at: iso(NOW - 2 * HOUR) }]);
  // One undelivered event for a parent whose session ended, and the false null the read found.
  writeOutbox('pi-sess-gone', [{ childId: 'c4', at: iso(NOW - 9 * DAY) }, { childId: 'c5', read: true, supersededBy: 'bw-8304337dc25d' }]);
  // A settled entry is read with a delivery time, so it waits on nobody.
  writeOutbox('pi-sess-settled', [{ read: true, deliveredAt: iso(NOW - 3 * HOUR) }]);

  const report = outboxReport({ connected: new Set(['pi-sess-live']), now: NOW });
  assert.equal(report.files, 4);
  assert.deepEqual(report.delivered, { count: 12, parents: ['cli-bootstrap'], oldest: iso(NOW - 25 * DAY) });
  assert.deepEqual(report.attached, { count: 2, parents: ['pi-sess-live'], oldest: iso(NOW - 9 * HOUR) });
  assert.deepEqual(report.away, { count: 1, parents: ['pi-sess-gone'], oldest: iso(NOW - 9 * DAY) });
  assert.deepEqual(report.superseded, { count: 1, parents: ['pi-sess-gone'], oldest: iso(NOW - HOUR) });
  assert.equal(report.settled, 1);
  assert.equal(report.connectedUnknown, false);

  const lines = outboxReportLines({ connected: new Set(['pi-sess-live']), now: NOW });
  assert.equal(lines.length, 4, lines.join('\n'));
  assert.match(lines[0] ?? '', /^warn {2}outbox: 12 delivered and unread, which a parent that never stamps a read leaves, the oldest delivery 2026-11-05T06:00:00\.000Z, 25 days old, in cli-bootstrap$/, lines.join('\n'));
  assert.match(lines[1] ?? '', /^info {2}outbox: 2 undelivered, and a parent session is connected, the oldest event 2026-11-29T21:00:00\.000Z, 9 hours old, in pi-sess-live$/, lines.join('\n'));
  assert.match(lines[2] ?? '', /^warn {2}outbox: 1 undelivered, and no parent session is connected, the oldest event 2026-11-21T06:00:00\.000Z, 9 days old, in pi-sess-gone$/, lines.join('\n'));
  assert.match(lines[3] ?? '', /^info {2}outbox: 1 entry superseded by a newer state, and left out of these counts$/, lines.join('\n'));
});

test('a healthy home gets one line, and one where no daemon listed its sessions does not claim that no parent runs', (t) => {
  const space = isolate(t, 'bellwether-outbox-report-empty-');
  assert.deepEqual(outboxReportLines({ connected: new Set(), now: NOW }), ['ok    outbox: no outbox file under this home']);
  writeOutbox('pi-settled', [{ read: true, deliveredAt: iso(NOW - HOUR) }, { read: true, deliveredAt: iso(NOW - 2 * HOUR) }]);
  assert.deepEqual(outboxReportLines({ connected: new Set(['pi-settled']), now: NOW }), ['ok    outbox: nothing waits, in 1 outbox file, and 2 read entries']);

  writeOutbox('pi-unknown', [{ at: iso(NOW - 3 * HOUR) }]);
  const unknown = outboxReportLines({ connected: new Set(), now: NOW, connectedUnknown: true });
  // The split cannot be told without a daemon's session list, so one line says so instead of claiming no parent runs.
  assert.equal(unknown.length, 2, unknown.join('\n'));
  assert.match(unknown[0] ?? '', /^ok {4}outbox: nothing delivered and unread$/);
  assert.match(unknown[1] ?? '', /^info {2}outbox: 1 undelivered, and no daemon listed its sessions, so whether a parent session is attached cannot be told, the oldest event 2026-11-30T03:00:00\.000Z, 3 hours old, in pi-unknown$/, unknown.join('\n'));
  assert.doesNotMatch(unknown.join('\n'), /no parent session is connected/);
});

test('an age reads in the unit a person uses at that distance', () => {
  assert.equal(ageText(iso(NOW - 20_000), NOW), 'under a minute old');
  assert.equal(ageText(iso(NOW - 2 * 60_000), NOW), '2 minutes old');
  assert.equal(ageText(iso(NOW - HOUR), NOW), '1 hour old');
  assert.equal(ageText(iso(NOW - 9 * HOUR), NOW), '9 hours old');
  assert.equal(ageText(iso(NOW - 25 * DAY), NOW), '25 days old');
  assert.equal(ageText('not a time', NOW), undefined);
});
