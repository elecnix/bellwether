// Tier 2: a process a child starts from its own shell inherits the child's id
// and pane, and says hello as that child (issues #849 and #877). A headless
// `claude -p` probe did, started the daemon, exited, and its record went on
// answering to the child id: a linked peer's messages went to its spool, and
// each send answered "Sent". The daemon runs in process against the fake
// herdr, and every session is a bare daemon client that says hello the way
// its adapter would.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { HerdrClient } from '../../src/core/herdr-client.ts';
import { LOCAL_HOST } from '../../src/core/machine.ts';
import { linkPeerEntry, newPeerToken } from '../../src/core/peers.ts';
import { emptyParent, parentId, readParent, saveParent, upsertChild, mutateParent } from '../../src/core/registry.ts';
import { writeReport } from '../../src/core/report.ts';
import type { ChildRecord, Harness, OutboxEntry } from '../../src/core/types.ts';
import { Watcher } from '../../src/core/watcher.ts';
import { DaemonClient } from '../../src/daemon/client.ts';
import type { ParentHello } from '../../src/daemon/protocol.ts';
import { startDaemon, type ParentService, type ServiceFactory } from '../../src/daemon/server.ts';
import { runBellwetherTool, type ToolContext } from '../../src/integrations/tools.ts';
import { startFakeHerdr } from '../fixtures/fake-herdr.ts';
import { fakeWorld } from '../fixtures/fake-world.ts';
import { isolate } from '../fixtures/isolated.ts';
import { until } from '../fixtures/until.ts';

const CHILD_ID = 'c41dc41dc41dc41d';
const PARENT = { pane: 'w1:p0', session: 'sess-parent-0001' };
const DIRECTOR = { pane: 'w1:p4', session: 'sess-director-04' };
// The live child. Its registry id sorts after the probe's, as in the incident.
const CHILD = { pane: 'w1:p1', session: 'sess-child-live1' };
// A headless run the child started from its own shell: the same pane, a session of its own.
const PROBE = { session: 'sess-aprobe-0001' };

function childRecord(harness: string): ChildRecord {
  const at = new Date(Date.now() - 60_000).toISOString();
  return { id: CHILD_ID, name: 'orchestrator', kind: harness === 'pi' ? 'pi' : 'claude', harness, paneId: CHILD.pane, host: LOCAL_HOST, origin: 'spawn', startedAt: at, lastStatus: 'idle', statusChangedAt: at, lastBusyAt: at, depth: 1, session: { kind: 'id', value: CHILD.session } };
}

function factory(near: HerdrClient): ServiceFactory {
  return (parent, id, deps): ParentService => {
    if (!readParent(id)) saveParent(emptyParent(parent.harness, parent.session, parent.cwd, { host: LOCAL_HOST, depth: parent.depth, ...(parent.paneId ? { paneId: parent.paneId } : {}), ...(parent.childId ? { childId: parent.childId } : {}) }));
    let handler: ((entries: OutboxEntry[]) => void) | undefined;
    const watcher = new Watcher({ client: near, parentId: id, onEntries: (entries) => handler?.(entries), tickMs: 50, limits: { idleMs: 150, blockedMs: 150, stuckMs: 600_000, inactiveMs: 600_000 } });
    watcher.start();
    const ctx: ToolContext = { client: near, parentId: id, watcher, ...(deps.inbox ? { inbox: deps.inbox } : {}) };
    return {
      tool: (name, args, caller) => runBellwetherTool(ctx, name, args, caller),
      markRead: (receipts) => receipts.forEach((receipt) => watcher.markRead(receipt)),
      onEvents: (next) => {
        handler = next;
      },
      pending: () => watcher.pendingEntries(),
      watchPane: () => () => {},
      forget: (childId) => watcher.forget(childId),
      stop: () => watcher.stop(),
    };
  };
}

interface Connected {
  client: DaemonClient;
  events: OutboxEntry[];
  messages: { id: string; text: string }[];
}

interface Room {
  root: string;
  socketPath: string;
  home: string;
  herdrSocket: string;
  harness: Harness;
  connect: (hello: Partial<ParentHello> & { session: string }) => Promise<Connected>;
}

async function room(t: test.TestContext, harness: Harness = 'claude-code'): Promise<Room> {
  const { root, home } = isolate(t, 'bellwether-inherit-');
  const world = fakeWorld('w1');
  const agent = harness === 'pi' ? 'pi' : 'claude';
  for (const party of [PARENT, DIRECTOR, CHILD]) world.add({ pane_id: party.pane, agent, agent_status: 'idle', agent_session: { agent, kind: 'id', source: `herdr:${agent}`, value: party.session } });
  const fake = await startFakeHerdr({ respond: (request) => world.respond(request) });
  world.emit = (frame) => fake.send(frame);
  process.env['HERDR_SOCKET_PATH'] = fake.socketPath;
  const near = new HerdrClient({ socketPath: fake.socketPath });
  const socketPath = path.join(home, 'daemon.sock');
  const daemon = await startDaemon({ socketPath, home, pruneEveryMs: false, messageAckMs: 2_000, factory: factory(near) });
  saveParent(emptyParent(harness, PARENT.session, root, { paneId: PARENT.pane, workspaceId: 'w1', host: LOCAL_HOST }));
  upsertChild(parentId(harness, PARENT.session), childRecord(harness));
  const clients: DaemonClient[] = [];
  const connect = async (hello: Partial<ParentHello> & { session: string }): Promise<Connected> => {
    const full: ParentHello = { harness, cwd: root, host: os.hostname(), depth: hello.childId ? 1 : 0, herdrSocket: fake.socketPath, accepts: ['message', 'tools'], ...hello };
    const client = await DaemonClient.connect(full, { socketPath, home, spawn: false });
    clients.push(client);
    const events: OutboxEntry[] = [];
    const messages: { id: string; text: string }[] = [];
    client.onEvents((entries) => {
      events.push(...entries);
      client.receipts(entries.filter((entry) => !entry.read).map((entry) => entry.receipt));
    });
    client.onMessage((message) => {
      messages.push({ id: message.id, text: message.text });
      client.messageAck(message.id, 'queued', { via: 'claude-channel' });
    });
    return { client, events, messages };
  };
  t.after(async () => {
    for (const client of clients) await client.close().catch(() => {});
    await daemon.close();
    await fake.stop();
  });
  return { root, socketPath, home, herdrSocket: fake.socketPath, harness, connect };
}

/** Link the director and the child as peers, the way agent_peer leaves both books. */
function link(harness: Harness): { token: string; director: string } {
  const token = newPeerToken();
  const director = parentId(harness, DIRECTOR.session);
  const at = new Date().toISOString();
  linkPeerEntry({ address: CHILD_ID, name: 'orchestrator' }, { address: director, name: 'director', token, since: at, relation: 'peer', registryId: director, kind: harness, host: LOCAL_HOST });
  linkPeerEntry({ address: director, name: 'director' }, { address: CHILD_ID, name: 'orchestrator', token, since: at, relation: 'peer', registryId: parentId(harness, CHILD.session), kind: harness, host: LOCAL_HOST });
  return { token, director };
}

const peerEvents = (who: Connected): OutboxEntry[] => who.events.filter((entry) => entry.event === 'peer-message');

/**
 * A harness stand-in and a process it started, as a child's Claude Code runs a
 * `claude -p` probe from its shell. Both are real processes, so the daemon reads
 * their ancestry from the process table as it does on a live machine.
 */
async function processTree(t: test.TestContext): Promise<{ harness: number; nested: number }> {
  const script = "const c = require('node:child_process').spawn(process.execPath, ['-e', 'setInterval(() => {}, 1 << 30)'], { stdio: 'ignore' }); console.log(c.pid); setInterval(() => {}, 1 << 30);";
  const harness = spawn(process.execPath, ['-e', script], { stdio: ['ignore', 'pipe', 'ignore'] });
  let out = '';
  harness.stdout?.setEncoding('utf8').on('data', (chunk: string) => (out += chunk));
  await until('the stand-in harness to start its child', () => out.includes('\n'));
  const nested = Number(out.trim());
  t.after(() => {
    for (const pid of [nested, harness.pid ?? 0]) {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        // Gone already.
      }
    }
  });
  return { harness: harness.pid ?? 0, nested };
}

/** Claude Code's own record of the session a process runs, which the daemon reads to know a harness process. */
function claudeSessionFile(pid: number, session: string): void {
  const dir = path.join(process.env['CLAUDE_CONFIG_DIR'] as string, 'sessions');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${pid}.json`), JSON.stringify({ pid, sessionId: session, cwd: '/' }));
}

/** What a refused probe can and cannot do, and what it hears. */
async function assertRefused(harness: Harness, probe: Connected, holder: string): Promise<void> {
  const record = readParent(parentId(harness, PROBE.session));
  assert.equal(record?.childId, undefined, 'the probe\'s record claims no child id');
  assert.equal(record?.paneId, undefined, 'the probe\'s record claims no pane');
  await assert.rejects(probe.client.tool('parent_report', { status: 'done', text: 'not mine to send' }), /nobody to report to/);
  await assert.rejects(probe.client.tool('request_retirement', {}), /./);
  const child = readParent(parentId(harness, PARENT.session))?.children.find((entry) => entry.id === CHILD_ID);
  assert.equal(child?.session?.value, CHILD.session, 'the child record keeps its session');
  assert.equal(child?.retireIntent, undefined, 'the probe retired nothing');
  const notice = (): { text: string } | undefined => probe.messages.find((message) => /You are not that child/.test(message.text));
  await until('the probe to hear why', () => notice() !== undefined);
  assert.match(notice()?.text ?? '', new RegExp(`that child is session ${holder}`));
}

test('a claude -p run started under a child\'s Claude Code says hello as the child, and the daemon keeps the child\'s identity off it', async (t) => {
  const space = await room(t, 'claude-code');
  const tree = await processTree(t);
  claudeSessionFile(tree.harness, CHILD.session);
  // The probe connects first, before the child's own session reconnects, as it did when it started the daemon.
  const probe = await space.connect({ session: PROBE.session, childId: CHILD_ID, paneId: CHILD.pane, workspaceId: 'w1', instance: 'probe-process', harnessPid: tree.nested });
  await assertRefused('claude-code', probe, CHILD.session);
  await probe.client.close();

  // The child's own session says hello, and a peer's message reaches it.
  const live = await space.connect({ session: CHILD.session, childId: CHILD_ID, paneId: CHILD.pane, workspaceId: 'w1', instance: 'child-process', harnessPid: tree.harness });
  assert.equal(readParent(parentId('claude-code', CHILD.session))?.childId, CHILD_ID);
  link('claude-code');
  const director = await space.connect({ session: DIRECTOR.session, paneId: DIRECTOR.pane, workspaceId: 'w1' });
  const sent = await director.client.tool('peer_send', { to: CHILD_ID, text: 'The ruling is in.' });
  assert.match(sent, /^Sent to orchestrator/);
  await until('the child to read the peer message', () => peerEvents(live).some((entry) => /The ruling is in\./.test(entry.text ?? '')));
});

test('a pi -p run started under a connected pi child says hello as the child, and the daemon keeps the child\'s identity off it', async (t) => {
  const space = await room(t, 'pi');
  const tree = await processTree(t);
  // pi keeps no file by process, so the proof is the child's own connection: the probe runs under the harness that holds the child id.
  const live = await space.connect({ session: CHILD.session, childId: CHILD_ID, paneId: CHILD.pane, workspaceId: 'w1', instance: 'child-process', harnessPid: tree.harness });
  const probe = await space.connect({ session: PROBE.session, childId: CHILD_ID, paneId: CHILD.pane, workspaceId: 'w1', instance: 'probe-process', harnessPid: tree.nested });
  await assertRefused('pi', probe, CHILD.session);
  assert.equal(readParent(parentId('pi', CHILD.session))?.childId, CHILD_ID, 'the child keeps its id');
  await live.client.close();
});

test('a child whose session changed in place keeps its id while herdr and its record name the old session (issue #893)', async (t) => {
  const space = await room(t, 'claude-code');
  const tree = await processTree(t);
  // The pane's own harness, under no other harness, now runs a new session, as after /clear; herdr and the record still name the old one.
  claudeSessionFile(tree.harness, 'sess-child-cleared');
  const cleared = await space.connect({ session: 'sess-child-cleared', childId: CHILD_ID, paneId: CHILD.pane, workspaceId: 'w1', instance: 'child-process', harnessPid: tree.harness });
  assert.equal(readParent(parentId('claude-code', 'sess-child-cleared'))?.childId, CHILD_ID, 'the claim holds');
  assert.equal(readParent(parentId('claude-code', 'sess-child-cleared'))?.paneId, CHILD.pane);
  assert.match(await cleared.client.tool('parent_report', { status: 'progress', text: 'still the child' }), /./);
  assert.equal(cleared.messages.some((message) => /You are not that child/.test(message.text)), false, 'nothing tells it otherwise');
  // A peer's message goes to the connected session, not to the record of the session that left.
  saveParent(emptyParent('claude-code', CHILD.session, space.root, { paneId: CHILD.pane, workspaceId: 'w1', host: LOCAL_HOST, childId: CHILD_ID }));
  mutateParent(parentId('claude-code', CHILD.session), (record) => {
    record.disconnectedAt = new Date(Date.now() - 60_000).toISOString();
  });
  link('claude-code');
  const director = await space.connect({ session: DIRECTOR.session, paneId: DIRECTOR.pane, workspaceId: 'w1' });
  assert.match(await director.client.tool('peer_send', { to: CHILD_ID, text: 'After the clear.' }), /^Sent to orchestrator/);
  await until('the cleared session to read it', () => peerEvents(cleared).some((entry) => /After the clear\./.test(entry.text ?? '')));
});

test('a record a nested run left claiming the child id loses it, its unread peer messages reach the child, and new ones go to the child', async (t) => {
  const space = await room(t);
  const probeRegistry = parentId('claude-code', PROBE.session);
  const { director } = link('claude-code');
  // What an older daemon left on disk: the probe's record claims the child id, and two peer messages wait unread in its spool.
  saveParent(emptyParent('claude-code', PROBE.session, space.root, { paneId: CHILD.pane, workspaceId: 'w1', host: LOCAL_HOST, childId: CHILD_ID }));
  mutateParent(probeRegistry, (record) => {
    record.disconnectedAt = new Date(Date.now() - 3_600_000).toISOString();
  });
  for (const text of ['First ruling.', 'Second ruling.']) writeReport({ parentId: probeRegistry, childId: director, childName: 'director', status: 'progress', text, peer: { from: director, name: 'director', kind: 'claude-code', id: `m-${text.length}` } });

  const live = await space.connect({ session: CHILD.session, childId: CHILD_ID, paneId: CHILD.pane, workspaceId: 'w1', instance: 'child-process' });
  await until('the stranded messages to reach the child', () => peerEvents(live).filter((entry) => /ruling\./.test(entry.text ?? '')).length === 2);
  assert.match(peerEvents(live).find((entry) => /First ruling\./.test(entry.text ?? ''))?.text ?? '', /held this message from .* in the spool of session sess-aprobe-0001/);
  assert.equal(readParent(probeRegistry)?.childId, undefined, 'the stale record answers to the child id no more');

  // Even with the stale claim back on disk, routing picks the live session.
  mutateParent(probeRegistry, (record) => {
    record.childId = CHILD_ID;
  });
  const sender = await space.connect({ session: DIRECTOR.session, paneId: DIRECTOR.pane, workspaceId: 'w1' });
  const sent = await sender.client.tool('peer_send', { to: CHILD_ID, text: 'Third ruling.' });
  assert.match(sent, /^Sent to orchestrator/);
  await until('the child to read the new message', () => peerEvents(live).some((entry) => /Third ruling\./.test(entry.text ?? '')));
});

test('a peer_send to a child whose session left answers that Bellwether holds it, and the child reads it when it says hello again', async (t) => {
  const space = await room(t);
  link('claude-code');
  const live = await space.connect({ session: CHILD.session, childId: CHILD_ID, paneId: CHILD.pane, workspaceId: 'w1', instance: 'child-process' });
  await live.client.close();
  await until('the record to say the session left', () => !!readParent(parentId('claude-code', CHILD.session))?.disconnectedAt);
  const sender = await space.connect({ session: DIRECTOR.session, paneId: DIRECTOR.pane, workspaceId: 'w1' });
  const answer = await sender.client.tool('peer_send', { to: CHILD_ID, text: 'While you were away.' });
  assert.doesNotMatch(answer, /^Sent/);
  assert.match(answer, /^Held for orchestrator/);
  assert.match(answer, /left Bellwether at/);
  const back = await space.connect({ session: CHILD.session, childId: CHILD_ID, paneId: CHILD.pane, workspaceId: 'w1', instance: 'child-process-2' });
  await until('the child to read the held message', () => peerEvents(back).some((entry) => /While you were away\./.test(entry.text ?? '')));
});

test('a /resume in the child\'s pane says hello again from the same adapter process, and keeps the child id while herdr still reports the old session', async (t) => {
  const space = await room(t);
  const live = await space.connect({ session: CHILD.session, childId: CHILD_ID, paneId: CHILD.pane, workspaceId: 'w1', instance: 'child-process' });
  await live.client.reidentify('sess-child-resumed');
  await until('the resumed record to claim the child', () => readParent(parentId('claude-code', 'sess-child-resumed'))?.childId === CHILD_ID);
  assert.match(await live.client.tool('parent_report', { status: 'progress', text: 'still me' }), /./);
});
