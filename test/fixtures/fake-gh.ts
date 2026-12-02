// A fake `gh` for the gh-monitor plugin's tests. `writeFakeGh` writes an
// executable named `gh` into a directory. It reads its script from
// `<HOME>/fake-gh.json`, a list of runs, one per start: the lines to print, the
// text for standard error, the exit code, and whether to hang after the lines.
// It appends its arguments to `<HOME>/fake-gh-calls.log`, so a case reads what
// the plugin ran without touching the network.
import fs from 'node:fs';
import path from 'node:path';

export interface FakeGhRun {
  lines: string[];
  stderr?: string;
  exit?: number;
  hang?: boolean;
}

const PROGRAM = `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const home = process.env.HOME;
fs.appendFileSync(path.join(home, 'fake-gh-calls.log'), JSON.stringify(process.argv.slice(2)) + '\\n');
const runs = JSON.parse(fs.readFileSync(path.join(home, 'fake-gh.json'), 'utf8'));
const countFile = path.join(home, 'fake-gh-count');
const n = fs.existsSync(countFile) ? Number(fs.readFileSync(countFile, 'utf8')) : 0;
fs.writeFileSync(countFile, String(n + 1));
const run = runs[Math.min(n, runs.length - 1)];
for (const line of run.lines) process.stdout.write(line + '\\n');
if (run.stderr) process.stderr.write(run.stderr + '\\n');
if (run.hang) setInterval(() => {}, 60000);
else process.stdout.end(() => process.exit(run.exit ?? 0));
`;

/** Write the fake into `binDir` and its script into `home`. */
export function writeFakeGh(binDir: string, home: string, runs: FakeGhRun[]): void {
  fs.mkdirSync(binDir, { recursive: true, mode: 0o700 });
  // A .cjs neighbour would be cleaner, but gh must be found by its bare name on PATH.
  fs.writeFileSync(path.join(binDir, 'gh'), PROGRAM.replace('#!/usr/bin/env node', `#!${process.execPath}`), { mode: 0o700 });
  // The package is an ES module, and the fake uses require: a package.json beside it says CommonJS.
  fs.writeFileSync(path.join(binDir, 'package.json'), '{"type":"commonjs"}\n');
  fs.writeFileSync(path.join(home, 'fake-gh.json'), JSON.stringify(runs));
}

/** The argument lists the fake was called with, oldest first. */
export function fakeGhCalls(home: string): string[][] {
  try {
    return fs.readFileSync(path.join(home, 'fake-gh-calls.log'), 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line) as string[]);
  } catch {
    return [];
  }
}

/** One NDJSON line the way gh monitor writes it, with synthetic values. */
export function ghLine(type: string, message: string, extra: Record<string, unknown> = {}): string {
  return JSON.stringify({ type, pr_label: 'example-owner/example-repo#42', message, pr_url: 'https://github.com/example-owner/example-repo/pull/42', timestamp: '2026-12-02T10:00:00Z', ...extra });
}
