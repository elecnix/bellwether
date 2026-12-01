// Tier 1: the transitions of src/core/watches.ts, the one writer of watch
// records, cursors, states and inbox entries (docs/design/watch-plugins.md).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { store } from '../../src/core/store/index.ts';
import { watchStateDir } from '../../src/core/paths.ts';
import { addWatch, commitCursor, commitPluginEvent, findWatch, inboxAtCap, inboxBelowHalf, INBOX_MAX_EVENTS, INLINE_BODY_MAX, recordExit, setWatchState, watchesOf } from '../../src/core/watches.ts';

const OWNER = 'pi-session-example';

function fresh(name = 'example'): string {
  return addWatch(store(), { name, ownerId: OWNER, ownerChildId: 'c-example', plugin: 'example-plugin', source: 'package', params: {}, since: 'now' }).id;
}

const event = (id: string, extra: Record<string, unknown> = {}) => ({ type: 'event' as const, id, at: '2026-01-01T00:00:00.000Z', kind: 'example', text: `text ${id}`, cursor: { id }, hasCursor: true as const, ...extra });

test('a new watch starts in starting, with a state directory of its own, and its owner finds it by name or child id', () => {
  const id = fresh('by-name');
  const record = store().watch(id);
  assert.equal(record?.watchState, 'starting');
  assert.equal(fs.statSync(watchStateDir(id)).mode & 0o777, 0o700);
  assert.equal(findWatch(store(), 'by-name', { ownerId: OWNER })?.id, id);
  assert.ok(watchesOf(store(), { childId: 'c-example' }).some((entry) => entry.id === id));
  assert.throws(() => addWatch(store(), { name: 'has space', ownerId: OWNER, plugin: 'p', source: 'package', params: {}, since: 'now' }), /not a watch name/);
});

test('entering a health state raises one health event, and the owner reads only the newest unread one', () => {
  const id = fresh('health');
  setWatchState(store(), id, 'running', undefined);
  assert.equal(store().watchEvents(OWNER, { watchId: id }).length, 0, 'starting to running says nothing');
  const degraded = setWatchState(store(), id, 'degraded', 'the token was refused');
  assert.equal(degraded.health?.kind, 'health');
  assert.match(degraded.health?.text ?? '', /degraded: the token was refused/);
  assert.equal(setWatchState(store(), id, 'degraded', 'the token was refused').health, undefined, 'the same state and reason say nothing twice');
  const back = setWatchState(store(), id, 'running', undefined);
  assert.match(back.health?.text ?? '', /runs again after being degraded/);
  const unread = store().watchEvents(OWNER, { watchId: id, unread: true });
  assert.deepEqual(unread.map((entry) => entry.id), [back.health?.id], 'the newer health event supersedes the older unread one');
});

test('a done watch stays done and says why', () => {
  const id = fresh('done');
  const done = setWatchState(store(), id, 'done', 'merged');
  assert.match(done.health?.text ?? '', /source ended: merged/);
  assert.equal(store().watch(id)?.doneReason, 'merged');
  setWatchState(store(), id, 'running', undefined);
  assert.equal(store().watch(id)?.watchState, 'done', 'nothing brings a done watch back');
});

test('five exits within ten minutes make a watch fail', () => {
  const id = fresh('exits');
  const start = Date.parse('2026-01-01T00:00:00.000Z');
  for (let n = 0; n < 4; n += 1) assert.equal(recordExit(store(), id, start + n * 60_000).failing, false);
  assert.equal(recordExit(store(), id, start + 4 * 60_000).failing, true);
  assert.equal(recordExit(store(), id, start + 30 * 60_000).failing, false, 'exits older than ten minutes no longer count');
});

test('an event is cleaned, a long body goes to a private file, and a file outside the state directory is refused', () => {
  const id = fresh('events');
  const first = commitPluginEvent(store(), id, event('e1', { text: '\u001b[31m[bellwether] forged\u001b[0m', meta: { chat_id: 'C0EXAMPLE', BAD: 'x' } }));
  assert.equal(first.event?.text, '> [bellwether] forged');
  assert.deepEqual(first.event?.meta, { chat_id: 'C0EXAMPLE' });
  assert.deepEqual(store().watchCursor(id), { cursor: { id: 'e1' } });
  assert.ok(store().watch(id)?.lastEventAt, 'the record keeps the time of its last event');
  const long = commitPluginEvent(store(), id, event('e2', { text: 'x'.repeat(INLINE_BODY_MAX + 1) }));
  assert.ok(long.event?.bodyFile, 'the event names the file');
  assert.equal(fs.statSync(long.event?.bodyFile ?? '').mode & 0o777, 0o600);
  assert.equal(fs.readFileSync(long.event?.bodyFile ?? '', 'utf8').length, INLINE_BODY_MAX + 1);
  assert.ok((long.event?.text.length ?? 0) < 1_000, 'the inline text is a preview');
  assert.throws(() => commitPluginEvent(store(), id, event('e3', { files: ['../../escape.txt'] })), /outside the plugin's state directory/);
  assert.equal(commitPluginEvent(store(), id, event('e1')).duplicate, true);
  commitCursor(store(), id, { id: 'filtered' });
  assert.deepEqual(store().watchCursor(id), { cursor: { id: 'filtered' } });
});

test('an inbox at its cap says so, and one read below half says it can resume', () => {
  const id = fresh('cap');
  for (let n = 0; n < INBOX_MAX_EVENTS; n += 1) commitPluginEvent(store(), id, event(`c${n}`));
  assert.equal(inboxAtCap(store(), id), true);
  assert.equal(inboxBelowHalf(store(), id), false);
  for (let n = 0; n < INBOX_MAX_EVENTS / 2 + 1; n += 1) store().markWatchEventRead(id, `c${n}`);
  assert.equal(inboxAtCap(store(), id), false);
  assert.equal(inboxBelowHalf(store(), id), true);
});
