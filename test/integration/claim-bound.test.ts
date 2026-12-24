// Tier 2: whose claim on a child id the daemon refuses (issue #849). A desktop
// app a child starts from its shell inherits the child's id and pane, and init
// adopts it, so no harness runs above it. One was asked to retire, and
// Bellwether retired the child. The daemon runs in process against the fake
// herdr, every session is a bare daemon client, and each harness is a real
// process, so the daemon reads its ancestry from the process table.
//
// REFUSED and ACCEPTED are the bound on this rule. REFUSED names every caller
// the nested check turned away before the displaced rule existed, one row per
// way to reach that refusal, and ACCEPTED the callers it let through. A later
// change that turns a row of REFUSED into "accepted" has to bring its own
// proof that the caller is the child.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { HerdrClient } from '../../src/core/herdr-client.ts';
import { LOCAL_HOST } from '../../src/core/machine.ts';
import { mcpConfigPath } from '../../src/core/paths.ts';
import { emptyParent, parentId, readParent, saveParent, upsertChild } from '../../src/core/registry.ts';
import { RELAY_SCHEMA, saveRelayRecord } from '../../src/core/relay-records.ts';
import { localParentOf } from '../../src/core/report.ts';
import { store } from '../../src/core/store/index.ts';
import { linkPeerEntry, newPeerToken } from '../../src/core/peers.ts';
import type { ChildRecord, Harness, OutboxEntry } from '../../src/core/types.ts';
import { Watcher } from '../../src/core/watcher.ts';
import { DaemonClient, daemonSessions } from '../../src/daemon/client.ts';
import { DAEMON_PROTOCOL, type ParentHello } from '../../src/daemon/protocol.ts';
import { startDaemon, type ParentService, type ServiceFactory } from '../../src/daemon/server.ts';
import { runBellwetherTool, type ToolContext } from '../../src/integrations/tools.ts';
import { startFakeHerdr } from '../fixtures/fake-herdr.ts';
import { fakeWorld } from '../fixtures/fake-world.ts';
import { isolate } from '../fixtures/isolated.ts';
import { until } from '../fixtures/until.ts';

const CHILD_ID = 'c49dc49dc49dc49d';
const PARENT = { pane: 'w1:p0', session: 'sess-parent-0001' };
const CHILD = { pane: 'w1:p1', session: 'sess-child-live1' };
const CLEARED = 'sess-child-cleared';
const APP = 'sess-desktop-app1';
const NESTED = 'sess-nested-run1';
const OTHER = 'sess-other-harness';
const DIRECTOR = { pane: 'w1:p4', session: 'sess-director-04' };

/** A session's service. With `deliver`, its watcher runs and hands it what lands in its spool, as a peer's message does. */
const factory = (near: HerdrClient, deliver: boolean): ServiceFactory => (parent, id, deps): ParentService => {
  if (!readParent(id)) saveParent(emptyParent(parent.harness, parent.session, parent.cwd, { host: LOCAL_HOST, depth: parent.depth, ...(parent.paneId ? { paneId: parent.paneId } : {}), ...(parent.childId ? { childId: parent.childId } : {}) }));
  let handler: ((entries: OutboxEntry[]) => void) | undefined;
  const watcher = new Watcher({ client: near, parentId: id, onEntries: (entries) => handler?.(entries), ...(deliver ? { tickMs: 50 } : {}) });
  if (deliver) watcher.start();
  const ctx: ToolContext = { client: near, parentId: id, watcher, ...(deps.inbox ? { inbox: deps.inbox } : {}) };
  return {
    tool: (name, args, caller) => runBellwetherTool(ctx, name, args, caller),
    markRead: () => {},
    onEvents: (next) => {
      handler = next;
    },
    pending: () => (deliver ? watcher.pendingEntries() : []),
    watchPane: () => () => {},
    forget: () => {},
    stop: () => watcher.stop(),
  };
};

interface Said {
  client: DaemonClient;
  messages: string[];
  /** The text of each peer message its session got. */
  fromPeers: string[];
}

type HerdrSays = 'answers' | 'silent' | 'error' | 'no pane';

interface Room {
  harness: Harness;
  socketPath: string;
  /**
   * What herdr says when the daemon asks for the shell of the child's pane.
   * With `until`, it answers once that promise settles. With `sessions`
   * silent, it never names the session in a pane, which main asks for too.
   */
  herdr: { says: HerdrSays; asked: number; until?: Promise<void>; sessions: 'answers' | 'silent' };
  log: string[];
  /** The hello a session sends, as `say` builds it, for a case that writes it on a socket of its own. */
  hello: (session: string, harnessPid: number | undefined, extra?: Partial<ParentHello>) => ParentHello;
  say: (session: string, harnessPid: number | undefined, extra?: Partial<ParentHello>) => Promise<Said>;
}

/** A daemon, the parent's record with the child on it, and the child's pane, whose shell is the given process. */
async function room(t: test.TestContext, shellPid: number, options: { harness?: Harness; far?: boolean; deliver?: boolean; record?: 'none' | 'no session'; child?: Partial<ChildRecord> } = {}): Promise<Room> {
  const { root, home } = isolate(t, 'bellwether-claims-');
  const harness = options.harness ?? 'claude-code';
  const agent = harness === 'pi' ? 'pi' : 'claude';
  const world = fakeWorld('w1');
  for (const party of [PARENT, CHILD]) world.add({ pane_id: party.pane, agent, agent_status: 'idle', agent_session: { agent, kind: 'id', source: `herdr:${agent}`, value: party.session }, ...(party === CHILD ? { shellPid } : {}) });
  const herdr: Room['herdr'] = { says: 'answers', asked: 0, sessions: 'answers' };
  const log: string[] = [];
  const fake = await startFakeHerdr({
    wait: (request) => (request.method === 'pane.process_info' ? herdr.until : undefined),
    hold: (request) => {
      if (request.method === 'agent.get' && herdr.sessions === 'silent') return true;
      if (request.method !== 'pane.process_info') return false;
      herdr.asked += 1;
      return herdr.says === 'silent';
    },
    respond: (request) => {
      if (request.method === 'pane.process_info' && herdr.says === 'error') return { error: { code: 'internal', message: 'herdr is starting' } };
      if (request.method === 'pane.process_info' && herdr.says === 'no pane') return { error: { code: 'pane_not_found', message: 'no such pane' } };
      return world.respond(request);
    },
  });
  world.emit = (frame) => fake.send(frame);
  process.env['HERDR_SOCKET_PATH'] = fake.socketPath;
  const near = new HerdrClient({ socketPath: fake.socketPath });
  const socketPath = path.join(home, 'daemon.sock');
  const at = new Date(Date.now() - 60_000).toISOString();
  if (options.far) {
    saveRelayRecord({ schema: RELAY_SCHEMA, childId: CHILD_ID, name: 'orchestrator', kind: agent, parentId: 'pi-far-parent', cwd: root, registeredAt: at, session: CHILD.session });
  } else {
    saveParent(emptyParent(harness, PARENT.session, root, { paneId: PARENT.pane, workspaceId: 'w1', host: LOCAL_HOST }));
    if (options.record !== 'none') upsertChild(parentId(harness, PARENT.session), { id: CHILD_ID, name: 'orchestrator', kind: agent, harness, paneId: CHILD.pane, host: LOCAL_HOST, cwd: root, origin: 'spawn', startedAt: at, lastStatus: 'idle', statusChangedAt: at, lastBusyAt: at, depth: 1, ...(options.record === 'no session' ? {} : { session: { kind: 'id', value: CHILD.session } }), ...options.child } as ChildRecord);
  }
  const daemon = await startDaemon({ socketPath, home, pruneEveryMs: false, messageAckMs: 500, factory: factory(near, options.deliver === true), log: (line) => log.push(line) });
  const clients: DaemonClient[] = [];
  const hello: Room['hello'] = (session, harnessPid, extra = {}) => ({ harness, session, cwd: root, host: os.hostname(), depth: 1, herdrSocket: fake.socketPath, accepts: ['message', 'tools'], childId: CHILD_ID, paneId: CHILD.pane, workspaceId: 'w1', instance: `adapter-of-${session}`, ...(harnessPid === undefined ? {} : { harnessPid }), ...extra });
  const say: Room['say'] = async (session, harnessPid, extra) => {
    const client = await DaemonClient.connect(hello(session, harnessPid, extra), { socketPath, home, spawn: false });
    clients.push(client);
    const messages: string[] = [];
    client.onMessage((message) => {
      messages.push(message.text);
      client.messageAck(message.id, 'read', { via: 'claude-channel' });
    });
    const fromPeers: string[] = [];
    client.onEvents((entries) => fromPeers.push(...entries.filter((entry) => entry.event === 'peer-message').map((entry) => entry.text ?? '')));
    return { client, messages, fromPeers };
  };
  t.after(async () => {
    for (const client of clients) await client.close().catch(() => {});
    await daemon.close();
    await fake.stop();
  });
  return { harness, socketPath, herdr, log, hello, say };
}

/** Run a shell line that prints pids by name, and end every process it named with the test. */
async function processes(t: test.TestContext, script: string, names: readonly string[]): Promise<Record<string, number>> {
  const shell = spawn('/bin/sh', ['-c', script], { stdio: ['ignore', 'pipe', 'ignore'] });
  let out = '';
  shell.stdout?.setEncoding('utf8').on('data', (chunk: string) => (out += chunk));
  const pids: Record<string, number> = {};
  t.after(() => {
    for (const pid of [...Object.values(pids), shell.pid ?? 0]) {
      try {
        if (pid > 1) process.kill(pid, 'SIGKILL');
      } catch {
        // Gone already.
      }
    }
  });
  await until('the stand-in processes to start', () => names.every((name) => new RegExp(`^${name} \\d+$`, 'm').test(out)));
  for (const name of names) pids[name] = Number(new RegExp(`^${name} (\\d+)$`, 'm').exec(out)?.[1]);
  return pids;
}

/** A harness that runs a process of its own, and a shell with another: `outer` is the harness, `direct` its child, and `inner` runs under `shell`. */
interface Tree {
  outer: number;
  direct: number;
  shell: number;
  inner: number;
}

const tree = async (t: test.TestContext): Promise<Tree> =>
  (await processes(t, "echo outer $$; sleep 900 >/dev/null & echo direct $!; /bin/sh -c 'echo shell $$; sleep 900 >/dev/null & echo inner $!; wait' & wait", ['outer', 'direct', 'shell', 'inner'])) as unknown as Tree;

/** The child's pane: its shell, and two harness stand-ins under it. */
const paneTree = async (t: test.TestContext): Promise<{ shell: number; harness: number; second: number }> => (await processes(t, 'echo shell $$; sleep 900 >/dev/null & echo harness $!; sleep 900 >/dev/null & echo second $!; wait', ['shell', 'harness', 'second'])) as { shell: number; harness: number; second: number };

/** A process outside the pane: its starter ended, so init adopted it, as it adopts a desktop app's main process. */
const detached = async (t: test.TestContext): Promise<number> => (await processes(t, 'sleep 900 >/dev/null & echo app $!', ['app']))['app'] as number;

/** The launch line Bellwether gives a Claude Code child, which names the child's own file. */
const started = (): Partial<ParentHello> => ({ argv: ['claude', `--mcp-config=${mcpConfigPath(CHILD_ID)}`] });


/** Claude Code's own record of the session a process runs. */
function sessionFile(pid: number, session: string): void {
  const dir = path.join(process.env['CLAUDE_CONFIG_DIR'] as string, 'sessions');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${pid}.json`), JSON.stringify({ pid, sessionId: session, cwd: '/' }));
}

const reports = (harness: Harness = 'claude-code'): string[] => (store().reportsSince(parentId(harness, PARENT.session), { bytes: 0, units: 0 })?.reports ?? []).map((report) => report.text);
const told = (who: Said): boolean => who.messages.some((text) => /You are not that child/.test(text));

/** The session cannot act as the child, and nothing it asked for reached the child. */
async function assertNotTheChild(space: Room, who: Said, session: string): Promise<void> {
  // A session refused before has heard why already, so the notice alone does not tell of this verdict.
  await verdict(space, session);
  await until('the session to hear why', () => told(who));
  await assert.rejects(who.client.tool('parent_report', { status: 'done', text: 'not mine to send' }), /nobody to report to/);
  await assert.rejects(who.client.tool('request_retirement', {}), /sent none/);
  assert.equal(localParentOf(CHILD_ID)?.child.retireIntent, undefined, 'the child was not retired');
  assert.deepEqual(reports(space.harness).filter((text) => /not mine/.test(text)), []);
  const record = readParent(parentId(space.harness, session));
  assert.equal(record?.childId, undefined, 'its record claims no child id');
  assert.equal(record?.paneId, undefined, 'its record claims no pane');
}

/** The session acts as the child, and nothing told it otherwise. */
async function assertTheChild(space: Room, who: Said, text: string): Promise<void> {
  assert.match(await who.client.tool('parent_report', { status: 'progress', text }), /^Reported progress/);
  assert.ok(reports(space.harness).includes(text));
  assert.equal(told(who), false, 'nothing tells it that it is not the child');
}

/**
 * Wait for the daemon to take the claim off a session, which it does just
 * after the later of the two hellos. Where it never does, the wait ends, and
 * the case says what the session could still do.
 */
async function verdict(space: Room, session: string): Promise<void> {
  for (let waited = 0; waited < 2_000 && readParent(parentId(space.harness, session))?.childId; waited += 20) await new Promise((resolve) => setTimeout(resolve, 20));
}

/** A connection of a session's own making, whose hello is on its way and may never be answered. */
function helloOnly(t: test.TestContext, space: Room, hello: ParentHello): net.Socket {
  const socket = net.connect(space.socketPath);
  socket.on('error', () => {});
  t.after(() => socket.destroy());
  socket.write(`${JSON.stringify({ type: 'hello', protocol: DAEMON_PROTOCOL, client: 'claim-bound', parent: hello })}\n`);
  return socket;
}

/** The session cannot report as the child. It says nothing of a notice, so it reads the same with and without one. */
const assertNoReport = (who: Said, why: string): Promise<void> => assert.rejects(who.client.tool('parent_report', { status: 'done', text: 'not mine to send' }), /nobody to report to/, why);

/**
 * What issue #849 is about, before any notice: the parent messages the child,
 * and the app asks to report and to retire. The answer lists what it managed.
 */
async function actsOfTheApp(space: Room, app: Said, child: Said): Promise<string[]> {
  await verdict(space, APP);
  const did: string[] = [];
  const parent = await space.say(PARENT.session, undefined, { childId: undefined, paneId: PARENT.pane });
  const read = (who: Said): boolean => who.messages.some((text) => text.includes('Only for the child.'));
  await parent.client.tool('agent_send', { child: 'orchestrator', text: 'Only for the child.' });
  await until('either session to read the message', () => read(app) || read(child));
  if (read(app)) did.push("it read the child's message");
  if (!read(child)) did.push('the child did not get its message');
  if (await app.client.tool('parent_report', { status: 'progress', text: 'sent by the app' }).then(() => true, () => false)) did.push('its report reached the parent');
  await app.client.tool('request_retirement', {}).catch(() => {});
  if (localParentOf(CHILD_ID)?.child.retireIntent) did.push('it retired the child');
  return did;
}

interface Row {
  name: string;
  harness?: Harness;
  far?: boolean;
  /** What this machine's registry lacks about the child. */
  record?: 'none' | 'no session';
  /** Say the hellos, and give back the caller the row is about with the session it named last. */
  caller: (space: Room, at: Tree) => Promise<{ who: Said; session: string }>;
}

const nested = async (space: Room, pid: number | undefined, extra: Partial<ParentHello> = {}): Promise<{ who: Said; session: string }> => ({ who: await space.say(NESTED, pid, extra), session: NESTED });

const REFUSED: readonly Row[] = [
  { name: 'under a harness its own files name, with the child away', caller: (space, at) => (sessionFile(at.outer, CHILD.session), nested(space, at.direct)) },
  { name: 'under a harness its own files name, with the child connected', caller: async (space, at) => { sessionFile(at.outer, CHILD.session); await space.say(CHILD.session, at.outer, started()); return nested(space, at.direct); } },
  { name: 'under a harness known only by its connection, as a pi child', harness: 'pi', caller: async (space, at) => { await space.say(CHILD.session, at.outer); return nested(space, at.direct); } },
  { name: 'under the harness of a connection that is not the child', caller: async (space, at) => { await space.say(OTHER, at.outer, { childId: undefined, paneId: undefined }); return nested(space, at.direct); } },
  { name: 'from an adapter that sends no pid, found by its session file', caller: (space, at) => { sessionFile(at.outer, CHILD.session); sessionFile(at.direct, NESTED); return nested(space, undefined); } },
  { name: 'from an adapter that names no process of its own', caller: (space, at) => (sessionFile(at.outer, CHILD.session), nested(space, at.direct, { instance: undefined })) },
  { name: 'on a line that names the child\'s own file', caller: (space, at) => (sessionFile(at.outer, CHILD.session), nested(space, at.direct, started())) },
  { name: 'with no pane in its hello', caller: (space, at) => (sessionFile(at.outer, CHILD.session), nested(space, at.direct, { paneId: undefined, workspaceId: undefined })) },
  { name: 'with another pane in its hello', caller: (space, at) => (sessionFile(at.outer, CHILD.session), nested(space, at.direct, { paneId: PARENT.pane })) },
  { name: 'under a child that cleared its session', caller: (space, at) => (sessionFile(at.outer, CLEARED), nested(space, at.direct)) },
  { name: 'after the daemon accepted the child\'s own adapter', caller: async (space, at) => { sessionFile(at.outer, CLEARED); await space.say(CLEARED, at.outer, started()); return nested(space, at.direct); } },
  { name: 'at a second hello, under a new session', caller: async (space, at) => { sessionFile(at.outer, CHILD.session); const { who } = await nested(space, at.direct); await who.client.reidentify(APP); return { who, session: APP }; } },
  { name: 'for a child whose parent runs on another machine', far: true, caller: (space, at) => (sessionFile(at.outer, CHILD.session), nested(space, at.direct)) },
  { name: 'for a child id with no record on this machine', record: 'none', caller: (space, at) => (sessionFile(at.outer, CHILD.session), nested(space, at.direct)) },
  { name: 'for a child whose record names no session', record: 'no session', caller: (space, at) => (sessionFile(at.outer, CHILD.session), nested(space, at.direct)) },
  { name: 'in a shell the harness runs, one level down', caller: (space, at) => (sessionFile(at.outer, CHILD.session), nested(space, at.inner)) },
  // The pane's shell is the one in between. A child whose herdr was started from a session meets this too, and issue #982 tracks it.
  ...(['answers', 'silent', 'error', 'no pane'] as const).map((says): Row => ({ name: `with the pane's shell between it and a harness above, when herdr ${says === 'no pane' ? 'has no such pane' : says === 'error' ? 'returns an error' : says === 'silent' ? 'stays silent' : 'answers'}`, caller: (space, at) => { space.herdr.says = says; sessionFile(at.outer, OTHER); return nested(space, at.inner); } })),
];

const ACCEPTED: readonly Row[] = [
  { name: 'the recorded session, whatever runs above it', caller: async (space, at) => { sessionFile(at.outer, OTHER); return { who: await space.say(CHILD.session, at.inner, started()), session: CHILD.session }; } },
  { name: 'a session with no harness above it, as after a /clear', caller: async (space, at) => { sessionFile(at.inner, CLEARED); return { who: await space.say(CLEARED, at.inner, started()), session: CLEARED }; } },
  { name: 'a new session of the adapter process the daemon accepted', caller: async (space, at) => { sessionFile(at.outer, OTHER); const who = await space.say(CHILD.session, at.inner, started()); await who.client.reidentify(CLEARED); return { who, session: CLEARED }; } },
  { name: 'under a harness process that runs the same session', caller: async (space, at) => { sessionFile(at.outer, CLEARED); return { who: await space.say(CLEARED, at.direct), session: CLEARED }; } },
  { name: 'a hello whose process nothing names', caller: async (space) => ({ who: await space.say(CLEARED, undefined), session: CLEARED }) },
];

test('every caller the nested check refuses stays refused', async (t) => {
  for (const row of REFUSED) {
    await t.test(row.name, async (t) => {
      const at = await tree(t);
      const space = await room(t, at.shell, { ...(row.harness ? { harness: row.harness } : {}), ...(row.far ? { far: true } : {}), ...(row.record ? { record: row.record } : {}) });
      const { who, session } = await row.caller(space, at);
      await assertNotTheChild(space, who, session);
    });
  }
});

test('every caller the nested check accepts stays accepted while no other claimant is displacing it', async (t) => {
  for (const row of ACCEPTED) {
    await t.test(row.name, async (t) => {
      const at = await tree(t);
      const space = await room(t, at.shell);
      const { who } = await row.caller(space, at);
      await assertTheChild(space, who, 'accepted');
    });
  }
});

test('a desktop app the child started, adopted by init, cannot report or retire as the child while the child is connected', async (t) => {
  for (const first of ['the child', 'the app'] as const) {
    await t.test(`${first} says hello first`, async (t) => {
      const pane = await paneTree(t);
      const space = await room(t, pane.shell);
      const outside = await detached(t);
      const early = first === 'the app' ? await space.say(APP, outside, { argv: ['app'] }) : undefined;
      const child = await space.say(CHILD.session, pane.harness, started());
      const app = early ?? (await space.say(APP, outside, { argv: ['app'] }));
      const did = await actsOfTheApp(space, app, child);
      assert.ok(did.length === 0, `the app acted as the child: ${did.join(', ')}`);
      await assertNotTheChild(space, app, APP);
      await assertTheChild(space, child, 'still the child');
      assert.equal(readParent(parentId('claude-code', CHILD.session))?.childId, CHILD_ID);
      const listed = (await daemonSessions(space.socketPath)).sessions.find((entry) => entry.session === APP);
      assert.equal(listed?.refusedClaim?.childId, CHILD_ID, 'doctor can name the connection');
      assert.match(listed?.refusedClaim?.reason ?? '', /runs outside the child's pane/);
    });
  }
});

/** Link a peer to the child, and give back a way for it to send the child a message. */
async function peerOf(space: Room): Promise<(text: string) => Promise<string>> {
  const director = parentId('claude-code', DIRECTOR.session);
  const link = { token: newPeerToken(), since: new Date().toISOString(), relation: 'peer' as const, kind: 'claude-code', host: LOCAL_HOST };
  linkPeerEntry({ address: CHILD_ID, name: 'orchestrator' }, { address: director, name: 'director', registryId: director, ...link });
  linkPeerEntry({ address: director, name: 'director' }, { address: CHILD_ID, name: 'orchestrator', registryId: parentId('claude-code', CHILD.session), ...link });
  const peer = await space.say(DIRECTOR.session, undefined, { childId: undefined, paneId: DIRECTOR.pane });
  return (text) => peer.client.tool('peer_send', { to: CHILD_ID, text });
}
const gotFromPeer = (who: Said, text: string): boolean => who.fromPeers.some((entry) => entry.includes(text));

// The parent's own messages take the other route, to the newest connection that
// claims the child, and the app case above covers it where the child says hello first.
test('a peer\'s message to a child that ran /clear reaches the child\'s own session, and not an app that said hello after it', async (t) => {
  const pane = await paneTree(t);
  const space = await room(t, pane.shell, { deliver: true });
  // The child's record goes on naming the session it cleared, which is connected no more.
  const child = await space.say(CHILD.session, pane.harness, started());
  await child.client.reidentify(CLEARED);
  const app = await space.say(APP, await detached(t));
  await verdict(space, APP);
  await (await peerOf(space))('From a peer.');
  await until('either session to get the peer message', () => gotFromPeer(app, 'From a peer.') || gotFromPeer(child, 'From a peer.'));
  assert.equal(gotFromPeer(app, 'From a peer.'), false, 'the app got the message a peer sent to the child');
  assert.ok(gotFromPeer(child, 'From a peer.'), 'the child got it');
});

test('only the adapter process the daemon accepted skips the nested check: a refused app is refused again after the child\'s next hello', async (t) => {
  const pane = await paneTree(t);
  const space = await room(t, pane.shell);
  const child = await space.say(CHILD.session, pane.harness, started());
  const outside = await detached(t);
  const app = await space.say(APP, outside);
  await assertNotTheChild(space, app, APP);
  await child.client.reidentify(CLEARED);
  await assertTheChild(space, child, 'after its own second hello');
  await app.client.reidentify('sess-desktop-app2');
  await assertNotTheChild(space, app, 'sess-desktop-app2');
  await assertTheChild(space, child, 'and still the child');
});

// A nested run on the recorded session is accepted, so its adapter is remembered and its next hello skips the walk.
// What comes between decides whether it still does, and the nested check alone gives the same answer in each row.
test('which hello between makes the daemon forget the remembered adapter', async (t) => {
  const rows: readonly { name: string; forgotten: boolean; displaced?: true; between: (space: Room, second: number) => Promise<unknown> }[] = [
    { name: 'an app outside the pane: the run is walked again, and refused', forgotten: true, displaced: true, between: async (space) => space.say(APP, await detached(t)) },
    { name: 'an app outside the pane whose hello names no adapter process: the run still skips the walk', forgotten: false, displaced: true, between: async (space) => space.say(APP, await detached(t), { instance: undefined }) },
    { name: 'another nested run, refused as nested: the run still skips the walk', forgotten: false, between: async (space, second) => { const other = await space.say(OTHER, second); await assertNotTheChild(space, other, OTHER); } },
  ];
  for (const row of rows) {
    await t.test(row.name, async (t) => {
      const pane = (await processes(t, "echo shell $$; /bin/sh -c 'echo harness $$; sleep 900 >/dev/null & echo nested $!; sleep 900 >/dev/null & echo second $!; wait' & wait", ['shell', 'harness', 'nested', 'second'])) as { shell: number; harness: number; nested: number; second: number };
      const space = await room(t, pane.shell);
      sessionFile(pane.harness, CLEARED);
      await space.say(CLEARED, pane.harness, started());
      const run = await space.say(CHILD.session, pane.nested, { instance: 'adapter-of-the-run' });
      await assertTheChild(space, run, 'on the recorded session');
      await row.between(space, pane.second);
      if (row.displaced) await verdict(space, APP);
      await run.client.reidentify(NESTED);
      if (row.forgotten) {
        await assertNoReport(run, 'the nested run is walked again');
        await assertNotTheChild(space, run, NESTED);
      } else await assertTheChild(space, run, 'the same adapter process');
      // The one line of this case that the nested check alone fails: it never refuses the app.
      if (row.displaced) assert.equal(readParent(parentId('claude-code', APP))?.childId, undefined, 'the app itself was refused');
    });
  }
});

/** The child's pane, with the child's harness in it and another one started by hand that runs a process of its own. */
const sharedPane = async (t: test.TestContext): Promise<{ shell: number; child: number; other: number; nested: number }> =>
  (await processes(t, "echo shell $$; sleep 900 >/dev/null & echo child $!; /bin/sh -c 'echo other $$; sleep 900 >/dev/null & echo nested $!; wait' & wait", ['shell', 'child', 'other', 'nested'])) as { shell: number; child: number; other: number; nested: number };

// The nested check knows a harness without session files, such as pi, only by its attached connection. So a hello
// has to attach as soon as the nested check accepted it: whatever it waits for hides that harness from the check.
test('a run nested under a harness whose own hello just came is refused, while herdr is silent', async (t) => {
  for (const where of ['by hand in the child\'s pane', 'outside the pane'] as const) {
    await t.test(`the harness runs ${where}`, async (t) => {
      const pane = await sharedPane(t);
      const outside = where === 'outside the pane' ? await tree(t) : undefined;
      const [above, below] = outside ? [outside.outer, outside.direct] : [pane.other, pane.nested];
      const space = await room(t, pane.shell);
      await space.say(CHILD.session, pane.child, started());
      space.herdr.says = 'silent';
      const before = space.herdr.asked;
      let answered = false;
      const other = space.say(OTHER, above, { harness: 'pi' }).then(() => (answered = true));
      await until('the harness to be answered, or its hello to wait for herdr', () => answered || space.herdr.asked > before);
      const run = await space.say(NESTED, below);
      await other;
      await assertNoReport(run, 'the run holds no claim');
      space.herdr.says = 'answers';
      await run.client.reidentify('sess-nested-run2');
      await assertNoReport(run, 'nor at its next hello');
      await assertNotTheChild(space, run, 'sess-nested-run2');
    });
  }
});

test('a run nested under a harness whose connection closed while its hello was judged is refused', async (t) => {
  const pane = await sharedPane(t);
  const space = await room(t, pane.shell);
  await space.say(CHILD.session, pane.child, started());
  // The nested check itself asks herdr for the session in the pane, so the hello waits there on any version.
  space.herdr.sessions = 'silent';
  helloOnly(t, space, space.hello(OTHER, pane.other, { harness: 'pi' })).end();
  await until('the daemon to give up on the session in the pane', () => space.log.some((line) => /could not read the session herdr reports in pane/.test(line)));
  space.herdr.sessions = 'answers';
  const run = await space.say(NESTED, pane.nested);
  await assertNoReport(run, 'the run holds no claim');
  await assertNotTheChild(space, run, NESTED);
});

/** A nested run that holds the claim on the recorded session, so its adapter is remembered, beside the child on the session it cleared to. */
async function rememberedRun(t: test.TestContext, before?: (space: Room) => Promise<void>): Promise<{ space: Room; run: Said }> {
  const pane = (await processes(t, "echo shell $$; /bin/sh -c 'echo harness $$; sleep 900 >/dev/null & echo nested $!; wait' & wait", ['shell', 'harness', 'nested'])) as { shell: number; harness: number; nested: number };
  const space = await room(t, pane.shell);
  sessionFile(pane.harness, CLEARED);
  await before?.(space);
  await space.say(CLEARED, pane.harness, started());
  return { space, run: await space.say(CHILD.session, pane.nested, { instance: 'adapter-of-the-run' }) };
}

test('an app\'s hello replaces the remembered adapter at once, while herdr is silent', async (t) => {
  for (const closes of [false, true]) {
    await t.test(closes ? 'and the app closed its connection' : 'and the app stays', async (t) => {
      const { space, run } = await rememberedRun(t);
      const outside = await detached(t);
      space.herdr.says = 'silent';
      const before = space.herdr.asked;
      let answered = false;
      const app = helloOnly(t, space, space.hello(APP, outside));
      app.on('data', () => (answered = true));
      await until('the app to be answered, or its hello to wait for herdr', () => answered || space.herdr.asked > before);
      if (closes) app.destroy();
      await run.client.reidentify(NESTED);
      await assertNoReport(run, 'the nested run is walked again');
    });
  }
});

test('a second check that ends after another hello was accepted leaves that adapter remembered', async (t) => {
  let release = (): void => {};
  const outside = await detached(t);
  let app: Said | undefined;
  const { space, run } = await rememberedRun(t, async (space) => {
    app = await space.say(APP, outside);
    space.herdr.until = new Promise((resolve) => (release = resolve));
  });
  // The app came first. The checks its rivals' hellos started still wait for herdr, and the run was accepted last.
  // Only the notice tells of the verdict here.
  const refused = (): boolean => app !== undefined && told(app);
  assert.equal(refused(), false, 'no verdict yet');
  release();
  for (let waited = 0; waited < 2_000 && !refused(); waited += 20) await new Promise((resolve) => setTimeout(resolve, 20));
  await run.client.reidentify(NESTED);
  await assertTheChild(space, run, 'the same adapter process');
  assert.equal(refused(), true, 'the app itself was refused');
});

test('a hello is answered and attached without waiting for herdr to name the pane\'s shell', async (t) => {
  const pane = await paneTree(t);
  const space = await room(t, pane.shell);
  await space.say(CHILD.session, pane.harness, started());
  space.herdr.says = 'silent';
  // The daemon gives herdr 2 s, so an answer before that came without herdr's.
  const late = new Promise<'late'>((resolve) => setTimeout(() => resolve('late'), 1_500).unref());
  assert.notEqual(await Promise.race([space.say(APP, await detached(t)), late]), 'late', 'the hello waited for herdr');
  assert.ok((await daemonSessions(space.socketPath)).sessions.some((entry) => entry.session === APP), 'it is attached');
});

test('until the verdict, an app that says hello second can do what it could before this rule, and nothing after it', async (t) => {
  const pane = await paneTree(t);
  const unread = { id: 'm-00000849', text: 'Rebase before you push.', at: new Date().toISOString(), from: 'lead', path: 'session', preview: 'Rebase', via: 'claude-channel' };
  const space = await room(t, pane.shell, { child: { messages: [unread] } as unknown as Partial<ChildRecord> });
  // The child's adapter takes no messages here, so this one still waits when the app comes.
  const child = await space.say(CHILD.session, pane.harness, { ...started(), accepts: ['tools'] });
  space.herdr.says = 'error';
  const app = await space.say(APP, await detached(t), { argv: ['app'], channels: ['server:app'] });
  await until('the app to get the child\'s unread message', () => app.messages.some((text) => text.includes('Rebase before you push.')));
  await assertTheChild(space, app, 'sent by the app');
  assert.deepEqual(localParentOf(CHILD_ID)?.child.argv, ['app'], 'its launch line is on the child\'s record');
  assert.deepEqual(localParentOf(CHILD_ID)?.child.channels, ['server:app'], 'and so are its channels');
  space.herdr.says = 'answers';
  await child.client.reidentify(CLEARED);
  await assertNotTheChild(space, app, APP);
  assert.deepEqual(localParentOf(CHILD_ID)?.child.argv, started().argv, 'the child\'s next hello puts its own line back');
});

test('a displaced session holds the claim again at its next hello, once the one in the pane left', async (t) => {
  const pane = await paneTree(t);
  const space = await room(t, pane.shell);
  const inPane = await space.say(CHILD.session, pane.harness, started());
  const byHand = await space.say(CLEARED, await detached(t));
  await assertNotTheChild(space, byHand, CLEARED);
  await inPane.client.close();
  await until('the one in the pane to be gone', () => !!readParent(parentId('claude-code', CHILD.session))?.disconnectedAt);
  await byHand.client.reidentify('sess-by-hand-0002');
  assert.match(await byHand.client.tool('parent_report', { status: 'progress', text: 'the child again' }), /^Reported progress/);
});

test('an app whose hello herdr did not answer for loses the claim at the next hello for the child', async (t) => {
  const pane = await paneTree(t);
  const space = await room(t, pane.shell);
  const child = await space.say(CHILD.session, pane.harness, started());
  space.herdr.says = 'error';
  const app = await space.say(APP, await detached(t));
  await until('the daemon to ask after the hello', () => space.herdr.asked >= 1);
  assert.match(await app.client.tool('parent_report', { status: 'progress', text: 'as before the rule' }), /^Reported progress/);
  space.herdr.says = 'answers';
  await child.client.reidentify(CLEARED);
  await assertNotTheChild(space, app, APP);
  await assertTheChild(space, child, 'still the child');
});

test('a child outside its pane keeps the id where the rule has no proof', async (t) => {
  const settle = async (space: Room, from: number): Promise<void> => {
    // A verdict that names nobody leaves no trace, so the wait covers the daemon's own read of herdr and ps.
    await until('the daemon to look, or to need no look', () => space.herdr.asked >= from);
    await new Promise((resolve) => setTimeout(resolve, 300));
  };
  await t.test('under tmux, on a line that names its file, beside a claude started by hand in the pane', async (t) => {
    const pane = await paneTree(t);
    const space = await room(t, pane.shell);
    const child = await space.say(CLEARED, await detached(t), started());
    const byHand = await space.say(APP, pane.harness);
    await settle(space, 1);
    await assertTheChild(space, child, 'under tmux');
    await assertTheChild(space, byHand, 'by hand, as before the rule');
  });
  await t.test('and an app beside a child under tmux keeps its claim, because the child is not inside the pane', async (t) => {
    const pane = await paneTree(t);
    const space = await room(t, pane.shell);
    const child = await space.say(CHILD.session, await detached(t), started());
    const app = await space.say(APP, await detached(t));
    await settle(space, 1);
    await assertTheChild(space, app, 'as before the rule');
    await assertTheChild(space, child, 'under tmux too');
  });
  await t.test('on the session the one in the pane runs', async (t) => {
    const pane = await paneTree(t);
    const space = await room(t, pane.shell);
    await space.say(CHILD.session, pane.harness, started());
    const again = await space.say(CHILD.session, await detached(t), { instance: 'resumed-by-hand' });
    await settle(space, 1);
    await assertTheChild(space, again, 'one session, two processes');
  });
  await t.test('as a pi child, whose line has no such file', async (t) => {
    const pane = await paneTree(t);
    const space = await room(t, pane.shell, { harness: 'pi' });
    await space.say(CHILD.session, pane.harness);
    const outside = await space.say(CLEARED, await detached(t));
    await settle(space, 0);
    await assertTheChild(space, outside, 'issue #980');
  });
});
