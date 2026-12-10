// Tier 1: which child the daemon judges mute, and the words the parent, the
// child and doctor read about it (issue #552).
import assert from 'node:assert/strict';
import test from 'node:test';
import { judgedForMute, muteDoctorLine, muteText, refusedHelloRemedy } from '../../src/core/mute.ts';
import type { ChildRecord } from '../../src/core/types.ts';

const NOW = Date.parse('2026-12-10T03:00:00.000Z');

function child(extra: Partial<ChildRecord> = {}): ChildRecord {
  const stamp = new Date(NOW - 3_600_000).toISOString();
  return { id: 'fake-mute', name: 'quiet', kind: 'claude', paneId: 'w1:p5', host: 'local', startedAt: stamp, lastStatus: 'idle', statusChangedAt: stamp, depth: 1, lastBusyAt: stamp, ...extra } as ChildRecord;
}

test('a live child on this machine whose harness reports through an adapter is judged', () => {
  assert.equal(judgedForMute(child(), NOW), 'judge');
  assert.equal(judgedForMute(child({ kind: 'pi' }), NOW), 'judge');
});

test('an exited, far, already mute or adapterless child is left alone', () => {
  assert.equal(judgedForMute(child({ exitedAt: new Date(NOW).toISOString() }), NOW), 'skip');
  assert.equal(judgedForMute(child({ host: 'far-box' }), NOW), 'skip');
  assert.equal(judgedForMute(child({ mute: { at: new Date(NOW).toISOString(), why: 'x', lost: [] } }), NOW), 'skip');
  assert.equal(judgedForMute(child({ kind: 'fake-unknown-harness' }), NOW), 'skip');
  assert.equal(judgedForMute(child({ origin: 'adopt', noAdapter: { at: new Date(NOW).toISOString(), reason: 'none loaded' } } as Partial<ChildRecord>), NOW), 'skip', 'its parent read the missing adapter at the adoption');
});

test('a child in the middle of a start or a restart is judged later', () => {
  assert.equal(judgedForMute(child({ startingUntil: new Date(NOW + 10_000).toISOString() }), NOW), 'later');
  assert.equal(judgedForMute(child({ startingUntil: new Date(NOW - 10_000).toISOString() }), NOW), 'judge', 'a hold that ended does not count');
  assert.equal(judgedForMute(child({ restartRequestedAt: new Date(NOW).toISOString() }), NOW), 'later');
});

test("the parent's text names the child, what it lost and the remedy", () => {
  const text = muteText(child(), { at: 'then', why: 'its adapter\'s hello was refused', lost: ['parent_report', 'request_retirement'] }, true);
  assert.match(text, /^quiet \(child fake-mute\) cannot report: its adapter's hello was refused\./);
  assert.match(text, /parent_report, request_retirement/);
  assert.match(text, /typed into its pane/);
  assert.match(text, /agent_restart quiet/);
  assert.match(text, /bellwether report --child fake-mute/);
  assert.doesNotMatch(muteText(child(), { at: 'then', why: 'w', lost: [] }, false), /typed/, 'a session that still takes messages is not said to need typing');
});

test("the refusal a child reads keeps the daemon's text first and adds the remedy", () => {
  const remedy = refusedHelloRemedy('9.9.9', 'fake-mute');
  assert.match(`the parent needs a session, cwd, host and herdr socket${remedy}`, /^the parent needs a session, cwd, host and herdr socket\. This Bellwether adapter predates this daemon \(Bellwether 9\.9\.9\)/);
  assert.match(remedy, /agent_restart/);
  assert.match(remedy, /bellwether report --child fake-mute/);
  assert.match(refusedHelloRemedy('9.9.9', undefined), /--child <your child id>/);
});

test('doctor prints one line per mute child, by name', () => {
  assert.equal(muteDoctorLine({ parentId: 'claude-code-p', childId: 'fake-mute', name: 'quiet', mute: { at: 'then', why: 'no adapter said hello', lost: ['parent_report'] } }), 'mute: quiet (child fake-mute) of session claude-code-p cannot report since then: no adapter said hello. agent_restart from its parent restores parent_report.');
});
