// The prose gate, run by the `prose` CI job and by hand.
//
// `lint` runs Vale over README.md, AGENTS.md and docs/ with the repository's
// own .vale.ini, and fails on any alert at warning level or above. That is the
// standard the pr-body check holds a pull request's description to. It reports
// its findings in a comment instead of failing, but the same rules decide them.
//
// `coverage` proves which files Vale read. It runs Vale over the same paths
// with the same configuration plus one rule, BellwetherCoverage.Read, that
// fires once in every file Vale lints, and fails when a tracked page under
// docs/ is not among them. A page that a narrower path list, a glob or a
// section of .vale.ini leaves out shows up here by name (issue #94).
//
// `lint` also renders each form of the release pull request's description
// that `npm run release` writes, and holds it to the same rules. The pr-body
// check reads that description, so a template that fails them would put a
// findings comment on every release pull request.
//
// `lint` last checks the signature exception in .vale.ini against
// SIGNATURE_CASES: each signature form agents write must pass, and each em
// dash in prose must still fail, even on a line that holds a signature link.
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runsAsScript } from './entry.ts';
import { prBody } from './release.ts';
import { FEATURES } from '../src/daemon/features.ts';
import { readNotes } from './release-notes.ts';

// Each note as its file states it. A note that names no pull request lists
// without a number here; the release reads it from the commit that added it.
const BEHAVIORS = readNotes(path.resolve(import.meta.dirname, '..'));

/** What the lint passes to Vale. A directory covers every page under it. */
export const PROSE_PATHS = ['README.md', 'AGENTS.md', 'docs'] as const;

export const COVERAGE_STYLE = 'BellwetherCoverage';
export const COVERAGE_RULE = `${COVERAGE_STYLE}.Read`;

// One alert per file: an occurrence rule over the whole raw file, whose limit
// any file with two non-space characters exceeds. Vale reads max: 0 as no
// limit, so the limit is 1.
const READ_RULE = `extends: occurrence
message: "Vale read this file."
level: suggestion
scope: raw
max: 1
token: '\\S'
`;

/** The Markdown pages the gate must cover: README.md, AGENTS.md and every tracked page under docs/. */
export function trackedPages(root: string): string[] {
  // A git pathspec's * crosses directories, so docs/*.md lists docs/test-briefs/ too.
  const out = execFileSync('git', ['ls-files', '-z', '--', 'README.md', 'AGENTS.md', 'docs/*.md'], { cwd: root, encoding: 'utf8' });
  return out.split('\0').filter(Boolean).sort();
}

/** The repository's configuration with a scratch StylesPath, and the read rule added to every section. */
export function coverageConfig(ini: string, stylesPath: string): string {
  return ini
    .split('\n')
    .map((line) => {
      if (/^\s*StylesPath\s*=/.test(line)) return `StylesPath = ${stylesPath}`;
      // The coverage run counts the files Vale read, so it runs the counting
      // rule alone. Keeping the prose styles would run their script rules
      // again, and a loaded runner stops one at Vale's own 2 s limit, which no
      // setting raises: the coverage step then failed on a rule it does not
      // need (2026-12-07).
      if (/^\s*BasedOnStyles\s*=/.test(line)) return `BasedOnStyles = ${COVERAGE_STYLE}`;
      return line;
    })
    .join('\n');
}

/**
 * The error for a Vale run that could not lint. The styles are vendored in
 * .github/vale/styles (issue #543), so a style Vale cannot find is a copy
 * missing from the checkout. Vale reports that as E100 from loadStyles; the
 * gate names the check to run and the directory instead (issue #134). Any
 * other failure keeps Vale's own text.
 */
export function valeFailure(root: string, status: number | null, output: string): string {
  const missing = [...output.matchAll(/style '([^']+)' does not exist on StylesPath/g)].map((match) => match[1]);
  if (missing.length > 0) {
    return `The vendored Vale styles are missing in ${root}, so the prose gate cannot run (missing: ${[...new Set(missing)].join(', ')}). Run \`cd ${root} && scripts/check-vale-styles.sh\` to see what is missing, restore .github/vale/styles from git, then run the check again.`;
  }
  return `vale exited ${status}: ${output.trim()}`;
}

/**
 * The script rules a Vale run names as stopped at its time limit, when that
 * is the run's only error. Vale stops a script rule after 2 s, a limit no
 * setting changes, and reports it as E201 with "did not finish within", then
 * exits 2, the code it gives for a broken configuration too (issue #249).
 * Any other line, such as a rule that crashed or a missing style pack, makes
 * the run a failure to lint, and the list comes back empty.
 */
/** The same, read from a `--output=JSON` run, whose alerts arrive on stdout. Empty unless every alert is a timeout. */
export function timedOutRulesInJson(stdout: string): string[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return [];
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return [];
  const rules: string[] = [];
  for (const value of Object.values(parsed as Record<string, unknown>)) {
    for (const alert of Array.isArray(value) ? value : [value]) {
      const entry = alert && typeof alert === 'object' ? (alert as Record<string, unknown>) : {};
      const check = typeof entry['Check'] === 'string' ? entry['Check'] : '';
      const message = typeof entry['Message'] === 'string' ? entry['Message'] : '';
      if (!check || !/did not finish within/.test(message)) return [];
      rules.push(check);
    }
  }
  return rules;
}

export function timedOutRules(output: string): string[] {
  const lines = output.split('\n').map((line) => line.trim()).filter(Boolean);
  const rules = lines.map((line) => /:E201:(\S+): did not finish within \S+$/.exec(line)?.[1]);
  return rules.length > 0 && rules.every((rule) => rule !== undefined) ? rules as string[] : [];
}

/**
 * A Vale run that stopped a script rule at its time limit twice. `lint`
 * reports it as a run that did not finish instead of throwing, so the runs
 * after it still read their own prose, and the command fails with this once
 * their alerts are out (issue #527). A run that did not finish never looked
 * at the prose, and the message says so.
 */
export class ValeUnfinished extends Error {
  readonly rules: string[];

  constructor(rules: string[]) {
    const named = [...new Set(rules)];
    super(`vale stopped ${named.join(', ')} at its time limit on two runs in a row, so the linter did not finish; this says nothing about the prose. Any alert printed above came from a run that did finish. Vale gives a script rule 2 s, which a machine under load can miss. Run the check again when the machine is less busy.`);
    this.name = 'ValeUnfinished';
    this.rules = named;
  }
}

/** What one run of Vale reported. */
export interface ValeOutput {
  status: number | null;
  stdout: string;
  stderr: string;
  error?: Error;
}

/**
 * One call to the binary. A case that has to decide what a loaded machine
 * does passes its own, so the clock never decides the case (issue #527).
 */
export type ValeRun = (root: string, args: string[]) => ValeOutput;

/** The Vale on PATH, which is the binary CI pins. */
export const spawnVale: ValeRun = (root, args) => spawnSync('vale', args, { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });

/**
 * One Vale run, tried once more when its only error is a script rule that ran
 * out of time (issue #249). The retry is the gate's own answer to a busy
 * machine, and nothing here bounds how long the binary may take.
 */
export function vale(root: string, args: string[], run: ValeRun = spawnVale): ValeOutput {
  for (let attempt = 1; ; attempt++) {
    const result = run(root, args);
    if (result.error) throw new Error(`vale did not run (${result.error.message}). Install Vale 3.20.0, the version CI pins, then run the check again in ${root}. The styles are in the checkout, so nothing else needs fetching.`);
    // Vale exits 1 when it reports an error-level alert, and 2 when it cannot run or a script rule ran out of time.
    if (result.status === 0 || result.status === 1) return { status: result.status, stdout: result.stdout, stderr: result.stderr };
    // A text run names the rule on stderr; a `--output=JSON` run names it in an
    // alert on stdout, and the coverage step reads that output.
    const text = result.status === 2 ? timedOutRules(result.stderr) : [];
    const rules = text.length > 0 ? text : result.status === 2 ? timedOutRulesInJson(result.stdout) : [];
    if (rules.length === 0) throw new Error(valeFailure(root, result.status, result.stderr.trim() || result.stdout));
    if (attempt > 1) throw new ValeUnfinished(rules);
    console.error(`vale: ${rules.join(', ')} did not finish within 2s, so the gate ran Vale once more.`);
  }
}

/**
 * Every alert at warning level or above, one per line, in the pages and in
 * each release description, and which runs did not finish. One run that did
 * not finish never stops the runs that follow it: an alert the gate can
 * still read is reported, and the pages it could not read are named apart
 * (issue #527).
 */
export function lint(root: string, run: ValeRun = spawnVale): { alerts: string[]; unfinished: string[] } {
  const alerts: string[] = [];
  const unfinished: string[] = [];
  const collect = (read: () => string[]) => {
    try {
      alerts.push(...read());
    } catch (error) {
      if (!(error instanceof ValeUnfinished)) throw error;
      unfinished.push(...error.rules);
    }
  };
  collect(() => vale(root, ['--output=line', '--minAlertLevel=warning', ...PROSE_PATHS], run).stdout.split('\n').filter(Boolean));
  collect(() => releaseBodyAlerts(root, run));
  collect(() => signatureFindings(root, undefined, run));
  return { alerts, unfinished };
}

const BODY = 'One change, and the test that covers it.\n\n';
const AVATAR = 'https://app.avatar-maker.workers.dev/avatar/cc-iron-ibis-35.jpg';

/**
 * Pull request descriptions that hold the em dash, by file name, and whether
 * the pr-body check must accept each one. An agent signs with an em dash
 * before its linked name, so .vale.ini ignores that line and no other.
 */
export const SIGNATURE_CASES: Record<string, { body: string; passes: boolean }> = {
  'signature-avatar.md': { body: `${BODY}— [cc-iron-ibis-35](<${AVATAR}>)\n`, passes: true },
  'signature-avatar-bare-link.md': { body: `${BODY}— [cc-iron-ibis-35](${AVATAR})\n`, passes: true },
  'signature-pi-identity.md': { body: `${BODY}— [ancient-crane-29](https://github.com/elecnix/pi-agent-identity) 🤖\n`, passes: true },
  'signature-pi-name.md': { body: `${BODY}— [rusty-buffalo-56](https://github.com/elecnix/pi-agent-name) 🤖\n`, passes: true },
  'signature-with-trailer.md': { body: `${BODY}— [cc-iron-ibis-35](<${AVATAR}>)\n\n🤖 Generated with [Claude Code](https://claude.com/claude-code)\n`, passes: true },
  // GitHub's web form saves a description with CRLF line endings.
  'signature-crlf.md': { body: `${BODY}— [cc-iron-ibis-35](<${AVATAR}>)\n`.replaceAll('\n', '\r\n'), passes: true },
  'dash-in-prose.md': { body: `${BODY}The fix is small — one line.\n`, passes: false },
  'dash-in-prose-before-avatar.md': { body: `${BODY}The fix is small — see [cc-iron-ibis-35](<${AVATAR}>) for why.\n`, passes: false },
  'dash-after-prose-on-signature-line.md': { body: `${BODY}Done. — [cc-iron-ibis-35](<${AVATAR}>)\n`, passes: false },
  'dash-before-unlinked-name.md': { body: `${BODY}— cc-iron-ibis-35\n`, passes: false },
  'dash-before-prose.md': { body: `${BODY}— channel-delivery, a Claude Code child agent\n`, passes: false },
  'dash-before-other-link.md': { body: `${BODY}— [the design](https://example.com/design)\n`, passes: false },
};

/**
 * Each signature case the configuration at `config` judges wrongly: a
 * signature it rejects, or a line of prose whose em dash it lets through.
 */
export function signatureFindings(root: string, config = path.join(root, '.vale.ini'), run: ValeRun = spawnVale): string[] {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'bellwether-signature-'));
  try {
    const files = Object.entries(SIGNATURE_CASES).map(([name, { body }]) => {
      const file = path.join(scratch, name);
      fs.writeFileSync(file, body);
      return file;
    });
    const { stdout } = vale(root, ['--no-global', `--config=${config}`, '--output=JSON', '--minAlertLevel=warning', ...files], run);
    const alerts = JSON.parse(stdout || '{}') as Record<string, Array<{ Check: string; Line: number }>>;
    const flagged = new Map(Object.entries(alerts).map(([file, list]) => [path.basename(file), list]));
    const findings: string[] = [];
    for (const [name, { passes }] of Object.entries(SIGNATURE_CASES)) {
      const list = flagged.get(name) ?? [];
      if (passes && list.length > 0) findings.push(`scripts/prose.ts SIGNATURE_CASES: ${name}: the pr-body check rejects a signature (${list.map((alert) => `${alert.Check} on line ${alert.Line}`).join(', ')}).`);
      if (!passes && !list.some((alert) => alert.Check === 'ai-tells.EmDashUsage')) findings.push(`scripts/prose.ts SIGNATURE_CASES: ${name}: the pr-body check lets an em dash in prose through. Narrow TokenIgnores in .vale.ini.`);
    }
    return findings;
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}

/** Each form the release pull request's description takes, by the file name its alerts carry. */
export const RELEASE_BODIES: Record<string, string> = {
  'release-body-protocol-moves.md': prBody('0.1.5', '0.1.4', { from: 3, to: 4 }, FEATURES, BEHAVIORS),
  'release-body-protocol-stays.md': prBody('0.1.6', '0.1.5', undefined, FEATURES, BEHAVIORS),
  'release-body-first-release.md': prBody('0.1.0', undefined, undefined, FEATURES, BEHAVIORS),
  // One body per release that features.ts or a note names, so every summary passes Vale.
  ...Object.fromEntries([...new Set([...FEATURES, ...BEHAVIORS].map((entry) => entry.version))].map((version) => [`release-body-features-${version}.md`, prBody(version, undefined, undefined, FEATURES, BEHAVIORS)])),
};

/**
 * The alerts at warning level or above in each release description, checked
 * as the pr-body check checks one: a copy named *.md, with the repository's
 * .vale.ini and no global configuration.
 */
export function releaseBodyAlerts(root: string, run: ValeRun = spawnVale): string[] {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'bellwether-release-body-'));
  try {
    const files = Object.entries(RELEASE_BODIES).map(([name, body]) => {
      const file = path.join(scratch, name);
      fs.writeFileSync(file, body);
      return file;
    });
    const { stdout } = vale(root, ['--no-global', `--config=${path.join(root, '.vale.ini')}`, '--output=line', '--minAlertLevel=warning', ...files], run);
    return stdout.split('\n').filter(Boolean).map((line) => line.split(scratch + path.sep).join('scripts/release.ts prBody: '));
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}

/** The pages Vale read with the repository's configuration, and the tracked pages it did not read. */
export function coverage(root: string, run: ValeRun = spawnVale): { checked: string[]; missing: string[] } {
  const ini = fs.readFileSync(path.join(root, '.vale.ini'), 'utf8');
  const stylesPath = path.resolve(root, /^\s*StylesPath\s*=\s*(.+?)\s*$/m.exec(ini)?.[1] ?? 'styles');
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'bellwether-prose-'));
  try {
    const styles = path.join(scratch, 'styles');
    fs.mkdirSync(path.join(styles, COVERAGE_STYLE), { recursive: true });
    for (const entry of fs.existsSync(stylesPath) ? fs.readdirSync(stylesPath) : []) fs.symlinkSync(path.join(stylesPath, entry), path.join(styles, entry));
    fs.writeFileSync(path.join(styles, COVERAGE_STYLE, 'Read.yml'), READ_RULE);
    const config = path.join(scratch, '.vale.ini');
    fs.writeFileSync(config, coverageConfig(ini, styles));

    const { stdout } = vale(root, [`--config=${config}`, '--output=JSON', '--minAlertLevel=suggestion', ...PROSE_PATHS.filter((entry) => fs.existsSync(path.join(root, entry)))], run);
    const alerts = JSON.parse(stdout || '{}') as Record<string, Array<{ Check: string }>>;
    const checked = Object.entries(alerts)
      .filter(([, list]) => list.some((alert) => alert.Check === COVERAGE_RULE))
      .map(([file]) => path.relative(root, path.resolve(root, file)))
      .sort();
    const missing = trackedPages(root).filter((page) => !checked.includes(page));
    return { checked, missing };
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}

function main(mode: string | undefined): number {
  const root = path.resolve(import.meta.dirname, '..');
  if (mode === 'lint') {
    const { alerts, unfinished } = lint(root);
    for (const alert of alerts) console.log(alert);
    // The alert the gate did read is reported above; a run that did not
    // finish is still its own failure, and says nothing about the prose.
    if (unfinished.length > 0) throw new ValeUnfinished(unfinished);
    if (alerts.length > 0) {
      console.error(`vale: ${alerts.length} alerts at warning level or above in ${PROSE_PATHS.join(', ')} and the release descriptions. Fix the prose; the level stays at warning.`);
      return 1;
    }
    console.log(`vale: no alerts in ${PROSE_PATHS.join(', ')} or in the ${Object.keys(RELEASE_BODIES).length} release descriptions, and the ${Object.keys(SIGNATURE_CASES).length} signature cases hold.`);
    return 0;
  }
  if (mode === 'coverage') {
    const { checked, missing } = coverage(root);
    for (const page of checked) console.log(`read ${page}`);
    if (missing.length > 0) {
      console.error(`vale did not read ${missing.join(', ')}. Make sure ${PROSE_PATHS.join(', ')} and the sections of .vale.ini cover every tracked page.`);
      return 1;
    }
    console.log(`vale read all ${checked.length} files, including every tracked page under docs/.`);
    return 0;
  }
  console.error('usage: node scripts/prose.ts lint|coverage');
  return 2;
}

if (runsAsScript(import.meta.url)) {
  try {
    process.exitCode = main(process.argv[2]);
  } catch (error) {
    // The message names the remedy; a stack trace would bury it.
    console.error(error instanceof Error ? error.message : String(error));
    // A run that did not finish exits 3, apart from an alert (1) and a Vale that cannot run (2),
    // and in CI its annotation carries its own title.
    if (error instanceof ValeUnfinished && process.env.GITHUB_ACTIONS === 'true') console.log(`::error title=Vale did not finish::${error.message}`);
    process.exitCode = error instanceof ValeUnfinished ? 3 : 2;
  }
}
