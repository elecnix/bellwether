// Tier 1: the burst node's quiet window, in the three places that name it.
//
// A burst node is a rented machine, and the quiet window decides when the
// fleet gives it back. The operator decided fifteen minutes on 2026-11-29
// (issue #351), after the design had recommended it and before any code read
// it. The number lives in prose: the constants table a person reads, the
// model's own table, and the constants the checker runs. Nothing in `src/`
// reads any of them yet, so this file is the only thing holding the number in
// place, and it is what fails if a later edit puts forty-five back.
//
// The design and the model cannot share one integer: the model compresses time
// to keep a run to seconds, so a tick is not a minute. What they must share is
// the answer, the page's arithmetic on that answer, and the configs among
// themselves.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

const ROOT = path.resolve(import.meta.dirname, '../..');

/** The cells of the table row whose first cell names `constant`, without the pipes. */
function row(text: string, constant: string): string[] {
  const prefix = `| \`${constant}\``;
  const line = text.split('\n').find((candidate) => candidate.startsWith(prefix));
  assert.ok(line, `no table row for ${constant}`);
  return line.split('|').slice(1, -1).map((cell) => cell.trim());
}

/** One cell of that row, which every table here has. */
function cell(text: string, constant: string, index: number): string {
  const value = row(text, constant)[index];
  assert.ok(value !== undefined, `no cell ${index} for ${constant}`);
  return value;
}

/** A duration as the two pages write it, in minutes. */
function minutes(cell: string): number {
  const match = /^(\d+) (min|h)$/.exec(cell);
  assert.ok(match, `${cell} is not a duration such as "15 min" or "8 h"`);
  return Number(match[1]) * (match[2] === 'h' ? 60 : 1);
}

/** A tick count as the model page writes it. */
function ticks(cell: string): number {
  const match = /^(\d+) ticks?$/.exec(cell);
  assert.ok(match, `${cell} is not a tick count such as "2 ticks"`);
  return Number(match[1]);
}

/** The value one model config gives a constant. */
function constant(config: string, name: string): number {
  const match = new RegExp(`^\\s*${name} = (\\d+)\\s*$`, 'm').exec(config);
  assert.ok(match, `no ${name} in a model config`);
  return Number(match[1]);
}

const design = fs.readFileSync(path.join(ROOT, 'docs/burst.md'), 'utf8');
const modelPage = fs.readFileSync(path.join(ROOT, 'model/Burst.md'), 'utf8');
const configs = fs
  .readdirSync(path.join(ROOT, 'model'))
  .filter((name) => name.startsWith('Burst') && name.endsWith('.cfg'))
  .map((name) => ({ name, text: fs.readFileSync(path.join(ROOT, 'model', name), 'utf8') }));

test('the quiet window is the operator\'s fifteen minutes, on the design page and in the model table', () => {
  assert.equal(minutes(cell(design, 'QUIET_AFTER', 1)), 15, 'docs/burst.md gives the quiet window fifteen minutes (issue #351)');
  assert.equal(minutes(cell(modelPage, 'QUIET_AFTER', 1)), 15, 'model/Burst.md restates the design value the spec checks');
});

test('both pages protect a live child for three quiet windows, and no config shortens the lease below one', () => {
  assert.equal(minutes(cell(design, 'LEASE_BUDGET', 1)), 3 * minutes(cell(design, 'QUIET_AFTER', 1)), 'the lease is three quiet windows');
  assert.equal(ticks(cell(modelPage, 'LEASE_BUDGET', 2)), 3 * ticks(cell(modelPage, 'QUIET_AFTER', 2)), 'the model table keeps that ratio');
  for (const { name, text } of configs) {
    // Four configs run a shorter lease than the design's, to reach the breach
    // they exist for inside the horizon. None may fall below the quiet window,
    // which is the only clock a config is not free to compress away.
    assert.ok(constant(text, 'LEASE_BUDGET') >= constant(text, 'QUIET_AFTER'), `${name} keeps the lease at least the quiet window`);
  }
});

test('the model table and every config give the quiet window one value, and ask at half of it', () => {
  const table = ticks(cell(modelPage, 'QUIET_AFTER', 2));
  for (const { name, text } of configs) {
    assert.equal(constant(text, 'QUIET_AFTER'), table, `${name} runs the quiet window the model page names`);
    assert.equal(constant(text, 'ASK_AFTER') * 2, constant(text, 'QUIET_AFTER'), `${name} asks at half the quiet window`);
  }
});
