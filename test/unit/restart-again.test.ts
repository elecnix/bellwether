// Tier 1: what a restart whose answer was never kept left on the machine that
// ran it (issue #366). `restartFromPanes` judges one pane list, and
// `restartAgainForRelay` decides whether this machine can answer at all. The
// integration file `test/integration/remote-restart.test.ts` drives the same
// answers over a relay that dropped.
import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import type { HerdrClient, HerdrPane } from '../../src/core/herdr-client.ts';
import { RELAY_SCHEMA, removeRelayRecord, saveRelayRecord } from '../../src/core/relay-records.ts';
import { restartAgainForRelay, restartFromPanes, type RelayRestartAgainAsk } from '../../src/core/restart.ts';

const SESSION = '5e4d3c2b-1a09-4f8e-9d7c-6b5a49382716';
const OLD = 'w1:p3';

const ask: RelayRestartAgainAsk = {
  parentId: 'claude-code-the-parent',
  childId: 'child-far',
  requestId: 'rs-example',
  name: 'first-mate',
  kind: 'claude',
  harness: 'claude-code',
  session: { kind: 'id', value: SESSION },
  oldPane: OLD,
  oldTab: 'w1:t3',
  workspaceId: 'w1',
  workspaceLabel: 'first-mate',
  ownsWorkspace: true,
};

function pane(id: string, session: string | undefined, workspace = 'w1'): HerdrPane {
  return { paneId: id, workspaceId: workspace, tabId: `${workspace}:t${id.split(':p')[1]}`, terminalId: `t-${id}`, focused: false, revision: 0, agent: 'claude', name: 'first-mate', agentStatus: 'idle', ...(session ? { agentSessionId: session } : {}) };
}

function client(panes: HerdrPane[] | Error): HerdrClient {
  return { agentList: async () => { if (panes instanceof Error) throw panes; return panes; } } as unknown as HerdrClient;
}

test('a restart whose answer was never kept is read from the pane that holds the session now', async () => {
  const answer = await restartFromPanes(client([pane(OLD, undefined), pane('w1:p9', SESSION)]), ask);
  assert.equal(answer.restarted, true);
  if (!answer.restarted) return;
  assert.equal(answer.record.paneId, 'w1:p9');
  assert.equal(answer.record.tabId, 'w1:t9');
  assert.equal(answer.record.workspaceId, 'w1');
  assert.equal(answer.record.ownsWorkspace, true, 'a workspace the parent opened stays the parent\'s to close');
  assert.deepEqual(answer.record.session, { kind: 'id', value: SESSION });
  assert.equal(answer.outcome.oldPane, OLD);
  assert.equal(answer.outcome.newPane, 'w1:p9');
  assert.equal(answer.outcome.name, 'first-mate');
});

test('a restart whose answer was never kept failed when no pane there holds the session', async () => {
  const answer = await restartFromPanes(client([pane(OLD, undefined)]), ask);
  assert.equal(answer.restarted, false);
  if (answer.restarted) return;
  assert.equal(answer.failure?.oldPane, OLD, 'the failure names the pane the act closed');
  assert.equal(answer.failure?.workspaceId, 'w1');
  assert.match(answer.failure?.error ?? '', new RegExp(`no pane on that machine holds session ${SESSION}`));
  assert.equal(answer.failure?.reopen, `agent_spawn and resume ${SESSION}`);
  assert.equal(answer.unknown, undefined, 'a machine that can read its panes settles the doubt');
});

test('a restart whose answer was never kept changed nothing when the old pane still holds the session', async () => {
  const answer = await restartFromPanes(client([pane(OLD, SESSION)]), ask);
  assert.equal(answer.restarted, false);
  if (answer.restarted) return;
  assert.equal(answer.failure, undefined, 'nothing closed, so the record keeps no failure');
  assert.match(answer.reason, new RegExp(`pane ${OLD} on that machine still holds session ${SESSION}`));
});

test('a pane list this machine cannot read answers nothing, so the doubt stays', async () => {
  const answer = await restartFromPanes(client(new Error('herdr is gone')), ask);
  assert.equal(answer.restarted, false);
  if (answer.restarted) return;
  assert.equal(answer.unknown, true);
  assert.match(answer.reason, /could not list its agents/);
});

test('the answer kept for the request settles it without reading a pane', async () => {
  const kept = { restarted: false, reason: `pane ${OLD} on that machine still holds session ${SESSION}` } as const;
  const answer = await restartAgainForRelay(ask, { kept: () => kept, running: () => { throw new Error('the act is over'); } });
  assert.equal(answer, kept);
});

test('a restart this machine still runs answers with that act, not with a guess from its panes', async () => {
  const running = { restarted: false, unknown: true, reason: 'the restart there still runs' } as const;
  const answer = await restartAgainForRelay(ask, { running: () => Promise.resolve(running) });
  assert.equal(answer, running);
});

test('a machine holding no record of the child answers nothing about it', async () => {
  const answer = await restartAgainForRelay(ask);
  assert.equal(answer.restarted, false);
  if (answer.restarted) return;
  assert.equal(answer.unknown, true);
  assert.match(answer.reason, /holds no running child child-far for parent claude-code-the-parent/);
});

test('a child another parent holds there is not this parent\'s to settle', async () => {
  saveRelayRecord({ schema: RELAY_SCHEMA, childId: ask.childId, name: 'first-mate', kind: 'claude', parentId: 'another-parent', cwd: '/work', registeredAt: new Date().toISOString() });
  const answer = await restartAgainForRelay(ask);
  removeRelayRecord(ask.childId);
  assert.equal(answer.restarted, false);
  if (answer.restarted) return;
  assert.equal(answer.unknown, true);
  assert.match(answer.reason, /holds no running child child-far for parent claude-code-the-parent/);
});

test('a machine with no herdr at that socket answers nothing, because it cannot read a pane', async () => {
  saveRelayRecord({ schema: RELAY_SCHEMA, childId: ask.childId, name: 'first-mate', kind: 'claude', parentId: ask.parentId, cwd: '/work', registeredAt: new Date().toISOString() });
  const previous = process.env['HERDR_SOCKET_PATH'];
  process.env['HERDR_SOCKET_PATH'] = '/tmp/bw-no-herdr-here/herdr.sock';
  const answer = await restartAgainForRelay(ask);
  if (previous === undefined) delete process.env['HERDR_SOCKET_PATH'];
  else process.env['HERDR_SOCKET_PATH'] = previous;
  removeRelayRecord(ask.childId);
  assert.equal(answer.restarted, false);
  if (answer.restarted) return;
  assert.equal(answer.unknown, true);
  assert.match(answer.reason, /no herdr answers on that machine at \/tmp\/bw-no-herdr-here\/herdr\.sock/);
});

test("a restart keeps a session's children: its path never writes a children disposition", async () => {
  // A restart resumes the same session id, and a session's children live in its
  // own registry keyed by that id, on this machine or another. So a restart
  // needs no disposition and must not dispose of anything: only a retirement
  // ends a session for good, and only that asks what happens to the children
  // (issue #645, folded here). The stale-marker fix above is what makes this
  // path usable on a long session, so no stop and no adoption is needed.
  const source = await readFile(new URL('../../src/core/restart.ts', import.meta.url), 'utf8');
  assert.doesNotMatch(source, /from '\.\/disposition\.ts'/u, 'restart imports no disposition writer');
  assert.doesNotMatch(source, /childrenDisposition/u, 'restart writes no childrenDisposition');
});
