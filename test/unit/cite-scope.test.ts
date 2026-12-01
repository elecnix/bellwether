// Cite's scope in this repository: a change under `.github/vale/` gives it nothing to review, and code beside it still
// gets reviewed. The settings come from `.github/cite.yml`, which is the file Cite reads, not a copy of it. The script
// and this test come from elecnix/your-attention, where the same scope keeps the copied Vale rules out of the review.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { matches, readCiteConfig, reviewable, skipPattern } from '../../scripts/cite-scope.ts';

const ROOT = path.resolve(import.meta.dirname, '..', '..');
const scope = readCiteConfig(path.join(ROOT, '.github', 'cite.yml'));

describe('Cite leaves the vendored Vale styles out of its scope', () => {
  it('names the styles directory in the file Cite reads from the base ref', () => {
    assert.equal(scope.file, path.join(ROOT, '.github', 'cite.yml'));
    assert.ok(scope.ignore.includes('.github/vale/**'), `paths_ignore holds ${scope.ignore.join(', ')}`);
  });

  it('gives Cite nothing to review when every path is a copied style', () => {
    const files = [
      '.github/vale/styles/ai-tells/HouseStyle.yml',
      '.github/vale/styles/config/scripts/PassiveDensity.tengo',
      '.github/vale/packages.ini',
    ];
    assert.deepEqual(reviewable(files, scope.ignore), []);
    for (const file of files) assert.equal(skipPattern(file, scope.ignore), '.github/vale/**', file);
  });

  it('keeps a code file beside the vendored styles in the review', () => {
    const files = ['.github/vale/styles/noslop/StackedArticles.yml', '.github/cite.yml', 'scripts/vendor-vale-styles.sh', '.github/workflows/ci.yml', 'src/core/retire.ts'];
    assert.deepEqual(reviewable(files, scope.ignore), ['.github/cite.yml', 'scripts/vendor-vale-styles.sh', '.github/workflows/ci.yml', 'src/core/retire.ts']);
  });

  it('does not skip a path that only shares the directory name', () => {
    assert.equal(skipPattern('.github/vale-styles/HouseStyle.yml', scope.ignore), undefined, 'vale-styles/ is another directory');
    assert.equal(skipPattern('.github/vale', scope.ignore), undefined, 'a file named vale is not the directory');
    assert.equal(skipPattern('docs/.github/vale/HouseStyle.yml', scope.ignore), undefined, 'the pattern is anchored to the repository root');
    assert.equal(skipPattern('vendor/.github/vale/HouseStyle.yml', scope.ignore), undefined, 'and it names the .github directory alone');
  });

  it('reads the glob dialect Cite documents', () => {
    // `**` as a whole segment crosses directories and matches zero of them.
    assert.equal(matches('Otp.tla', '**/*.tla'), true);
    assert.equal(matches('model/Otp.tla', '**/*.tla'), true);
    assert.equal(matches('a/b/c.tla', '**/c.tla'), true);
    assert.equal(matches('c.tla', '**/c.tla'), true);
    // One segment stays inside itself.
    assert.equal(matches('Otp.tla', '*.tla'), true);
    assert.equal(matches('model/Otp.tla', '*.tla'), false);
    // A whole-path match, after the cosmetic normalisation.
    assert.equal(matches('/model//Otp.tla', 'model/**'), true);
    assert.equal(matches('./model/./Otp.tla', 'model/**'), true);
    // Braces are literal, and an empty pattern matches nothing.
    assert.equal(matches('a.ts', '*.{ts,js}'), false);
    assert.equal(matches('*.{ts,js}', '*.{ts,js}'), true);
    assert.equal(matches('model/Otp.tla', ''), false);
    assert.equal(matches('model/Otp.tla', '/'), false);
  });

  it('reads a block list whole, with comments and blank lines between its items', () => {
    const block = readCiteConfig(path.join(ROOT, 'test', 'fixtures', 'cite-block.yml'));
    assert.deepEqual(block.ignore, ['model/**', 'docs/vendor/**']);
    assert.equal(skipPattern('model/Otp.tla', block.ignore), 'model/**');
    assert.equal(skipPattern('docs/vendor/x.md', block.ignore), 'docs/vendor/**');
    assert.equal(skipPattern('src/core/inbox.ts', block.ignore), undefined);
  });

  it('keeps a glob escape an escape, so an escaped star matches a star', () => {
    assert.equal(matches('model/*.tla', 'model/\\*.tla'), true, 'an escaped star is a literal star');
    assert.equal(matches('model/Otp.tla', 'model/\\*.tla'), false, 'and not a wildcard');
  });

  it('answers on its exit status whether Cite has anything to review', () => {
    const script = path.join(ROOT, 'scripts', 'cite-scope.ts');
    const run = (...paths: string[]) => {
      const r = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', script, ...paths], { encoding: 'utf8' });
      return { status: r.status, out: r.stdout };
    };
    const onlyStyles = run('.github/vale/styles/ai-tells/HouseStyle.yml', '.github/vale/packages.ini');
    assert.equal(onlyStyles.status, 1, 'every path skipped: nothing to review');
    assert.match(onlyStyles.out, /^skip \.github\/vale\/styles\/ai-tells\/HouseStyle\.yml \(\.github\/vale\/\*\*\)$/m);
    const mixed = run('.github/vale/packages.ini', 'src/core/retire.ts');
    assert.equal(mixed.status, 0, 'one reviewed path means Cite has something to review');
    assert.match(mixed.out, /^review src\/core\/retire\.ts$/m);
    assert.equal(run().status, 0, 'no path asks nothing, and asserts nothing');
    const missing = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', script, '--config', path.join(ROOT, 'test', 'fixtures', 'cite-absent.yml'), '.github/vale/packages.ini'], { encoding: 'utf8' });
    assert.equal(missing.status, 2, 'a config that cannot be read is not "nothing to review"');
    assert.match(missing.stderr, /cite-scope: /);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cite-scope-'));
    const broken = path.join(dir, 'cite.yml');
    fs.writeFileSync(broken, 'paths_ignore: ["[z-a]"]\n');
    const invalid = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', script, '--config', broken, 'src/core/http.ts'], { encoding: 'utf8' });
    fs.rmSync(dir, { recursive: true, force: true });
    assert.equal(invalid.status, 2, 'a pattern that does not compile is a config failure, not an empty scope');
    assert.match(invalid.stderr, /does not compile/);
  });

  it('adds no pattern when the config names none', () => {
    assert.deepEqual(readCiteConfig(path.join(ROOT, 'test', 'fixtures', 'cite-none.yml')).ignore, []);
    assert.deepEqual(reviewable(['model/Otp.tla'], []), ['model/Otp.tla']);
  });
});
