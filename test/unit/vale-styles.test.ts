// On #540 `vale sync` could not fetch the ai-tells release twice (issue #543), and the prose jobs failed before they
// read a word. The rules live in .github/vale/styles, so no check needs the network; a missing copy fails once, in a
// sentence that says what is missing and how to restore it, rather than once per document as a missing style. Ported
// from elecnix/your-attention, which vendored the same release for the same failure.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';

const ROOT = path.resolve(import.meta.dirname, '..', '..');
const CHECK = path.join(ROOT, 'scripts', 'check-vale-styles.sh');
const REFRESH = path.join(ROOT, 'scripts', 'vendor-vale-styles.sh');
const STYLES = path.join(ROOT, '.github', 'vale', 'styles');
const STYLE_NAMES = ['ai-tells', 'ai-tells-experimental', 'noslop'];

const read = (file: string): string => fs.readFileSync(path.join(ROOT, file), 'utf8');
const workflow = (name: string): string => read(path.join('.github', 'workflows', `${name}.yml`)).replace(/\r\n/g, '\n');
const rules = (dir: string): string[] => fs.readdirSync(dir).filter((file) => file.endsWith('.yml'));

/** The block of one job in a workflow, from its key to the next job's key. */
const job = (body: string, name: string): string => {
  const start = body.search(new RegExp(`^  ${name}:$`, 'm'));
  assert.ok(start >= 0, `the workflow has no ${name} job`);
  const rest = body.slice(start + 1);
  const next = rest.search(/^ {2}\S/m);
  return next < 0 ? body.slice(start) : body.slice(start, start + 1 + next);
};

/** Runs a program and returns its exit status and both streams. */
const run = (argv: string[], env: NodeJS.ProcessEnv = process.env): { status: number | null; out: string } => {
  const r = spawnSync(argv[0]!, argv.slice(1), { encoding: 'utf8', env });
  return { status: r.status, out: `${r.stdout}${r.stderr}` };
};

describe('the prose rules come from the repository, never from a download', () => {
  it('declares no package in .vale.ini, which is the line that sends vale to the network', () => {
    const ini = read('.vale.ini');
    assert.doesNotMatch(ini, /^\s*Packages\s*=/m, '.vale.ini still declares Packages, so every vale sync downloads it');
    assert.match(ini, /v1\.34\.0/, '.vale.ini does not name the version the vendored ai-tells rules came from');
    assert.match(ini, /vendored/i, '.vale.ini does not say that the styles are vendored');
  });

  it('runs no vale sync in a workflow or a script', () => {
    for (const name of fs.readdirSync(path.join(ROOT, '.github', 'workflows'))) {
      const body = fs.readFileSync(path.join(ROOT, '.github', 'workflows', name), 'utf8');
      assert.doesNotMatch(body, /\bvale\s+sync\b/, `${name} runs vale sync, which would download a package`);
    }
    for (const file of ['scripts/release.ts', 'scripts/prose.ts']) {
      assert.doesNotMatch(read(file), /\['sync'\]|vale sync`/, `${file} still runs or recommends vale sync`);
    }
  });

  it('checks the vendored styles before vale runs, in every job that lints prose', () => {
    assert.match(job(workflow('ci'), 'prose'), /scripts\/check-vale-styles\.sh/, 'the prose job would report a missing style once per file');
    assert.match(job(workflow('pr-body'), 'pr-body'), /scripts\/check-vale-styles\.sh/,
      'the pr-body job lints a body with the same rules, so it fails the same way');
  });

  it('holds the three style directories, with rules in them and in git', () => {
    const tracked = run(['git', '-C', ROOT, 'ls-files', '--', '.github/vale/styles']);
    for (const name of STYLE_NAMES) {
      const dir = path.join(STYLES, name);
      assert.ok(fs.existsSync(dir), `${name} is missing from .github/vale/styles`);
      assert.ok(rules(dir).length > 0, `${name} holds no rule file`);
      assert.match(tracked.out, new RegExp(`\\.github/vale/styles/${name}/`),
        `${name} is not in git, so a fresh clone has no rule and no CI run can fetch one`);
    }
    assert.doesNotMatch(read('.gitignore'), /vale\/styles/, '.gitignore still hides a vendored style from git');
  });

  it('passes on this checkout, and names the directory and the refresh when one is missing', () => {
    assert.equal(run(['bash', CHECK]).status, 0, 'the check fails on the checkout it ships with');

    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vale-styles-'));
    try {
      fs.cpSync(STYLES, root, { recursive: true });
      assert.equal(run(['bash', CHECK, root]).status, 0, 'a whole copy fails the check');

      // One rule file deleted leaves the style directory full of others, so only the digest list catches it.
      fs.rmSync(path.join(root, 'ai-tells', 'ContrastiveNegation.yml'));
      const deleted = run(['bash', CHECK, root]);
      assert.equal(deleted.status, 1, 'a deleted rule file does not fail the check');
      assert.match(deleted.out, /ai-tells\/ContrastiveNegation\.yml does not match the release/, deleted.out);
      fs.cpSync(path.join(STYLES, 'ai-tells', 'ContrastiveNegation.yml'), path.join(root, 'ai-tells', 'ContrastiveNegation.yml'));

      // An edited rule differs from the release that published it.
      fs.appendFileSync(path.join(root, 'ai-tells-experimental', 'PassiveVoice.yml'), '# edited\n');
      const edited = run(['bash', CHECK, root]);
      assert.equal(edited.status, 1, 'an edited rule file does not fail the check');
      assert.match(edited.out, /PassiveVoice\.yml does not match the release: FAILED/, edited.out);
      fs.cpSync(path.join(STYLES, 'ai-tells-experimental', 'PassiveVoice.yml'), path.join(root, 'ai-tells-experimental', 'PassiveVoice.yml'));
      assert.equal(run(['bash', CHECK, root]).status, 0, 'the restored copy fails the check');

      fs.rmSync(path.join(root, 'noslop'), { recursive: true });
      const gone = run(['bash', CHECK, root]);
      assert.equal(gone.status, 1, 'a missing style directory does not fail the check');
      assert.match(gone.out, /noslop is missing/, 'the failure does not name the directory that is missing');
      assert.match(gone.out, /vendor-vale-styles\.sh/, 'the failure does not say how to refresh the vendored copy');

      const tells = path.join(root, 'ai-tells');
      for (const file of rules(tells)) fs.rmSync(path.join(tells, file));
      const empty = run(['bash', CHECK, root]);
      assert.equal(empty.status, 1, 'a style with every rule file deleted does not fail the check');
      assert.match(empty.out, /ai-tells holds no rule file/);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('the vendored rules still load', () => {
  const vale = spawnSync('vale', ['--version'], { encoding: 'utf8' });
  const noVale = vale.status === 0 ? false : 'vale is not installed here, and the prose job runs this check with it';

  it('reports a known rule from each of the three styles', { skip: noVale }, () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vale-load-'));
    try {
      const card = path.join(root, 'card.md');
      fs.writeFileSync(card, [
        '# Making The Inbox Work Better For Everyone',
        '',
        'The validator engine the gate uses rejects the body.',
        '',
        'We delve into the logs.',
        '',
      ].join('\n'));
      const report = run(['vale', '--no-global', '--config', path.join(ROOT, '.vale.ini'), '--output=JSON', card]);
      const checks = Object.values(JSON.parse(report.out) as Record<string, { Check: string }[]>)
        .flat().map((alert) => alert.Check);
      for (const check of ['noslop.StackedArticles', 'ai-tells.OverusedVocabulary', 'ai-tells-experimental.HeadingTitleCase']) {
        assert.ok(checks.includes(check), `${check} did not report, so the vendored rules did not load: ${checks.join(', ')}`);
      }
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('the vendored copy has one pinned version and one way to refresh it', () => {
  it('records a digest for every file the release wrote, and none for this repository\'s own', () => {
    const listed = read(path.join('.github', 'vale', 'packages.sha256')).trim().split('\n').map((line) => line.replace(/^[0-9a-f]{64} {2}/, ''));
    for (const name of ['ai-tells', 'ai-tells-experimental']) {
      for (const file of rules(path.join(STYLES, name))) assert.ok(listed.includes(`${name}/${file}`), `${name}/${file} has no digest`);
    }
    assert.ok(listed.some((file) => file.startsWith('config/scripts/')), 'the scripts the rules load have no digest');
    assert.ok(!listed.some((file) => file.startsWith('noslop/') || file.startsWith('config/vocabularies/')), 'a file of this repository\'s own is pinned as release content');
  });

  it('pins the version .vale.ini names, where no CI job reads it', () => {
    const pin = read(path.join('.github', 'vale', 'packages.ini'));
    const version = /v(\d+\.\d+\.\d+)\/ai-tells\.zip/.exec(pin)?.[1];
    assert.ok(version, '.github/vale/packages.ini does not pin an ai-tells release');
    assert.match(read('.vale.ini'), new RegExp(`v${version.replaceAll('.', '\\.')}`),
      `.vale.ini names another version than the ${version} the refresh fetches`);
    for (const name of ['ai-tells', 'ai-tells-experimental']) {
      assert.match(pin, new RegExp(`${name}\\.zip`), `the refresh would not fetch ${name}`);
    }
    assert.doesNotMatch(pin, /releases\/download\/[^\s,]*noslop/, 'the refresh cannot fetch noslop, which is this repository\'s own style');

    // The release is MIT, which requires its notice with every copy.
    const notice = read(path.join('.github', 'vale', 'LICENSE-ai-tells'));
    assert.match(notice, /^MIT License$/m, 'the vendored copy carries no license');
    assert.match(notice, /Permission is hereby granted/, 'the notice lacks the permission text');
    assert.match(notice, new RegExp(`tbhb/vale-ai-tells v${version.replaceAll('.', '\\.')}`), 'the notice does not name the pinned release');
    assert.match(fs.readFileSync(REFRESH, 'utf8'), /LICENSE-ai-tells/, 'a refresh would not write the notice');
    assert.doesNotMatch(read(path.join('.github', 'vale', 'packages.sha256')), /LICENSE/, 'the notice is not a file the release archives wrote');

    assert.ok(fs.existsSync(REFRESH), 'there is no script to refresh the vendored copy');
    assert.match(fs.readFileSync(REFRESH, 'utf8'), /packages\.ini/, 'the refresh does not read the pinned version');
  });
});

describe('the local patches to vendored rules are applied and checked', () => {
  const patchesDir = path.join(ROOT, '.github', 'vale', 'patches');
  const patches = fs.readdirSync(patchesDir).filter((file) => file.endsWith('.patch'));

  it('commits a patch for the duplicate-content rule and applies every patch when vendoring', () => {
    assert.ok(patches.includes('ContentDuplication.tengo.patch'), 'the fix to ContentDuplication.tengo is not recorded as a patch');
    const refresh = fs.readFileSync(REFRESH, 'utf8');
    assert.match(refresh, /\.github\/vale\/patches/, 'the refresh does not read .github/vale/patches');
    const applied = refresh.indexOf('for patch_file in');
    const digested = refresh.indexOf('packages.sha256"');
    assert.ok(applied >= 0, 'the refresh applies no patch');
    assert.ok(digested >= 0 && applied < digested, 'the refresh records the digests before it applies the patches');
  });

  it('fails the styles check when a patched file is restored from the release alone', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vale-patch-'));
    try {
      fs.cpSync(STYLES, root, { recursive: true });
      assert.equal(run(['bash', CHECK, root]).status, 0, 'the patched copy fails the styles check');
      const patchFile = 'ContentDuplication.tengo.patch';
      const reversed = run(['patch', '-d', root, '-p1', '-R', '-i', path.join(patchesDir, patchFile)]);
      assert.equal(reversed.status, 0, `the patch does not reverse-apply: ${reversed.out}`);
      const unpatched = run(['bash', CHECK, root]);
      assert.equal(unpatched.status, 1, 'a copy without the patch passes the styles check');
      assert.match(unpatched.out, /ContentDuplication\.tengo\.patch is not applied to the vendored styles: FAILED/, unpatched.out);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('the styles check reads sha256sum under the C locale', () => {
  // A machine whose language is French, or any other, sees GNU sha256sum print
  // its own word for a match: Réussi where the script looks for OK. The 0.1.27
  // release stopped there on the release machine, because every vendored file
  // read as a mismatch. CI runs in the C locale, so the failure never showed.
  it('passes on a machine whose locale translates the word sha256sum prints for OK', () => {
    const real = spawnSync('sh', ['-c', 'command -v sha256sum'], { encoding: 'utf8' }).stdout.trim();
    assert.ok(real, 'this case needs a sha256sum to stand in for');
    const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'sha256sum-locale-'));
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vale-styles-'));
    try {
      // The stand-in decides every digest with the real program, and writes the
      // word a translated GNU sha256sum would write for a match. The script must
      // read the C locale's word whatever locale the caller hands it.
      fs.writeFileSync(path.join(bin, 'sha256sum'), [
        '#!/bin/sh',
        'if [ "${LC_ALL:-}" = C ]; then exec "$REAL_SHA256SUM" "$@"; fi',
        'out=$("$REAL_SHA256SUM" "$@"); status=$?',
        'printf \'%s\\n\' "$out" | sed \'s/: OK$/: Réussi/\'',
        'exit "$status"',
        '',
      ].join('\n'), { mode: 0o755 });
      fs.cpSync(STYLES, root, { recursive: true });
      const translated = run(['bash', CHECK, root], {
        ...process.env,
        PATH: `${bin}:${process.env['PATH']}`,
        REAL_SHA256SUM: real,
        LC_ALL: 'fr_FR.UTF-8',
      });
      assert.equal(translated.status, 0, `a translated sha256sum fails the styles check:\n${translated.out}`);
    } finally {
      fs.rmSync(bin, { recursive: true, force: true });
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
