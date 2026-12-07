// The prose gate checks README.md, AGENTS.md and every page under docs/, and
// a guard proves that Vale read each tracked page. Issue #94: the CI job once
// linted two files, and nothing noticed that docs/ sat outside it.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { COVERAGE_RULE, coverage, coverageConfig, lint, timedOutRules, timedOutRulesInJson, valeFailure, PROSE_PATHS, RELEASE_BODIES, releaseBodyAlerts, SIGNATURE_CASES, signatureFindings, trackedPages, ValeUnfinished, type ValeOutput, type ValeRun } from '../../scripts/prose.ts';

const root = path.resolve(import.meta.dirname, '../..');

/** The text of one job in a workflow file, from its key to the next job's. */
function jobText(workflow: string, job: string): string {
  const lines = fs.readFileSync(path.join(root, '.github/workflows', workflow), 'utf8').split('\n');
  const start = lines.indexOf(`  ${job}:`);
  assert.ok(start >= 0, `${workflow} has a ${job} job`);
  const end = lines.findIndex((line, index) => index > start && /^ {2}\S/.test(line));
  return lines.slice(start, end < 0 ? undefined : end).join('\n');
}

test('the prose job lints the docs at warning level and runs the coverage guard', () => {
  const job = jobText('ci.yml', 'prose');
  assert.match(job, /run: npm run check:prose\s*$/m, 'the prose job runs the lint');
  assert.match(job, /run: npm run check:prose-coverage\s*$/m, 'the prose job runs the coverage guard');
  assert.doesNotMatch(job, /min_alert_level|minAlertLevel=error/, 'the prose job fails on a warning, the level the pr-body comment reports');
});

// The pr-body check reports its findings in one comment on the pull request
// and stays green, so a finding in a description never blocks a merge. Only a
// checker that could not run fails the job. The action rewrites that comment
// on each push and removes it once the description is clean.
test('the pr-body job reports a finding in a comment and does not fail on it', () => {
  const workflow = fs.readFileSync(path.join(root, '.github/workflows/pr-body.yml'), 'utf8');
  const job = jobText('pr-body.yml', 'pr-body');
  assert.match(job, /uses: elecnix\/gh-pr-body-action@04ee3709a697c24a83a58e3275782e5488ada1fa {2}# v1\.3\.0$/m, 'the action is pinned to the v1.3.0 commit');
  assert.match(job, /^\s+report: comment$/m, 'a finding goes to a comment');
  assert.doesNotMatch(job, /prose-fail/, 'a prose finding does not fail the job');
  assert.match(workflow, /^permissions:\n {2}contents: read\n {2}pull-requests: write$/m, 'the token can write the comment');
  assert.match(workflow, /^ {4}types: \[opened, reopened, synchronize\]$/m, 'an edit to the description does not run the check');
  assert.match(workflow, /^concurrency:\n {2}group: pr-body-\$\{\{ github\.event\.pull_request\.number \}\}\n {2}cancel-in-progress: true$/m, 'a newer push cancels the run it replaces');
});

test('every tracked page under docs/ falls under a path the lint passes to Vale', () => {
  const pages = trackedPages(root);
  assert.ok(pages.includes('docs/harnesses.md'));
  assert.ok(pages.includes('docs/test-briefs/tier3.md'));
  for (const page of pages) {
    assert.ok(PROSE_PATHS.some((entry) => page === entry || page.startsWith(`${entry}/`)), `${page} is outside ${PROSE_PATHS.join(', ')}`);
  }
});

test('the coverage config keeps the repository sections and adds the read rule to each', () => {
  const ini = 'StylesPath = .github/vale/styles\nVocab = Bellwether\n\n[*.md]\nTokenIgnores = (x)\nBasedOnStyles = ai-tells, noslop\n\n[docs/*.txt]\nBasedOnStyles = Vale\n';
  const out = coverageConfig(ini, '/scratch/styles');
  assert.match(out, /^StylesPath = \/scratch\/styles$/m);
  assert.match(out, /^Vocab = Bellwether$/m);
  // The counting run runs the counting rule alone: a prose style's script rule
  // can stop at Vale's 2 s limit on a loaded runner, and the count does not
  // need it (2026-12-07).
  assert.match(out, /^\[\*\.md\]\nTokenIgnores = \(x\)\nBasedOnStyles = BellwetherCoverage$/m);
  assert.match(out, /^\[docs\/\*\.txt\]\nBasedOnStyles = BellwetherCoverage$/m);
  assert.equal(COVERAGE_RULE, 'BellwetherCoverage.Read');
});

const hasVale = spawnSync('vale', ['--version']).status === 0;

/**
 * Runs `body`, and skips the case when Vale stopped a script rule at its own
 * 2 s limit. No setting changes that limit, and a busy machine can end a run
 * that read nothing (issue #527), so the outcome of a case about the prose
 * must not rest on it. `npm run check:prose` fails on the same tree, which is
 * where a rule that can never finish shows up.
 */
function whenValeFinishes(t: TestContext, body: () => void): void {
  try {
    body();
  } catch (error) {
    if (!(error instanceof ValeUnfinished)) throw error;
    t.skip(`Vale stopped ${error.rules.join(', ')} at its 2 s limit on this machine, so it read nothing`);
  }
}

test('the coverage guard names a docs page that the Vale configuration leaves out', { skip: hasVale ? false : 'vale is not on PATH' }, (t) => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-prose-'));
  try {
    fs.mkdirSync(path.join(repo, 'styles'));
    fs.mkdirSync(path.join(repo, 'docs/sub'), { recursive: true });
    for (const file of ['README.md', 'AGENTS.md', 'docs/a.md', 'docs/sub/b.md']) fs.writeFileSync(path.join(repo, file), `# ${file}\n\nA page.\n`);
    const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, stdio: 'ignore' });
    git('init', '-q');
    git('add', '.');

    // A section that matches only the top-level pages leaves docs/ unread.
    fs.writeFileSync(path.join(repo, '.vale.ini'), 'StylesPath = styles\n\n[{README,AGENTS}.md]\nBasedOnStyles = Vale\n');
    whenValeFinishes(t, () => assert.deepEqual(coverage(repo).missing, ['docs/a.md', 'docs/sub/b.md']));

    fs.writeFileSync(path.join(repo, '.vale.ini'), 'StylesPath = styles\n\n[*.md]\nBasedOnStyles = Vale\n');
    whenValeFinishes(t, () => {
      const all = coverage(repo);
      assert.deepEqual(all.missing, []);
      assert.deepEqual(all.checked, ['AGENTS.md', 'README.md', 'docs/a.md', 'docs/sub/b.md']);
    });
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

// The 0.1.5 release pull request failed the pr-body check on the description
// the release script wrote: too many of its sentences opened with "The". Each
// release would have needed a hand edit, so the template is held to the rules.
test('every form of the release description passes the rules the pr-body check applies', { skip: hasVale ? false : 'vale is not on PATH' }, (t) => {
  assert.match(RELEASE_BODIES['release-body-protocol-moves.md']!, /moves from 3 to 4/);
  assert.match(RELEASE_BODIES['release-body-protocol-stays.md']!, /stays the same/);
  assert.doesNotMatch(RELEASE_BODIES['release-body-first-release.md']!, / since /);
  whenValeFinishes(t, () => assert.deepEqual(releaseBodyAlerts(root), []));
});

test('the prose lint reports an alert in a release description', { skip: hasVale ? false : 'vale is not on PATH' }, (t) => {
  const original = RELEASE_BODIES['release-body-protocol-stays.md'];
  RELEASE_BODIES['release-body-protocol-stays.md'] = 'The rule. The check. The text. The body. The line. The word.\n';
  try {
    // The release descriptions alone: this case is about the rules reaching a
    // description the pr-body check reads, and the pages run is what a loaded
    // machine stops at Vale's 2 s (issue #527).
    whenValeFinishes(t, () => assert.ok(releaseBodyAlerts(root).some((alert) => alert.includes('scripts/release.ts prBody: release-body-protocol-stays.md') && alert.includes('SentenceStartRepetition'))));
  } finally {
    RELEASE_BODIES['release-body-protocol-stays.md'] = original!;
  }
});

/**
 * Runs `body` with a stand-in `vale` first on PATH that reports the pages run
 * as a script rule that did not finish, the way a loaded machine ends it
 * (issue #527), and hands every other run to the real Vale. The stub decides
 * the pages run, so this machine's load cannot decide the case.
 */
function withPagesReportedAsTimedOut<T>(body: () => T): T {
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-pages-timeout-'));
  const real = execFileSync('sh', ['-c', 'command -v vale'], { encoding: 'utf8' }).trim();
  fs.writeFileSync(path.join(bin, 'vale'), `#!/bin/sh
for arg in "$@"; do
  if [ "$arg" = docs ]; then
    echo '${TIMEOUT_LINE}' >&2
    exit 2
  fi
done
exec '${real}' "$@"
`, { mode: 0o755 });
  const before = process.env.PATH;
  process.env.PATH = `${bin}${path.delimiter}${before ?? ''}`;
  try {
    return body();
  } finally {
    if (before === undefined) delete process.env.PATH;
    else process.env.PATH = before;
    fs.rmSync(bin, { recursive: true, force: true });
  }
}

// The pages run prints no alert when a script rule stops at its time limit, so
// the release descriptions are the runs that still have something to say. A
// gate that gives up on the first run hides prose it could have read: on
// hawthorne a real alert waited behind this exit and nobody saw it (issue
// #527). The pages the gate could not read are reported as not finished, and
// never as clean.
test('an alert in a release description comes out when the pages run did not finish', { skip: hasVale ? false : 'vale is not on PATH' }, (t) => {
  const original = RELEASE_BODIES['release-body-protocol-stays.md']!;
  RELEASE_BODIES['release-body-protocol-stays.md'] = 'The rule. The check. The text. The body. The line. The word.\n';
  try {
    whenValeFinishes(t, () => {
      const { alerts, unfinished } = withPagesReportedAsTimedOut(() => lint(root));
      assert.ok(alerts.some((alert) => alert.includes('scripts/release.ts prBody: release-body-protocol-stays.md') && alert.includes('SentenceStartRepetition')), alerts.join('\n'));
      assert.deepEqual(unfinished, ['ai-tells-experimental.ContentDuplication'], 'the pages run is reported as one that did not finish');
    });
  } finally {
    RELEASE_BODIES['release-body-protocol-stays.md'] = original;
  }
});

// Agents lost pr-body runs to the em dash that starts their signature
// (issue #138). .vale.ini ignores the signature line, and these cases keep
// that exception from growing into one for any line with an em dash.
test('the signature exception accepts each signature form and no em dash in prose', { skip: hasVale ? false : 'vale is not on PATH' }, (t) => {
  whenValeFinishes(t, () => assert.deepEqual(signatureFindings(root), []));
});

/** The repository's .vale.ini with its TokenIgnores line replaced, in a scratch file. */
function withTokenIgnores(line: string): { config: string; cleanup: () => void } {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-signature-'));
  const ini = fs.readFileSync(path.join(root, '.vale.ini'), 'utf8');
  const stylesPath = path.resolve(root, /^\s*StylesPath\s*=\s*(.+?)\s*$/m.exec(ini)![1]!);
  const config = path.join(scratch, '.vale.ini');
  fs.writeFileSync(config, ini.replace(/^StylesPath = .*$/m, `StylesPath = ${stylesPath}`).replace(/^TokenIgnores = .*$/m, line));
  return { config, cleanup: () => fs.rmSync(scratch, { recursive: true, force: true }) };
}

test('a TokenIgnores that ignores any line starting with an em dash fails the signature cases', { skip: hasVale ? false : 'vale is not on PATH' }, (t) => {
  const { config, cleanup } = withTokenIgnores('TokenIgnores = (?m)^—.*$');
  try {
    whenValeFinishes(t, () => {
      const findings = signatureFindings(root, config);
      for (const name of ['dash-before-unlinked-name.md', 'dash-before-prose.md', 'dash-before-other-link.md']) {
        assert.ok(findings.some((finding) => finding.includes(name) && finding.includes('lets an em dash in prose through')), `${name} is reported`);
      }
      assert.ok(!findings.some((finding) => finding.includes('dash-in-prose.md')), 'an em dash mid-line still fails');
    });
  } finally {
    cleanup();
  }
});

test('a .vale.ini without the signature exception fails the signature cases', { skip: hasVale ? false : 'vale is not on PATH' }, (t) => {
  const { config, cleanup } = withTokenIgnores('');
  try {
    whenValeFinishes(t, () => {
      const rejected = Object.entries(SIGNATURE_CASES).filter(([, { passes }]) => passes).map(([name]) => name);
      const findings = signatureFindings(root, config);
      for (const name of rejected) assert.ok(findings.some((finding) => finding.includes(name) && finding.includes('rejects a signature')), `${name} is reported`);
    });
  } finally {
    cleanup();
  }
});

// The 0.1.6 release worktree had no style packs, and the gate surfaced Vale's
// own E100 after the whole test run (issue #134). The styles are vendored now
// (issue #543), so a missing one is a copy missing from the checkout. The
// error names the check and the directory to run it in, and never asks the
// reader what StylesPath is.
const MISSING_STYLE = "E100 [loadStyles] Runtime error\n\nstyle 'ai-tells' does not exist on StylesPath\n";

test('a missing style reads as a vendored copy that is missing, with the check to run', () => {
  const message = valeFailure('/work/release-0.1.6', 2, MISSING_STYLE);
  assert.match(message, /vendored Vale styles are missing/);
  assert.ok(message.includes('cd /work/release-0.1.6 && scripts/check-vale-styles.sh'), message);
  assert.match(message, /restore \.github\/vale\/styles from git/);
  assert.doesNotMatch(message, /vale sync/, 'nothing downloads a rule');
  assert.match(message, /ai-tells/, 'the message names the missing pack');
  assert.doesNotMatch(message, /E100|loadStyles|StylesPath/, 'the message is the gate\'s, not Vale\'s');
});

test('any other failure to run Vale keeps its own text and does not blame the vendored copy', () => {
  const message = valeFailure('/work/main', 2, 'E100 [.vale.ini] Runtime error\n\nunknown key Bogus\n');
  assert.match(message, /unknown key Bogus/);
  assert.doesNotMatch(message, /check-vale-styles/);
});

test('the lint in a checkout whose vendored styles are missing names the remedy', { skip: hasVale ? false : 'vale is not on PATH' }, () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-unsynced-'));
  try {
    fs.mkdirSync(path.join(repo, 'styles'));
    fs.mkdirSync(path.join(repo, 'docs'));
    for (const file of ['README.md', 'AGENTS.md', 'docs/a.md']) fs.writeFileSync(path.join(repo, file), `# ${file}\n\nA page.\n`);
    fs.writeFileSync(path.join(repo, '.vale.ini'), 'StylesPath = styles\n\n[*.md]\nBasedOnStyles = ai-tells\n');
    assert.throws(() => lint(repo), (error: Error) => {
      assert.ok(error.message.includes(`cd ${repo} && scripts/check-vale-styles.sh`), error.message);
      assert.doesNotMatch(error.message, /loadStyles|StylesPath/);
      return true;
    });
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

// On a fresh machine Vale is absent. The styles come with the checkout, so the
// message gives the install alone.
test('the lint on a machine without Vale names the install, and nothing to fetch', () => {
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-novale-'));
  try {
    fs.symlinkSync(process.execPath, path.join(bin, 'node'));
    const result = spawnSync(path.join(bin, 'node'), ['--disable-warning=ExperimentalWarning', path.join(root, 'scripts/prose.ts'), 'lint'], { cwd: root, encoding: 'utf8', env: { PATH: bin } });
    assert.equal(result.status, 2, result.stderr);
    assert.match(result.stderr, /Install Vale 3\.20\.0/);
    assert.doesNotMatch(result.stderr, /vale sync/, 'the styles are vendored, so nothing is fetched');
    assert.doesNotMatch(result.stderr, /\n\s+at /, 'no stack trace');
  } finally {
    fs.rmSync(bin, { recursive: true, force: true });
  }
});

// On a loaded machine Vale stops the ContentDuplication script rule after its
// built-in 2 s and exits 2, the same code it gives for a broken configuration
// (issue #249). One commit failed at load 20 and passed on a quiet machine.
// The gate runs Vale once more on a timeout and only on a timeout, and when
// the second run times out too, it says the linter did not finish. The cases
// below never let that bound decide an outcome: a stand-in runner reports the
// timeout, and a case that still needs the binary skips when the rule stops
// at that limit (issue #527).
const TIMEOUT_LINE = '/repo/.github/vale/styles/ai-tells-experimental/ContentDuplication.yml:2:E201:ai-tells-experimental.ContentDuplication: did not finish within 2s';

test('a timeout reads from a JSON run too, and only when every alert is one', () => {
  const timeout = (check: string) => ({ Check: check, Message: 'did not finish within 2s' });
  assert.deepEqual(timedOutRulesInJson(JSON.stringify({ 'docs/a.md': [timeout('ai-tells-experimental.ContentDuplication')] })), ['ai-tells-experimental.ContentDuplication']);
  assert.deepEqual(timedOutRulesInJson(JSON.stringify({ 'docs/a.md': [timeout('x.Slow'), { Check: 'ai-tells.EmDashUsage', Message: 'an em dash' }] })), [], 'a timeout beside a finding is not only a timeout');
  assert.deepEqual(timedOutRulesInJson('not json'), []);
  assert.deepEqual(timedOutRulesInJson('{}'), []);
});

test('only a script rule that did not finish reads as a timeout', () => {
  assert.deepEqual(timedOutRules(`${TIMEOUT_LINE}\n`), ['ai-tells-experimental.ContentDuplication']);
  assert.deepEqual(timedOutRules(MISSING_STYLE), [], 'a missing style pack is not a timeout');
  assert.deepEqual(timedOutRules('/repo/styles/x/Rule.yml:2:E201:x.Rule: runtime error: index out of range\n'), [], 'a rule that crashed is not a timeout');
  assert.deepEqual(timedOutRules(`${TIMEOUT_LINE}\nE100 [.vale.ini] Runtime error\n\nunknown key Bogus\n`), [], 'a timeout beside another error is not only a timeout');
  assert.deepEqual(timedOutRules(''), []);
});

/**
 * A stand-in for the Vale binary that answers the pages run with `outcomes`
 * in turn and every other run cleanly. The clock plays no part, so a loaded
 * machine cannot decide a case that uses it (issue #527).
 */
function fakePagesRuns(outcomes: ValeOutput[]): { run: ValeRun; calls: string[][] } {
  const calls: string[][] = [];
  const run: ValeRun = (_root, args) => {
    calls.push(args);
    if (!args.includes('docs')) {
      // The signature run reads the cases named in scripts/prose.ts: the ones
      // that start with dash- hold an em dash in prose, and the rest do not.
      if (args.includes('--output=JSON')) {
        const files = Object.fromEntries(args.filter((arg) => arg.endsWith('.md')).map((file) => [file, path.basename(file).startsWith('dash-') ? [{ Check: 'ai-tells.EmDashUsage', Line: 2 }] : []]));
        return { status: 0, stdout: JSON.stringify(files), stderr: '' };
      }
      return { status: 0, stdout: '', stderr: '' };
    }
    return outcomes[Math.min(calls.filter((call) => call.includes('docs')).length - 1, outcomes.length - 1)]!;
  };
  return { run, calls };
}

const TIMEOUT_RUN: ValeOutput = { status: 2, stdout: '', stderr: `${TIMEOUT_LINE}\n` };

// The retry is what the gate does about a script rule that ran out of time,
// and a case about it needs no clock: the stand-in says the rule did not
// finish once, and the next run answers.
test('a script rule that did not finish runs once more, and the second run decides', () => {
  const { run, calls } = fakePagesRuns([TIMEOUT_RUN, { status: 0, stdout: 'AGENTS.md:3:1:ai-tells.EmDashUsage:an em dash in prose\n', stderr: '' }]);
  const { alerts, unfinished } = lint(root, run);
  assert.equal(calls.filter((call) => call.includes('docs')).length, 2, 'one retry, and no more');
  assert.deepEqual(alerts, ['AGENTS.md:3:1:ai-tells.EmDashUsage:an em dash in prose'], 'the alert the second run reported is the one the gate keeps');
  assert.deepEqual(unfinished, [], 'the pages were read by the second run');
});

test('a pages run that did not finish twice is reported as not read, and invents no alert', () => {
  const { run, calls } = fakePagesRuns([TIMEOUT_RUN]);
  const { alerts, unfinished } = lint(root, run);
  assert.equal(calls.filter((call) => call.includes('docs')).length, 2, 'one retry, and no more');
  assert.deepEqual(alerts, []);
  assert.deepEqual(unfinished, ['ai-tells-experimental.ContentDuplication']);
});

// A run that did not finish is not an alert, and it is not a Vale that cannot
// run either: it has its own exit code, so a reader knows to look at the
// machine rather than at the prose (issue #249). The stand-in never finishes,
// so this case decides the same way on any machine. CI reads the annotation
// that names the run, so the case asks for it here rather than in CI alone.
test('a script rule that never finishes exits 3, names the rule and blames no prose', () => {
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-unfinished-'));
  try {
    fs.writeFileSync(path.join(bin, 'vale'), `#!/bin/sh\necho '${TIMEOUT_LINE}' >&2\nexit 2\n`, { mode: 0o755 });
    const result = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', path.join(root, 'scripts/prose.ts'), 'lint'], { cwd: root, encoding: 'utf8', env: { ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH}`, GITHUB_ACTIONS: 'true' } });
    assert.equal(result.status, 3, 'a run that did not finish exits 3, apart from an alert (1) and a Vale that cannot run (2)');
    const alerts = result.stdout.split('\n').filter((line) => line && !line.startsWith('::error '));
    assert.deepEqual(alerts, [], 'no alert came out of a run that read nothing');
    assert.match(result.stdout, /^::error title=Vale did not finish::/m, 'CI gets one annotation, titled for the run that did not finish');
    assert.match(result.stderr, /the linter did not finish; this says nothing about the prose/);
    assert.match(result.stderr, /ai-tells-experimental\.ContentDuplication/);
    assert.doesNotMatch(result.stderr, /Fix the prose|vale exited 2/);
    assert.doesNotMatch(result.stderr, /\n\s+at /, 'no stack trace');
  } finally {
    fs.rmSync(bin, { recursive: true, force: true });
  }
});
