// Tier 1. The ContentDuplication script rule builds its word sets once per
// paragraph and once per sentence, not once per pair it compares (issue #825).
// A loaded runner stopped the release script at Vale's 2 s limit because its
// pair loops rebuilt every set for every pair. These cases count the
// make_word_set calls through an instrumented copy of the script, so the cost
// is a number and never a wall-clock threshold, and they compare the alerts of
// the patched script against the original release script on duplicate fixtures
// and on every page the prose gate lints.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { trackedPages } from '../../scripts/prose.ts';

const ROOT = path.resolve(import.meta.dirname, '..', '..');
const STYLES = path.join(ROOT, '.github', 'vale', 'styles');
const RULE = path.join(STYLES, 'ai-tells-experimental', 'ContentDuplication.yml');
const SCRIPT = path.join(STYLES, 'config', 'scripts', 'ContentDuplication.tengo');
const PATCH = path.join(ROOT, '.github', 'vale', 'patches', 'ContentDuplication.tengo.patch');

const vale = spawnSync('vale', ['--version'], { encoding: 'utf8' });
const noVale = vale.status === 0 ? false : 'vale is not installed here, and the prose job runs these rules with it';

interface Alert {
  Check: string;
  Message: string;
  Line: number;
  Span: [number, number];
}

/** A style directory that loads ContentDuplication alone from `script`. */
function styleDir(root: string, script: string): string {
  const styles = path.join(root, 'styles');
  fs.mkdirSync(path.join(styles, 'only'), { recursive: true });
  fs.mkdirSync(path.join(styles, 'config', 'scripts'), { recursive: true });
  fs.copyFileSync(RULE, path.join(styles, 'only', 'ContentDuplication.yml'));
  fs.writeFileSync(path.join(styles, 'config', 'scripts', 'ContentDuplication.tengo'), script);
  const config = path.join(root, '.vale.ini');
  fs.writeFileSync(config, `StylesPath = ${styles}\nMinAlertLevel = warning\n[*.md]\nBasedOnStyles = only\n`);
  return root;
}

/** Runs Vale with one style directory over `files`, returning alerts by file name. */
function runVale(root: string, files: string[], cwd: string): Record<string, Alert[]> {
  const result = spawnSync('vale', ['--no-global', `--config=${path.join(root, '.vale.ini')}`, '--output=JSON', ...files], {
    cwd,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
  const raw = result.stdout.trim() || '{}';
  const parsed = JSON.parse(raw) as Record<string, Alert[]>;
  const byName: Record<string, Alert[]> = {};
  for (const [key, alerts] of Object.entries(parsed)) {
    byName[path.basename(key)] = alerts;
  }
  return byName;
}

/**
 * The script as the pinned release published it: reverse-applies the
 * repository's patch to the vendored copy, and proves the patch is the only
 * difference by applying it forward again.
 */
function releaseScript(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cd-release-'));
  try {
    const target = path.join(root, 'config', 'scripts', 'ContentDuplication.tengo');
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.copyFileSync(SCRIPT, target);
    const reversed = spawnSync('patch', ['-d', root, '-p1', '-R', '-i', PATCH], { encoding: 'utf8' });
    assert.equal(reversed.status, 0, `the patch does not reverse-apply to the vendored script:\n${reversed.stdout}${reversed.stderr}`);
    const original = fs.readFileSync(target, 'utf8');
    assert.notEqual(original, fs.readFileSync(SCRIPT, 'utf8'), 'the patch changes nothing');
    const forward = spawnSync('patch', ['-d', root, '-p1', '-i', PATCH], { encoding: 'utf8' });
    assert.equal(forward.status, 0, `the patch does not reapply to the release script:\n${forward.stdout}${forward.stderr}`);
    assert.equal(fs.readFileSync(target, 'utf8'), fs.readFileSync(SCRIPT, 'utf8'), 'the patch round trip does not return the vendored script');
    return original;
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

/**
 * A copy of the script that counts every call to make_word_set and reports
 * the total in one extra match at offset 0. The count is the work the script
 * does, independent of how busy the machine is.
 */
function countingScript(script: string): string {
  assert.ok(script.includes('\nmatches := []\n'), 'the script no longer starts with an empty matches list');
  assert.ok(script.includes('\n    make_word_set := func(t) {\n'), 'the script no longer defines make_word_set');
  let out = script.replace('\nmatches := []\n', '\nmatches := []\nbuild_calls := 0\n');
  out = out.replace('\n    make_word_set := func(t) {\n', '\n    make_word_set := func(t) {\n        build_calls += 1\n');
  return `${out}\nmatches = append(matches, {begin: 0, end: 0, message: "word-sets=" + string(build_calls)})\n`;
}

/** A section of `paragraphs` paragraphs, each with `sentences` sentences of 8 distinct words. */
function distinctProse(paragraphs: number, sentences = 2): string {
  const blocks = ['# Fixture', ''];
  for (let p = 0; p < paragraphs; p++) {
    const parts: string[] = [];
    for (let s = 0; s < sentences; s++) {
      const words: string[] = [];
      for (let w = 0; w < 8; w++) words.push(`p${p}s${s}w${w}`);
      const line = words.join(' ');
      parts.push(`${line.charAt(0).toUpperCase()}${line.slice(1)}.`);
    }
    blocks.push(parts.join(' '), '');
  }
  return blocks.join('\n');
}

/** Runs the counting copy of `script` over one Markdown text and returns the reported call count. */
function countWordSetCalls(script: string, text: string): number {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cd-count-'));
  try {
    styleDir(root, countingScript(script));
    const file = path.join(root, 'fixture.md');
    fs.writeFileSync(file, text);
    const alerts = runVale(root, ['fixture.md'], root)['fixture.md'] ?? [];
    if (alerts.some((alert) => /did not finish within/.test(alert.Message))) {
      assert.fail('vale stopped the counting script at its 2 s limit');
    }
    const counted = alerts.find((alert) => alert.Message.startsWith('word-sets='));
    assert.ok(counted, `no count came back: ${JSON.stringify(alerts)}`);
    return Number(counted.Message.slice('word-sets='.length));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

const FIXTURES: Record<string, { text: string; duplicateMatches: number }> = {
  // 12-word paragraphs, one word changed, plus leading and trailing punctuation to trim.
  'paragraph-duplicate.md': {
    text: [
      '# Duplicates',
      '',
      'Alpha beta gamma delta epsilon zeta eta theta iota kappa lambda mu.',
      '',
      '(Alpha beta gamma delta epsilon zeta eta theta iota kappa lambda mu).',
      '',
    ].join('\n'),
    duplicateMatches: 1,
  },
  // 5 of 12 words in common: 5 / 19 is under the 0.60 threshold.
  'paragraph-below-threshold.md': {
    text: [
      '# Unrelated',
      '',
      'Alpha beta gamma delta epsilon zeta eta theta iota kappa lambda mu.',
      '',
      'Alpha beta gamma delta epsilon nu xi omicron pi rho sigma tau upsilon.',
      '',
    ].join('\n'),
    duplicateMatches: 0,
  },
  // A paragraph repeated three times: the second and third are flagged, each once.
  'triple-paragraph.md': {
    text: [
      '# Repeated',
      '',
      'One two three four five six seven eight nine ten eleven twelve.',
      '',
      'One two three four five six seven eight nine ten eleven twelve!',
      '',
      'One two three four five six seven eight nine ten eleven twelve?',
      '',
    ].join('\n'),
    duplicateMatches: 2,
  },
  // Two sentences of one paragraph share 8 of 10 words: 0.80, over the 0.70 threshold.
  'sentence-duplicate.md': {
    text: [
      '# Sentences',
      '',
      'The quick brown fox jumps over the lazy dog. The quick brown fox jumps over the lazy cat. Zebra quokka wombat platypus narwhal axolotl capybara pangolin.',
      '',
    ].join('\n'),
    duplicateMatches: 1,
  },
  // A duplicate pair in each of two sections: each section flags its own copy.
  'cross-section.md': {
    text: [
      '# First',
      '',
      'Mercury venus earth mars jupiter saturn uranus neptune pluto ceres eris haumea.',
      '',
      'Mercury venus earth mars jupiter saturn uranus neptune pluto ceres eris haumea!',
      '',
      '# Second',
      '',
      'Mercury venus earth mars jupiter saturn uranus neptune pluto ceres eris haumea?',
      '',
      'Mercury venus earth mars jupiter saturn uranus neptune pluto ceres eris haumea;',
      '',
    ].join('\n'),
    duplicateMatches: 2,
  },
  // A fenced code block and list items are stripped or skipped; the prose pair after them still matches.
  'code-and-lists.md': {
    text: [
      '# Code',
      '',
      '```text',
      'Red orange yellow green blue indigo violet white black gray pink brown.',
      '',
      'Red orange yellow green blue indigo violet white black gray pink brown.',
      '```',
      '',
      '- Red orange yellow green blue indigo violet white black gray pink brown.',
      '- Red orange yellow green blue indigo violet white black gray pink brown.',
      '',
      'Amber copper bronze silver gold platinum titanium nickel cobalt zinc iron lead.',
      '',
      'Amber copper bronze silver gold platinum titanium nickel cobalt zinc iron lead.',
      '',
    ].join('\n'),
    duplicateMatches: 1,
  },
  // Markdown headings inside the page reset the section; a duplicate across a heading is not one.
  'across-heading.md': {
    text: [
      '# One',
      '',
      'Cedar maple birch pine spruce fir larch aspen willow alder ash elm.',
      '',
      'Comet asteroid meteor planet moon star galaxy nebula quasar pulsar nova.',
      '',
      '## Two',
      '',
      'Cedar maple birch pine spruce fir larch aspen willow alder ash elm!',
      '',
      'Comet asteroid meteor planet moon star galaxy nebula quasar pulsar nova!',
      '',
    ].join('\n'),
    duplicateMatches: 0,
  },
};

describe('the duplicate-content rule builds each word set once', { skip: noVale }, () => {
  it('counts one word set per paragraph and per sentence, not one per pair', () => {
    const script = fs.readFileSync(SCRIPT, 'utf8');
    const small = countWordSetCalls(script, distinctProse(6));
    const large = countWordSetCalls(script, distinctProse(12));
    // 12 paragraphs and 24 qualifying sentences: 36 sets. The release script
    // built 42 here for 6 paragraphs and 156 for 12, which is quadratic.
    assert.equal(large, 36, `12 paragraphs of 2 sentences built ${large} word sets, not the 36 paragraphs and sentences`);
    assert.equal(large, small * 2, `doubling the paragraphs should double the sets: 6 gave ${small}, 12 gave ${large}`);
  });

  it('builds each sentence word set once in a long paragraph', () => {
    const script = fs.readFileSync(SCRIPT, 'utf8');
    // One paragraph of 10 qualifying sentences: 1 paragraph set + 10 sentence sets.
    const sets = countWordSetCalls(script, distinctProse(1, 10));
    assert.equal(sets, 11, `one paragraph of 10 sentences built ${sets} word sets, not 11`);
  });
});

describe('the patched rule finds what the release rule found', { skip: noVale }, () => {
  it('reports the same alerts at the same offsets on duplicate fixtures', () => {
    const original = releaseScript();
    const fixed = fs.readFileSync(SCRIPT, 'utf8');
    assert.notEqual(crypto.createHash('sha256').update(original).digest('hex'), crypto.createHash('sha256').update(fixed).digest('hex'));
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cd-fixtures-'));
    try {
      const releaseDir = styleDir(path.join(root, 'release'), original);
      const fixedDir = styleDir(path.join(root, 'fixed'), fixed);
      const dir = path.join(root, 'docs');
      fs.mkdirSync(dir);
      for (const [name, fixture] of Object.entries(FIXTURES)) fs.writeFileSync(path.join(dir, name), fixture.text);
      const names = Object.keys(FIXTURES);
      const release = runVale(releaseDir, names, dir);
      const patched = runVale(fixedDir, names, dir);
      for (const name of names) {
        const expected = FIXTURES[name]!.duplicateMatches;
        const alerts = patched[name] ?? [];
        assert.ok(!alerts.some((alert) => /did not finish within/.test(alert.Message)), `${name}: vale stopped the rule at its 2 s limit`);
        assert.deepEqual(alerts, release[name] ?? [], `${name}: the patched rule reports different alerts than the release rule`);
        assert.equal(alerts.length, expected, `${name}: expected ${expected} findings, got ${JSON.stringify(alerts)}`);
      }
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('reports the same alerts at the same page offsets on every page the prose gate lints', () => {
    const original = releaseScript();
    const fixed = fs.readFileSync(SCRIPT, 'utf8');
    const pages = trackedPages(ROOT);
    assert.ok(pages.length > 40, `only ${pages.length} pages were found to compare`);
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cd-pages-'));
    try {
      const releaseDir = styleDir(path.join(root, 'release'), original);
      const fixedDir = styleDir(path.join(root, 'fixed'), fixed);
      const chunkDir = path.join(root, 'chunks');
      fs.mkdirSync(chunkDir);

      // The rule splits a page into sections at markdown headings and searches
      // each section on its own. The release script is too slow to finish a
      // whole page like docs/recovery.md inside Vale's 2 s limit, so write each
      // section as a file of its own and map its alerts back to page offsets.
      const heading = /^#{1,6}\s+[^\n]+\n/gm;
      const chunks: Array<{ name: string; page: string; baseOffset: number; baseLine: number }> = [];
      for (const page of pages) {
        const text = fs.readFileSync(path.join(ROOT, page), 'utf8');
        const starts: number[] = [0];
        for (const match of text.matchAll(heading)) {
          const end = (match.index ?? 0) + match[0].length;
          if (end > starts[starts.length - 1]!) starts.push(end);
        }
        for (let index = 0; index < starts.length; index++) {
          const from = starts[index]!;
          const to = index + 1 < starts.length ? starts[index + 1]! : text.length;
          const raw = text.slice(from, to);
          const trimmed = raw.trim();
          if (raw.length === 0 || trimmed.length === 0) continue;
          const leading = raw.length - raw.trimStart().length;
          const baseOffset = from + leading;
          const baseLine = text.slice(0, baseOffset).split('\n').length;
          const name = `chunk-${String(chunks.length).padStart(4, '0')}.md`;
          fs.writeFileSync(path.join(chunkDir, name), trimmed);
          chunks.push({ name, page, baseOffset, baseLine });
        }
      }

      const release = runVale(releaseDir, chunks.map((chunk) => chunk.name), chunkDir);
      const patched = runVale(fixedDir, pages, ROOT);
      const mapped: Record<string, Alert[]> = {};
      for (const chunk of chunks) {
        const alerts = release[chunk.name] ?? [];
        assert.ok(!alerts.some((alert) => /did not finish within/.test(alert.Message)), `${chunk.page} section ${chunk.name}: the release rule timed out`);
        const list = mapped[chunk.page] ?? (mapped[chunk.page] = []);
        for (const alert of alerts) {
          list.push({
            Check: alert.Check,
            Message: alert.Message,
            Line: alert.Line + chunk.baseLine - 1,
            Span: [alert.Span[0] + chunk.baseOffset, alert.Span[1] + chunk.baseOffset],
          });
        }
      }
      const sortKey = (alert: Alert) => `${alert.Span[0]}\u0000${alert.Span[1]}\u0000${alert.Check}\u0000${alert.Line}\u0000${alert.Message}`;
      for (const page of pages) {
        const expected = (mapped[page] ?? []).sort((a, b) => sortKey(a).localeCompare(sortKey(b)));
        const actual = (patched[page] ?? [])
          .map((alert) => ({ Check: alert.Check, Message: alert.Message, Line: alert.Line, Span: alert.Span }))
          .sort((a, b) => sortKey(a).localeCompare(sortKey(b)));
        assert.deepEqual(actual, expected, `${page}: the patched rule reports different alerts than the release rule`);
      }
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
