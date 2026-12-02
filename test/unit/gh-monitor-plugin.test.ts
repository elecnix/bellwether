// Tier 1: the packaged gh-monitor plugin's pure parts (plugins/gh-monitor). The
// parameters become gh's arguments and never a flag of their own, each NDJSON
// line becomes one event whose id stays the same when the spool sends it again,
// and the spool keeps every line the daemon has not acknowledged.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { checkManifest } from '../../src/core/watch-plugins.ts';
import { ISOLATION_ROOT } from '../fixtures/isolation.ts';
import { ParamsRefused, Spool, eventFromLine, ghArgs } from '../../plugins/gh-monitor/monitor.js';

type Made = ReturnType<typeof eventFromLine>;
/** The event a line made, or a failure when it made a status or nothing. */
function asEvent(made: Made): Extract<NonNullable<Made>, { kind: string }> {
  assert.ok(made && 'kind' in made, `the line made ${JSON.stringify(made)}, not an event`);
  return made;
}

/** The id a status line takes: the hash of the whole line, as an event's. */
function asStatusId(line: string): string {
  return `gh-${createHash('sha256').update(line).digest('hex').slice(0, 32)}`;
}

const PLUGIN_DIR = path.resolve(import.meta.dirname, '../../plugins/gh-monitor');

test('the manifest passes the daemon’s own check, with plugin/1, gh required and no secret', () => {
  const file = path.join(PLUGIN_DIR, 'plugin.json');
  const manifest = checkManifest(JSON.parse(fs.readFileSync(file, 'utf8')), 'gh-monitor', file);
  assert.equal(manifest.protocol, 'plugin/1');
  assert.deepEqual(manifest.requires, ['gh']);
  assert.deepEqual(manifest.secrets, []);
  assert.deepEqual(manifest.command, ['node', 'main.js']);
});

test('a pull request target becomes gh monitor’s selector with the watch’s instance', () => {
  assert.deepEqual(ghArgs({ target: 'example-owner/example-repo#42' }, { instance: 'bw-w_1', fromBeginning: false }), ['monitor', 'example-owner/example-repo#42', '--instance', 'bw-w_1']);
  assert.deepEqual(ghArgs({ target: 'https://github.com/example-owner/example-repo/pull/7', events: 'merged,closed', interval: 60 }, { instance: 'pr7', fromBeginning: true }), ['monitor', 'https://github.com/example-owner/example-repo/pull/7', '--events', 'merged,closed', '--interval', '60', '--instance', 'pr7', '--from-beginning']);
});

test('an issue and a workflow run go with their repository', () => {
  assert.deepEqual(ghArgs({ repo: 'example-owner/example-repo', issue: 9 }, { instance: 'bw-w_2', fromBeginning: false }), ['monitor', '--repo', 'example-owner/example-repo', '--issue', '9', '--instance', 'bw-w_2']);
  assert.deepEqual(ghArgs({ repo: 'example-owner/example-repo', runId: 123456 }, { instance: 'bw-w_3', fromBeginning: false }), ['monitor', '--repo', 'example-owner/example-repo', '--run-id', '123456', '--instance', 'bw-w_3']);
});

test('parameters that name no target, two targets, or a flag are refused with the reason', () => {
  const opts = { instance: 'bw-w_4', fromBeginning: false };
  assert.throws(() => ghArgs({}, opts), (error: Error) => error instanceof ParamsRefused && /one of target, issue or runId/.test(error.message));
  assert.throws(() => ghArgs({ target: 'example-owner/example-repo#1', issue: 2, repo: 'example-owner/example-repo' }, opts), /only one of target, issue or runId/);
  assert.throws(() => ghArgs({ issue: 2 }, opts), /issue needs repo/);
  assert.throws(() => ghArgs({ target: '--jq=.' }, opts), /target .* starts with a dash/);
  assert.throws(() => ghArgs({ target: 'example-owner/example-repo#1', events: 'merged --exec' }, opts), /events is a comma-separated list/);
  assert.throws(() => ghArgs({ repo: '-R/x', runId: 1 }, opts), /repo is owner\/name/);
});

test('a line becomes one event: its kind is the type, its text the message and detail, its id fixed by the line', () => {
  const line = JSON.stringify({ type: 'new-general-comments', pr_label: 'example-owner/example-repo#42', message: '💬 1 new comment', detail: 'example-user: looks good', pr_url: 'https://github.com/example-owner/example-repo/pull/42', head_sha: 'abc123', timestamp: '2026-12-02T10:00:00Z' });
  const event = asEvent(eventFromLine(line));
  assert.equal(event.kind, 'new-general-comments');
  assert.equal(event.text, '💬 1 new comment\nexample-user: looks good');
  assert.equal(event.at, '2026-12-02T10:00:00Z');
  assert.deepEqual(event.meta, { target: 'example-owner/example-repo#42', url: 'https://github.com/example-owner/example-repo/pull/42', head_sha: 'abc123' });
  assert.match(event.id, /^gh-[0-9a-f]{32}$/);
  assert.equal(asEvent(eventFromLine(line)).id, event.id, 'the same line gives the same id, so a replay from the spool is dropped as a duplicate');
  assert.notEqual(asEvent(eventFromLine(line.replace('10:00:00', '10:05:00'))).id, event.id);
});

test('a degraded line is a status, a first poll says nothing, and a line that is not JSON still arrives', () => {
  const down = JSON.stringify({ type: 'degraded', message: 'GitHub answered 502', timestamp: '2026-12-02T10:00:00Z' });
  const back = JSON.stringify({ type: 'degraded', message: '✅ back', notice: '✅ recovered', timestamp: '2026-12-02T10:00:00Z' });
  assert.deepEqual(eventFromLine(down), { id: asStatusId(down), status: 'degraded', reason: 'GitHub answered 502' });
  assert.deepEqual(eventFromLine(back), { id: asStatusId(back), status: 'ok', reason: '✅ back' });
  // Two status lines in one millisecond keep ids of their own, so the spool drops neither.
  assert.notEqual(eventFromLine(down)?.id, eventFromLine(back)?.id);
  assert.equal(eventFromLine(JSON.stringify({ type: 'first-poll', message: 'Monitoring' })), undefined);
  const plain = asEvent(eventFromLine('not json at all'));
  assert.equal(plain.kind, 'line');
  assert.equal(plain.text, 'not json at all');
});

test('the spool keeps each line until its ack, and a new spool on the same directory gives back the rest in order', () => {
  const dir = fs.mkdtempSync(path.join(ISOLATION_ROOT, 'gh-spool-'));
  const spool = new Spool(dir);
  spool.add('gh-a', 'line a');
  spool.add('gh-b', 'line b');
  spool.add('gh-c', 'line c');
  spool.acked('gh-b');
  assert.deepEqual(new Spool(dir).pending(), [{ id: 'gh-a', line: 'line a' }, { id: 'gh-c', line: 'line c' }]);
  spool.acked('gh-a');
  spool.acked('gh-c');
  assert.deepEqual(new Spool(dir).pending(), []);
  assert.equal((fs.statSync(path.join(dir, 'unacked.ndjson')).mode & 0o777), 0o600);
});
