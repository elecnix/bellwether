// A script under scripts/ runs its command only when Node was asked to run that file. Node loads
// the main module from its real path, while process.argv[1] keeps the path the caller gave, so a
// path through a symbolic link names the same file differently. macOS gives every temporary
// directory such a path: /var is a link to /private/var, and /tmp to /private/tmp.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { runsAsScript } from '../../scripts/entry.ts';

const ROOT = path.resolve(import.meta.dirname, '../..');
const ENTRY = path.join(ROOT, 'scripts/entry.ts');

/** A scratch directory and a symbolic link to it, both removed after `fn`. */
function linkedDir(fn: (real: string, link: string) => void): void {
  const real = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-entry-'));
  const link = `${real}-link`;
  fs.symlinkSync(real, link);
  try {
    fn(real, link);
  } finally {
    fs.rmSync(link, { force: true });
    fs.rmSync(real, { recursive: true, force: true });
  }
}

test('a script named through a symbolic link is the file Node runs', () => {
  linkedDir((real, link) => {
    fs.copyFileSync(ENTRY, path.join(real, 'entry.ts'));
    fs.writeFileSync(path.join(real, 'command.ts'), "import { runsAsScript } from './entry.ts';\nif (runsAsScript(import.meta.url)) process.stdout.write('ran');\n");
    const output = execFileSync(process.execPath, ['--disable-warning=ExperimentalWarning', path.join(link, 'command.ts')], { encoding: 'utf8' });
    assert.equal(output, 'ran');
  });
});

test('a module is not the script when Node runs another file, a missing file or none', () => {
  linkedDir((real, link) => {
    const module = path.join(real, 'module.ts');
    fs.writeFileSync(module, '');
    fs.writeFileSync(path.join(real, 'other.ts'), '');
    const url = pathToFileURL(module).href;
    assert.equal(runsAsScript(url, path.join(link, 'module.ts')), true);
    assert.equal(runsAsScript(url, path.join(link, 'other.ts')), false);
    assert.equal(runsAsScript(url, path.join(link, 'absent.ts')), false);
    assert.equal(runsAsScript(url, undefined), false);
  });
});

test('every script under scripts/ decides whether it runs with runsAsScript', () => {
  const scripts = fs.readdirSync(path.join(ROOT, 'scripts')).filter((name) => name.endsWith('.ts') && name !== 'entry.ts');
  const ownCheck = scripts.filter((name) => /process\.argv\[1\]/.test(fs.readFileSync(path.join(ROOT, 'scripts', name), 'utf8')));
  assert.deepEqual(ownCheck, [], `compare process.argv[1] through runsAsScript in scripts/entry.ts, which reads both paths through realpath: ${ownCheck.join(', ')}`);
});
