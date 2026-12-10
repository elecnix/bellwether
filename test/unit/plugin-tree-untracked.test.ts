// Tier 1, issue #734: main holds sources, and a release publishes the plugin's
// built tree to the `plugin` branch. Every pull request that committed a
// rebuilt plugin/dist conflicted with every other one that touched src/, so a
// pull request that tracks a file there fails here.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import test from 'node:test';

const repository = path.resolve(import.meta.dirname, '../..');

test('main tracks no file under plugin/dist, because a release publishes that tree to the plugin branch', () => {
  const tracked = execFileSync('git', ['ls-files', '--', 'plugin/dist'], { cwd: repository, encoding: 'utf8' })
    .split('\n')
    .filter(Boolean);
  assert.deepEqual(
    tracked,
    [],
    `plugin/dist is generated and belongs to the plugin branch. Drop it from this branch with: git rm -r --cached plugin/dist && git commit -m "chore: stop tracking plugin/dist"`,
  );
});
