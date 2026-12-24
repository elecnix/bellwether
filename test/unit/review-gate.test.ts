// Tier 1, issue #931. The ruleset requires the `cite` check, and GitHub counts a skipped required job as passed. So a
// pull request that nobody reviewed must end `cite` as a failure. These cases read review.yml and run the shell script
// of the step that decides.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';

const workflow = fs.readFileSync(path.resolve(import.meta.dirname, '../..', '.github/workflows/review.yml'), 'utf8');

/** The lines of one job, from its key to the next job's. */
function job(name: string): string {
  const jobs = workflow.slice(workflow.indexOf('\njobs:\n'));
  const found = jobs.match(new RegExp(`^ {2}${name}:\\n(?:(?: {4}.*)?\\n)*`, 'm'));
  assert.ok(found, `review.yml has no ${name} job`);
  return found[0];
}

/** The job's steps, each as its own block of text. */
function steps(name: string): string[] {
  return (job(name).split(/^ {4}steps:\n/m)[1] ?? '').split(/^(?= {6}- )/m).filter((step) => step.startsWith('      - '));
}

/** The `run: |` script of a step, unindented. */
function script(step: string): string {
  const block = step.split(/^ {8}run: \|\n/m)[1];
  assert.ok(block, `the step has no run script:\n${step}`);
  return block.replace(/^ {10}/gm, '');
}

function gate(present: boolean, headRepo: string) {
  const run = spawnSync('bash', ['-e', '-c', script(steps('cite')[0] ?? '')], {
    encoding: 'utf8',
    env: { PATH: process.env.PATH, KEY_PRESENT: String(present), HEAD_REPO: headRepo, THIS_REPO: 'example/repo' },
  });
  return { status: run.status, out: run.stdout };
}

describe('a pull request with no Cite review does not pass the cite check', () => {
  it('cannot leave cite skipped or green when the model key is missing', () => {
    const cite = job('cite');
    assert.doesNotMatch(cite, /^ {4}(if|needs):/m, 'the cite job can be skipped, and a skipped required check passes');
    assert.doesNotMatch(cite, /continue-on-error/, 'a failed step would leave the check green');
    assert.doesNotMatch(cite, /^ {4}name:/m, 'the ruleset requires the check by the name cite');
    const first = steps('cite')[0] ?? '';
    assert.doesNotMatch(first, /^ {6}(?:- | {2})if:/m, 'the step that refuses must always run');
    for (const line of [
      "KEY_PRESENT: ${{ secrets.REVIEW_MODEL_API_KEY != '' }}",
      'HEAD_REPO: ${{ github.event.pull_request.head.repo.full_name }}',
      'THIS_REPO: ${{ github.repository }}',
    ]) {
      assert.ok(first.includes(`\n          ${line}\n`), `the gate does not bind ${line}`);
    }
    assert.doesNotMatch(workflow, /tool_failure_blocks|dry_run/, 'a failed or dry review would pass');
    const on = workflow.match(/^on:\n(?: .*\n|\n)*/m)?.[0];
    assert.ok(on, 'review.yml has no on: block that this case can read');
    assert.doesNotMatch(on, /paths|branches|types/, 'a filtered pull request would get no review run');

    const { status, out } = gate(false, 'example/repo');
    assert.equal(status, 1, out);
    assert.match(out, /^::error::No Cite review ran: .*REVIEW_MODEL_API_KEY is missing or empty\. .*re-run/);
    assert.equal(out.trim().split('\n').length, 1, out);
  });

  it('fails a pull request from a fork, which Cite does not review', () => {
    for (const head of ['someone/repo', '']) {
      const { status, out } = gate(true, head);
      assert.equal(status, 1, out);
      assert.match(out, /^::error::No Cite review ran: .*fork.*branch in this repository/);
    }
  });

  it('goes on to the review for a branch of this repository when the key is set', () => {
    assert.deepEqual(gate(true, 'example/repo'), { status: 0, out: '' });
  });

  it('hands the key to the review step alone, and never for a fork', () => {
    const holders = steps('cite').filter((step) => step.includes('${{ secrets.REVIEW_MODEL_API_KEY }}'));
    assert.equal(holders.length, 1);
    assert.match(holders[0] ?? '', /^ {8}if: github\.event\.pull_request\.head\.repo\.full_name == github\.repository$/m);
    assert.doesNotMatch(job('preflight'), /secrets\./);
    assert.doesNotMatch(workflow, /actions\/checkout/, 'pull_request_target must not check out the pull request');
  });
});
