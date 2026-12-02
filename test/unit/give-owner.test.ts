// Tier 1: a give writes its own fields and nothing else does. The fields are
// `givingTo` and `gifts` on a child record, and `given` on a parent record
// (issue #600). These cases fail on a write or a copy anywhere else.
import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { GIFT_HISTORY, GIVE_FIELDS, giftedHolder, relayGone } from '../../src/core/give.ts';
import { ownerScanner } from '../fixtures/field-owner.ts';

const OWNER = path.join('src', 'core', 'give.ts');

/** Fields of the same name on objects that are not child records. */
const NOT_A_CHILD: Record<string, string> = {};

const SCANNER = ownerScanner({ owner: OWNER, fields: GIVE_FIELDS, notMine: NOT_A_CHILD, literalTypes: ['ChildRecord'] });

test('the scan flags each way a module could write a give without the owner', () => {
  const rules = (source: string): string[] => SCANNER.scanSource('src/core/example.ts', source).map((finding) => finding.rule);
  assert.deepEqual(rules("entry.givingTo = { to: 'p2', from: 'p1', at: 'now' };"), ['write']);
  assert.deepEqual(rules('delete entry.gifts;'), ['write']);
  assert.deepEqual(rules("Object.assign(entry, { gifts: [] });"), ['assign']);
  assert.deepEqual(rules("upsertChild(id, { ...child, givingTo: undefined });"), ['copy']);
  assert.deepEqual(rules("const child: ChildRecord = { id, name, gifts: [] };"), ['literal']);
});

test('the scan leaves reads and the owner alone', () => {
  const rules = (source: string, file = 'src/core/example.ts'): string[] => SCANNER.scanSource(file, source).map((finding) => finding.rule);
  assert.deepEqual(rules('const mark = child.givingTo;'), []);
  assert.deepEqual(rules('if (child.gifts?.length) return;'), []);
  assert.deepEqual(rules("entry.givingTo = { to: 'p2', from: 'p1', at: 'now' };", OWNER), []);
});

test('no file but src/core/give.ts writes a give', () => {
  assert.deepEqual(
    SCANNER.scanAll().map((finding) => `${finding.file}:${finding.line} ${finding.rule}: ${finding.text}`),
    [],
    'a give moves a record through src/core/give.ts, which checks it, writes it and tells both sides',
  );
});

test('a report follows the registry a give left behind, and a lost relay answer is told from a refusal', () => {
  // The history keeps the newest entries and drops the oldest, so a chain of gives cannot grow a record without bound.
  assert.equal(GIFT_HISTORY, 20);
  assert.equal(relayGone({ name: 'RelayAnswerLost' }), true);
  assert.equal(relayGone(new Error('this machine holds no running child')), false);
  assert.equal(giftedHolder({ id: 'p1', harness: 'claude-code', session: 's', host: 'local', cwd: '/', depth: 0, children: [], updatedAt: 'now' }, 'c1'), undefined);
});
