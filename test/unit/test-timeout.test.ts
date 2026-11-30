// Tier 1: every suite the `test` script runs carries a per-test deadline, because
// `node --test` has none of its own and a single hung test otherwise runs forever.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const pkg = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')) as {
  scripts: Record<string, string>;
};

// The suites `npm test` runs, in the order it runs them. A suite added without a
// deadline here is the same defect as one added without the flag.
const SUITES = ['test:unit', 'test:integration', 'test:lab'];

test('every suite npm test runs carries a per-test deadline', () => {
  for (const suite of SUITES) {
    const script = pkg.scripts[suite] ?? '';
    assert.ok(script, `${suite} exists`);
    assert.match(script, /--test-timeout=/, `${suite} bounds each test: ${script}`);
  }
});

test('the deadline can be raised for one run without editing the scripts', () => {
  const unit = pkg.scripts['test:unit'] ?? '';
  assert.match(unit, /--test-timeout=\$\{BELLWETHER_TEST_TIMEOUT_MS:-120000\}/);
});

test('npm test still runs every suite', () => {
  const all = pkg.scripts.test ?? '';
  for (const suite of SUITES) assert.match(all, new RegExp(suite));
});
