// Tier 1: a run whose Bellwether channel drops its messages (issue #837). The
// words a parent, a message's reason and doctor read, the session path a
// message no longer takes, and the start that clears the finding.
import assert from 'node:assert/strict';
import test from 'node:test';
import { deafDoctorLine, deafNote, deafReason } from '../../src/core/deaf.ts';
import { RUN_FIELDS } from '../../src/core/incarnation.ts';
import { sessionPathRefusal } from '../../src/core/send.ts';
import type { ChildDeaf } from '../../src/core/types.ts';

const DEAF: ChildDeaf = { at: '2026-12-15T04:26:38.000Z', why: 'its Bellwether channel received its brief twice, and its model read neither copy, while a typed copy started a turn.' };

test('a message to a child whose channel drops its messages takes the pane, with the finding as its reason', () => {
  const inbox = Object.assign(async () => ({ delivered: true as const, via: 'claude-channel' }), {});
  assert.equal(sessionPathRefusal({ kind: 'claude', host: 'local', lastStatus: 'idle' }, inbox as never), undefined, 'a channel with no finding is tried');
  assert.equal(sessionPathRefusal({ kind: 'claude', host: 'local', lastStatus: 'idle', deaf: DEAF }, inbox as never), deafReason(DEAF));
  assert.match(deafReason(DEAF), /^its Bellwether channel drops its messages: its Bellwether channel received its brief twice, .* started a turn$/);
});

test('the spawn reply and doctor name the finding, what causes it and what clears it', () => {
  const note = deafNote({ name: 'twin' }, DEAF);
  assert.match(note, /^twin's Bellwether channel drops its messages: /);
  assert.match(note, /a second --settings that replaced it/);
  assert.match(note, /Bellwether types every later message to twin into its pane, through the pane gate, until a restart starts a new run/);
  const line = deafDoctorLine({ parentId: 'claude-code-parent', childId: 'fake-deaf', name: 'twin', deaf: DEAF });
  assert.match(line, /^deaf: twin \(child fake-deaf\) of session claude-code-parent has a Bellwether channel that drops its messages since 2026-12-15T04:26:38\.000Z: /);
  assert.match(line, /Remove the cause and agent_restart it from its parent\.$/);
});

test('every start clears the finding, because a new run loads its channel again', () => {
  assert.ok((RUN_FIELDS as readonly string[]).includes('deaf'));
});
