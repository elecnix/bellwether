// Tier 1: what a teleport checks in the source pane of an adopted child
// before it closes that pane (issue #858): the pane holds the child's
// session, the harness runs in the foreground, the input box holds no unsent
// text, and the reply names what each flag that lifted a check cost.
import assert from 'node:assert/strict';
import test from 'node:test';
import { adoptedCloseNote, closedPaneLine, paneDraftRefusal, paneForegroundRefusal, paneSessionRefusal, shortenLine, stayedPanes } from '../../src/core/adopted-pane.ts';
import { LOCAL_HOST } from '../../src/core/machine.ts';

const base = { childName: 'worker', paneId: 'w1:p3', source: LOCAL_HOST };

test('the close note says the pane closes alone and what becomes of its tab, for one, several and no other panes', () => {
  assert.equal(adoptedCloseNote('w1:p3', 0), 'A teleport closes pane w1:p3, which Bellwether did not open, and not the tab its adoption recorded; that tab holds no other pane, so it closes with its last pane.');
  assert.equal(adoptedCloseNote('w1:p3', 1), 'A teleport closes pane w1:p3, which Bellwether did not open, and not the tab its adoption recorded: the other 1 pane of that tab stays open.');
  assert.equal(adoptedCloseNote('w1:p3', 3), 'A teleport closes pane w1:p3, which Bellwether did not open, and not the tab its adoption recorded: the other 3 panes of that tab stay open.');
  assert.match(adoptedCloseNote('w1:p3', undefined), /closes only pane w1:p3, which Bellwether did not open, and not the tab its adoption recorded, so any other pane of that tab stays open\./);
  assert.equal(stayedPanes(0), 'no other pane of its tab stayed open');
  assert.equal(stayedPanes(1), '1 other pane of its tab stayed open');
  assert.equal(stayedPanes(2), '2 other panes of its tab stayed open');
});

test('a pane that holds another session, or none, refuses and quotes the pane and the session herdr reports', () => {
  assert.equal(paneSessionRefusal({ ...base, session: 'sess-1', agents: { inPane: true, reported: 'sess-1', holds: true }, stayed: 1 }), undefined, 'the same session passes');
  const other = paneSessionRefusal({ ...base, session: 'sess-1', agents: { inPane: true, reported: 'sess-9', holds: false }, stayed: 2 });
  assert.match(other ?? '', /^herdr on this machine reports session sess-9 in pane w1:p3, where worker's record names session sess-1\. herdr reuses pane ids, so that pane may run another session now, and Bellwether closes it only for the session its record names\. A teleport closes pane w1:p3, which Bellwether did not open, and not the tab its adoption recorded: the other 2 panes of that tab stay open\.$/);
  assert.match(paneSessionRefusal({ ...base, source: 'box', session: 'sess-1', agents: { inPane: true, holds: false } }) ?? '', /herdr on machine box reports no session in pane w1:p3/);
  assert.match(paneSessionRefusal({ ...base, session: 'sess-1', agents: { inPane: false, holds: false } }) ?? '', /lists no agent in pane w1:p3, which worker's adopted record names for session sess-1/);
  assert.match(paneSessionRefusal({ ...base, session: 'sess-1', agents: { error: 'socket closed', holds: false } }) ?? '', /Bellwether could not read herdr's agent list on this machine to see which session runs in pane w1:p3, which worker's adopted record names for session sess-1: socket closed\./);
});

test('a foreground that is a shell, no process, or another program refuses, and the harness binary or a route launcher passes', () => {
  const info = { shellPid: 100, foregroundGroup: 200 };
  const facts = { ...base, info, argv: [['claude', '--resume', 'sess-1']], binary: 'claude', routed: false, stayed: 1 };
  assert.equal(paneForegroundRefusal(facts), undefined);
  assert.equal(paneForegroundRefusal({ ...facts, argv: [['/usr/local/bin/claude']] }), undefined, 'a path to the harness binary is the harness');
  assert.equal(paneForegroundRefusal({ ...facts, argv: [['example-router', 'claude', '--resume', 'sess-1']], routed: true }), undefined, 'a launcher from the routes file runs the harness behind it');
  const shell = paneForegroundRefusal({ ...facts, info: { shellPid: 100, foregroundGroup: 100 }, argv: [['/bin/bash']] });
  assert.match(shell ?? '', /^worker's pane w1:p3 on this machine shows a shell in the foreground at its prompt, not the harness, so the harness may have stopped short of running\. Closing that pane would end the other program and could leave the harness alive, while the copy starts on the destination beside a live original\./);
  assert.match(shell ?? '', /the other 1 pane of that tab stays open\.$/);
  const tmux = paneForegroundRefusal({ ...facts, argv: [['tmux', 'attach-session', '-t', 'work']] });
  assert.match(tmux ?? '', /runs `tmux attach-session -t work` in its foreground, which is neither the claude harness binary nor a launcher from the routes file, so the harness may be running inside another program, such as a terminal multiplexer/);
  assert.match(paneForegroundRefusal({ ...facts, argv: [] }) ?? '', /reports no foreground process in herdr's process info/);
  const none = paneForegroundRefusal({ ...base, info: undefined, why: 'pane_not_found', argv: [], binary: 'claude', routed: false });
  assert.match(none ?? '', /could not be read for its foreground process: pane_not_found\./);
  const pi = paneForegroundRefusal({ ...facts, argv: [['node', '/usr/lib/pi']], binary: 'pi' });
  assert.match(pi ?? '', /which is neither the pi harness binary nor a launcher/);
});

test('the input box must show no unsent text: a suggestion or an empty box passes, a draft or an unreadable box refuses, and the refusal points at the flag or the parent', () => {
  assert.equal(paneDraftRefusal({ ...base, box: { state: 'EMPTY' } }), undefined);
  assert.equal(paneDraftRefusal({ ...base, box: { state: 'GHOST' } }), undefined, 'a suggestion the harness drew faint is not a draft');
  const draft = paneDraftRefusal({ ...base, box: { state: 'DRAFT', text: 'half a sentence' }, stayed: 0 });
  assert.match(draft ?? '', /^worker's input box in pane w1:p3 on this machine holds text nobody sent, and closing the pane would throw it away\. Bellwether never types into a box that shows text: its owner sends or clears that text in the pane on that machine, or you pass close_adopted: true to close the pane anyway\./);
  assert.match(draft ?? '', /that tab holds no other pane, so it closes with its last pane\.$/);
  const self = paneDraftRefusal({ ...base, source: 'box', box: { state: 'DRAFT', text: 'x' }, by: 'self' });
  assert.match(self ?? '', /on machine box holds text nobody sent.*ask your parent to pass close_adopted: true with agent_teleport\./);
  const unknown = paneDraftRefusal({ ...base, box: { state: 'unknown', why: 'the screen shows no input box' } });
  assert.match(unknown ?? '', /Bellwether could not read worker's input box in pane w1:p3 on this machine: the screen shows no input box\. It cannot tell whether the box holds text nobody sent/);
});

test('the reply sentence names the closed pane, each flag that lifted a check and what it cost, and the panes of its tab that stayed', () => {
  assert.equal(closedPaneLine('worker', { paneId: 'w1:p3', stayed: 1 }), 'Pane w1:p3, which Bellwether did not open, was closed on the machine worker left, and 1 other pane of its tab stayed open.');
  const draft = closedPaneLine('worker', { paneId: 'w1:p3', stayed: 0, draft: 'please hold the\nexample release' });
  assert.equal(draft, 'Pane w1:p3, which Bellwether did not open, was closed on the machine worker left as close_adopted asked, which discarded the unsent draft in its input box ("please hold the example release"), and no other pane of its tab stayed open.');
  const both = closedPaneLine('worker', { paneId: 'w1:p3', stayed: 2, draft: 'draft', processes: ['process 230 (`npm test`)'] });
  assert.equal(both, 'Pane w1:p3, which Bellwether did not open, was closed on the machine worker left as close_adopted and accept_loss asked, which discarded the unsent draft in its input box ("draft") and ended process 230 (`npm test`) in the pane\'s tree, and 2 other panes of its tab stayed open.');
  assert.equal(shortenLine('a'.repeat(100)).length, 80);
  assert.ok(shortenLine('a'.repeat(100)).endsWith('...'));
});
