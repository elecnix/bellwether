// Tier 1: the allow-list a parent reads before it grants one variable from its
// own environment. Failing closed is the point: no list, or a broken one,
// grants nothing.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { allowRefusal, allowedNames } from '../../src/core/secret-allow.ts';

const file = (body: string | undefined): string => {
  const dir = fs.mkdtempSync(path.join(process.env['TMPDIR'] ?? '/tmp', 'bw-allow-'));
  const target = path.join(dir, 'secrets.json');
  if (body !== undefined) fs.writeFileSync(target, body);
  return target;
};

test('an absent or empty allow-list grants nothing, and says how to add a name', () => {
  const absent = file(undefined);
  assert.deepEqual(allowedNames(absent), []);
  assert.match(allowRefusal('OPENAI_API_KEY', absent) ?? '', /not on the allow-list, which is empty/);
  assert.match(allowRefusal('OPENAI_API_KEY', absent) ?? '', /"names": \["OPENAI_API_KEY"\]/);
  assert.deepEqual(allowedNames(file('{}')), []);
  assert.deepEqual(allowedNames(file('{"names": []}')), []);
  assert.deepEqual(allowedNames(file('not json')), []);
});

test('a listed name passes and an unlisted one names the list', () => {
  const target = file(JSON.stringify({ names: ['OPENAI_API_KEY', 'BENCH_TOKEN'] }));
  assert.deepEqual(allowedNames(target), ['OPENAI_API_KEY', 'BENCH_TOKEN']);
  assert.equal(allowRefusal('BENCH_TOKEN', target), undefined);
  assert.match(allowRefusal('GH_TOKEN', target) ?? '', /names OPENAI_API_KEY, BENCH_TOKEN/);
  // A file that lists something that is not a name allows nothing, rather than trusting it.
  assert.deepEqual(allowedNames(file(JSON.stringify({ names: [1, null, '  '] }))), []);
});
