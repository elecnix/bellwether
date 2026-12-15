// Tier 1: every read of who holds a parent record goes through
// src/core/holder.ts (docs/design/workflows.md, "A workflow is a holder").
// A workflow's record has no harness and no session, so a direct read of
// `parent.session` would take a workflow for a session with no id. Field names
// can't tell a parent's `session` from a child's, so the gate asks the type
// checker: it copies src/, renames the two fields of ParentRecord in the copy,
// and runs tsgo there. Each error the rename causes is a direct read or
// write of one of them, and only the files below may have one.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { ISOLATION_ROOT } from '../fixtures/isolation.ts';

const ROOT = path.resolve(import.meta.dirname, '../..');

/** The files that may name a parent's `harness` or `session`, each with its reason. */
const ALLOWED: Record<string, string> = {
  'src/core/holder.ts': 'the one reader, which answers who holds a record',
  'src/core/registry.ts': "emptyParent, the one constructor of a session's record",
};

const FIELDS = 'id: string;\n  /**\n   * Who holds the record';

function directUses(probe?: { file: string; text: string }): { file: string; line: number; text: string }[] {
  // tsgo prints each file relative to the directory the kernel reports, which
  // has its links resolved. A copy named through a link, as /tmp is on macOS,
  // would print every error as ../../private/tmp/..., which the pattern below
  // never matches, and the gate would pass with nothing checked.
  const copy = fs.realpathSync(fs.mkdtempSync(path.join(ISOLATION_ROOT, 'holder-reads-')));
  fs.cpSync(path.join(ROOT, 'src'), path.join(copy, 'src'), { recursive: true });
  fs.copyFileSync(path.join(ROOT, 'package.json'), path.join(copy, 'package.json'));
  fs.symlinkSync(path.join(ROOT, 'node_modules'), path.join(copy, 'node_modules'));
  const config = JSON.parse(fs.readFileSync(path.join(ROOT, 'tsconfig.json'), 'utf8')) as { include: string[] };
  fs.writeFileSync(path.join(copy, 'tsconfig.json'), JSON.stringify({ ...config, include: ['src'] }));
  const typesFile = path.join(copy, 'src/core/types.ts');
  const types = fs.readFileSync(typesFile, 'utf8');
  const start = types.indexOf(FIELDS);
  assert.ok(start >= 0, 'ParentRecord in src/core/types.ts starts with its id and its holder, as this gate expects');
  const end = types.indexOf('  host: string;', start);
  const renamed = types.slice(start, end).replace(/\n  harness\?: Harness;/, '\n  renamedHarness?: Harness;').replace(/\n  session\?: string;/, '\n  renamedSession?: string;');
  assert.match(renamed, /renamedHarness/);
  assert.match(renamed, /renamedSession/);
  fs.writeFileSync(typesFile, types.slice(0, start) + renamed + types.slice(end));
  if (probe) fs.writeFileSync(path.join(copy, probe.file), probe.text);
  let out = '';
  try {
    execFileSync(path.join(ROOT, 'node_modules/.bin/tsgo'), ['--noEmit', '-p', path.join(copy, 'tsconfig.json')], { cwd: copy, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  } catch (error) {
    out = String((error as { stdout?: string }).stdout ?? '');
  }
  const uses: { file: string; line: number; text: string }[] = [];
  for (const match of out.matchAll(/^(src\/[^(]+)\((\d+),\d+\): (error TS\d+: .*)$/gm)) {
    uses.push({ file: match[1] ?? '', line: Number(match[2]), text: match[3] ?? '' });
  }
  return uses;
}

test("no file but the holder module reads a parent's harness or session", () => {
  const uses = directUses();
  const outside = uses.filter((use) => !(use.file in ALLOWED));
  assert.deepEqual(
    outside.map((use) => `${use.file}:${use.line} ${use.text}`),
    [],
    "a parent record's holder is read through holderOf, sessionOf or requireSession in src/core/holder.ts, which answer for a workflow's record too",
  );
});

test('the gate sees a direct read, so a clean pass means something', () => {
  const text = "import type { ParentRecord } from './types.ts';\nexport const probe = (parent: ParentRecord): string | undefined => parent.session;\n";
  const uses = directUses({ file: 'src/core/holder-reads-probe.ts', text });
  assert.ok(uses.some((use) => use.file === 'src/core/holder-reads-probe.ts'), 'the probe read is found');
});
