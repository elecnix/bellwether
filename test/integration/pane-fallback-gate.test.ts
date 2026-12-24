// Tier 2: the pane fallback types only into a session that is idle behind an
// empty input box (issue #821). A daemon runs in process against the fake
// herdr world, and a parent session calls agent_send for a codex child, which
// has no session path. The pane's screen is what herdr's pane.read returns,
// and herdr records every agent.prompt, so a case knows whether anything was
// typed into the pane.
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { emptyParent, readParent, saveParent, upsertChild } from '../../src/core/registry.ts';
import { LOCAL_HOST } from '../../src/core/machine.ts';
import type { ChildMessage, ChildRecord } from '../../src/core/types.ts';
import { DaemonClient } from '../../src/daemon/client.ts';
import { startDaemon } from '../../src/daemon/server.ts';
import { ACCOUNT_MISMATCH } from '../fixtures/claude-screens.ts';
import { prompted, startFakeHerdr, type FakeHerdr, type RecordedRequest, messagesTyped } from '../fixtures/fake-herdr.ts';
import { fakeWorld, type FakePane, type FakeWorld } from '../fixtures/fake-world.ts';
import { CLAUDE_DRAFT, CLAUDE_EMPTY, CLAUDE_GHOST } from '../fixtures/ghost-screens.ts';
import { isolate } from '../fixtures/isolated.ts';

interface Room {
  root: string;
  world: FakeWorld;
  fake: FakeHerdr;
  parentId: string;
  parent: DaemonClient;
}

/** The child every case sends to: a codex child, whose harness entry declares no inbound path. */
const CODER = { id: 'child-coder', name: 'coder', kind: 'codex', pane: 'w1:p2' };

function record(status: 'idle' | 'working' | 'blocked' | 'unknown' | 'done'): ChildRecord {
  const at = new Date().toISOString();
  return { id: CODER.id, name: CODER.name, kind: CODER.kind, harness: CODER.kind, paneId: CODER.pane, host: LOCAL_HOST, origin: 'spawn', startedAt: at, lastStatus: status, statusChangedAt: at, lastBusyAt: at, depth: 1 };
}

/**
 * A daemon, a fake herdr with the child's pane, and a parent session whose
 * registry lists the child. `screen` is what pane.read shows, and `respond`
 * can take over one request, as a herdr that cannot read a pane would.
 */
async function room(t: test.TestContext, options: { status?: 'idle' | 'working' | 'blocked' | 'unknown' | 'done'; screen?: string; respond?: (request: RecordedRequest) => { result: unknown } | { error: { code: string; message: string } } | undefined } = {}): Promise<Room> {
  const status = options.status ?? 'idle';
  const { root, home } = isolate(t, 'bellwether-pane-fallback-');
  const world = fakeWorld('w1');
  const pane: Partial<FakePane> & { pane_id: string } = { pane_id: CODER.pane, agent: CODER.kind, agent_status: status, name: CODER.name };
  if (options.screen !== undefined) pane.screen = options.screen;
  world.add(pane);
  const fake = await startFakeHerdr({
    respond: (request) => {
      const own = options.respond?.(request);
      return own ?? world.respond(request);
    },
  });
  world.emit = (frame) => fake.send(frame);
  process.env['HERDR_SOCKET_PATH'] = fake.socketPath;
  const socketPath = path.join(home, 'daemon.sock');
  const daemon = await startDaemon({ socketPath, home, pruneEveryMs: false });
  const session = `parent-${path.basename(root)}`;
  const parentId = saveParent(emptyParent('claude-code', session, root, { paneId: 'w1:p0', workspaceId: 'w1' })).id;
  upsertChild(parentId, record(status));
  const parent = await DaemonClient.connect({ harness: 'claude-code', session, cwd: root, host: os.hostname(), paneId: 'w1:p0', depth: 0, herdrSocket: fake.socketPath }, { socketPath, home, spawn: false });
  t.after(async () => {
    await parent.close();
    await daemon.close();
    await fake.stop();
  });
  return { root, world, fake, parentId, parent };
}

function messagesOf(space: Room): ChildMessage[] {
  return readParent(space.parentId)?.children.find((child) => child.id === CODER.id)?.messages ?? [];
}

test('a dialog on screen gets the dialog and the keys back, and nothing is typed into the pane (issue #821)', async (t) => {
  // The run behind the issue typed into a session blocked on Claude Code's
  // account-mismatch question, in a pane herdr still reported idle.
  const space = await room(t, { status: 'idle', screen: ACCOUNT_MISMATCH });
  const reply = await space.parent.tool('agent_send', { child: 'coder', text: 'Rebase on main before you push.' });
  assert.match(reply, /dialog/i, reply);
  assert.match(reply, /This session belongs to another account/, 'the reply quotes the dialog');
  assert.match(reply, /agent_send keys/, 'the reply says how a call answers a dialog');
  assert.deepEqual(prompted(space.fake, CODER.pane), [], 'nothing was typed into a pane on a dialog');
  const [message] = messagesOf(space);
  assert.equal(message?.path, 'keystrokes');
  assert.match(String(message?.undelivered ?? ''), /dialog/i, `the record names the dialog: ${JSON.stringify(message)}`);
});

test('a child herdr reports blocked shows its dialog too, even before the status is considered', async (t) => {
  const space = await room(t, { status: 'blocked', screen: ACCOUNT_MISMATCH });
  const reply = await space.parent.tool('agent_send', { child: 'coder', text: 'Rebase on main before you push.' });
  assert.match(reply, /This session belongs to another account/, reply);
  assert.match(reply, /agent_send keys/);
  assert.deepEqual(prompted(space.fake, CODER.pane), []);
});

test('an input box holding a draft refuses the message, and nothing is typed', async (t) => {
  const space = await room(t, { status: 'idle', screen: CLAUDE_DRAFT });
  await assert.rejects(space.parent.tool('agent_send', { child: 'coder', text: 'Rebase on main before you push.' }), /draft/i);
  assert.deepEqual(prompted(space.fake, CODER.pane), [], 'nothing was typed beside a draft');
  const [message] = messagesOf(space);
  assert.match(String(message?.undelivered ?? ''), /draft/, 'the record keeps the refusal as undelivered');
  assert.equal(message?.typedInDoubt, undefined, 'nothing reached herdr, so nothing is in doubt');
});

test('a pane whose screen cannot be read refuses the message rather than typing into it', async (t) => {
  const space = await room(t, {
    status: 'idle',
    respond: (request) => (request.method === 'pane.read' ? { error: { code: 'internal', message: 'the pane is not readable' } } : undefined),
  });
  await assert.rejects(space.parent.tool('agent_send', { child: 'coder', text: 'Rebase on main before you push.' }), /could not read .*pane/i);
  assert.deepEqual(prompted(space.fake, CODER.pane), [], 'nothing was typed into a pane whose state is unknown');
  const [message] = messagesOf(space);
  assert.match(String(message?.undelivered ?? ''), /could not read/, 'the record keeps the refusal as undelivered');
  assert.equal(message?.typedInDoubt, undefined);
});

test('a child herdr reports working takes no typed message, and the reply says why', async (t) => {
  const space = await room(t, { status: 'working', screen: CLAUDE_EMPTY });
  await assert.rejects(space.parent.tool('agent_send', { child: 'coder', text: 'Rebase on main before you push.' }), /working/i);
  assert.deepEqual(prompted(space.fake, CODER.pane), [], 'nothing was typed into a child mid-turn');
});

test('a dialog wins over the working status herdr reports, so the parent still gets the dialog and its keys', async (t) => {
  const space = await room(t, { status: 'working', screen: ACCOUNT_MISMATCH });
  const reply = await space.parent.tool('agent_send', { child: 'coder', text: 'Rebase on main before you push.' });
  assert.match(reply, /This session belongs to another account/, reply);
  assert.match(reply, /agent_send keys/);
  assert.deepEqual(prompted(space.fake, CODER.pane), [], 'a dialog is never typed into, whatever herdr reports');
});

test('an idle child whose screen shows no input box refuses the message, and names the pane state', async (t) => {
  // The fake world's default screen draws no box, like a harness that has not
  // painted its prompt yet: an empty box is the only proof the pane is at rest.
  const space = await room(t, { status: 'idle' });
  await assert.rejects(space.parent.tool('agent_send', { child: 'coder', text: 'Rebase on main before you push.' }), /no input box/i);
  assert.deepEqual(prompted(space.fake, CODER.pane), [], 'nothing was typed into a pane whose box is unknown');
});

test('a suggestion the harness drew faint is not a draft, so the message goes', async (t) => {
  const space = await room(t, { status: 'idle', screen: CLAUDE_GHOST });
  const reply = await space.parent.tool('agent_send', { child: 'coder', text: 'Rebase on main before you push.' });
  assert.match(reply, /herdr typed message/, reply);
  assert.deepEqual(messagesTyped(space.fake, CODER.pane), ['Rebase on main before you push.']);
});

test('a child whose status herdr cannot report refuses the message, because its rest is unproven', async (t) => {
  const space = await room(t, { status: 'unknown', screen: CLAUDE_EMPTY });
  // herdr lists the pane but names no agent in it, as for a pane it has not detected.
  const pane = space.world.panes.get(CODER.pane);
  assert.ok(pane);
  pane.agent = undefined;
  await assert.rejects(space.parent.tool('agent_send', { child: 'coder', text: 'Rebase on main before you push.' }), /unknown/);
  assert.deepEqual(prompted(space.fake, CODER.pane), [], 'nothing was typed while herdr reported no status');
});

test('an idle child with an empty box still takes the typed message, as before', async (t) => {
  const space = await room(t, { status: 'idle', screen: CLAUDE_EMPTY });
  const reply = await space.parent.tool('agent_send', { child: 'coder', text: 'Rebase on main before you push.' });
  assert.match(reply, /herdr typed message m-[0-9a-f]{8} into its pane/, reply);
  assert.deepEqual(messagesTyped(space.fake, CODER.pane), ['Rebase on main before you push.']);
});

/** The one line herdr was given for a message: Bellwether's header, then the sender's text with nothing changed. */
function typedAs(space: Room, text: string): void {
  const [line, ...more] = prompted(space.fake, CODER.pane);
  const [message] = messagesOf(space);
  assert.equal(more.length, 0, 'typed once');
  assert.ok(line?.startsWith(`[bellwether] Message ${message?.id} from your parent, claude-code session parent-${path.basename(space.root)}, sent at `), `the header comes first and names the sender: ${line?.slice(0, 120)}`);
  assert.deepEqual(messagesTyped(space.fake, CODER.pane), [text], 'the text follows whole, as the sender wrote it');
}

for (const [what, text] of [
  ['starts with ! and would run in the shell', '!touch example-ran'],
  ['starts with / and would run as a slash command', '/clear everything you know'],
  ['is short and ordinary', 'Rebase on main before you push.'],
  ['starts with ! and is over 900 characters', `!echo ${'k'.repeat(900)}`],
  ['is far longer than a typed /compact may be, over several lines', `${'a line of the brief\n'.repeat(600)}end`],
] as const) {
  test(`a typed message that ${what} reaches the pane as a message (issue #927)`, async (t) => {
    const space = await room(t, { status: 'idle', screen: CLAUDE_EMPTY });
    await space.parent.tool('agent_send', { child: 'coder', text });
    typedAs(space, text);
  });
}
