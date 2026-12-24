// A machine where a session can run outside herdr's panes (issues #1023 and
// #1028): a daemon in process with its real services, against the fake herdr,
// a parent with one child on its record, and sessions that are bare daemon
// clients. A session's harness is a real process, because the check before a
// start reads pids and start times from the operating system. Herdr opens no
// tab here, so a start that gets past every check shows as a tab it asked for.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import type test from 'node:test';
import { LOCAL_HOST } from '../../src/core/machine.ts';
import { mcpConfigPath } from '../../src/core/paths.ts';
import { newPluginToken, tokenHash } from '../../src/core/plugins.ts';
import { mutateParent, emptyParent, parentId, readParent, saveParent, updateChild, upsertChild } from '../../src/core/registry.ts';
import type { ChildRecord, Harness } from '../../src/core/types.ts';
import { DaemonClient, daemonPluginGrant, daemonConsult, daemonResume } from '../../src/daemon/client.ts';
import { PluginClient } from '../../src/daemon/plugin-client.ts';
import { formatRequest, type DaemonRequest, type ParentHello } from '../../src/daemon/protocol.ts';
import { startDaemon } from '../../src/daemon/server.ts';
import { startFakeHerdr } from './fake-herdr.ts';
import { fakeWorld } from './fake-world.ts';
import { CLAUDE_EMPTY } from './ghost-screens.ts';
import { isolate } from './isolated.ts';
import { until } from './until.ts';

export const CHILD_ID = 'c49dc49dc49dc49d';
export const PARENT = { pane: 'w1:p0', session: 'sess-parent-0001' };
export const CHILD = { pane: 'w1:p1', session: 'sess-child-live1' };
/** The session the child's pane runs after a /clear. */
export const CLEARED = 'sess-child-cleared';
/** A session outside herdr that never had a child id. */
export const OUTSIDE = 'sess-outside-herdr';

export const idOf = (session: string, harness: Harness = 'claude-code'): string => parentId(harness, session);
export const childNow = (): ChildRecord => readParent(idOf(PARENT.session))?.children.find((child) => child.id === CHILD_ID) as ChildRecord;

export interface Room {
  root: string;
  /** Every tab a start asked herdr for. */
  opened: string[];
  /** The requests herdr got, by method. */
  asked: string[];
  /** Stop herdr from answering which processes run in a pane. */
  herdr: { processInfo: ProcessInfoAnswer };
  /** Have herdr name another session in the child's pane, as after a /clear, or no agent there while its program runs on. */
  shows: (session: string | undefined) => void;
  /** Take the harness out of the child's pane, which then shows its shell. */
  leaves: () => void;
  /** Have herdr report this process as the one in front in the child's pane. */
  foreground: (pid: number) => void;
  /** A session's hello. `harnessPid` is the process that runs its harness. */
  say: (session: string, harnessPid: number | undefined, extra?: Partial<ParentHello>) => Promise<DaemonClient>;
  /** The child's own hello, on the launch line Bellwether gave it. */
  sayChild: (harnessPid: number) => Promise<DaemonClient>;
  /** Give a session the transcript a start checks for. */
  transcript: (session: string) => void;
  resume: (session: string) => Promise<string>;
  /** An answer a person saved on a card, which the inbox's plugin hands the daemon as a start. */
  inbox: (target: string) => Promise<string>;
  /** A tool call of the parent's session. */
  tool: (name: string, args: Record<string, unknown>) => Promise<string>;
  /** `bellwether knowledge consult`. */
  consult: (target: string) => Promise<string>;
  /** A pane no registry knows, whose session herdr names. */
  stranger: (pane: string, session: string, shell: number) => void;
  /** A request the daemon of a parent on another machine sends this one, and its answer. */
  relay: (request: DaemonRequest) => Promise<string>;
}

/** What a start answered, whether it went ahead or not. */
const said = (promise: Promise<unknown>): Promise<string> => promise.then((value) => (typeof value === 'string' ? value : JSON.stringify(value)), (error: Error) => `${error.name}: ${error.message}`);

/** How the fake herdr takes `pane.process_info`: as today, with an error, as one from before the method, without the shell, or not at all. */
export type ProcessInfoAnswer = 'answers' | 'error' | 'unknown method' | 'no shell' | 'silent';

export async function room(t: test.TestContext, shellPid: number, options: { child?: Partial<ChildRecord> } = {}): Promise<Room> {
  // The daemon refuses a start from the inbox on a busy machine, which no case here asks about.
  t.mock.method(os, 'loadavg', () => [0, 0, 0]);
  const { root, home } = isolate(t, 'bellwether-running-');
  const world = fakeWorld('w1');
  for (const party of [PARENT, CHILD]) world.add({ pane_id: party.pane, agent: 'claude', agent_status: 'idle', cwd: root, agent_session: { agent: 'claude', kind: 'id', source: 'herdr:claude', value: party.session }, ...(party === CHILD ? { shellPid } : {}) });
  const opened: string[] = [];
  const asked: string[] = [];
  const herdr: Room['herdr'] = { processInfo: 'answers' };
  let front: number | undefined;
  const fake = await startFakeHerdr({
    hold: (request) => request.method === 'pane.process_info' && herdr.processInfo === 'silent',
    respond: (request) => {
      asked.push(request.method);
      if (request.method === 'pane.process_info' && herdr.processInfo === 'error') return { error: { code: 'internal', message: 'herdr is starting' } };
      if (request.method === 'pane.process_info' && herdr.processInfo === 'unknown method') return { error: { code: 'method_not_found', message: 'unknown method pane.process_info' } };
      if (request.method === 'pane.process_info' && herdr.processInfo === 'no shell') return { result: { type: 'pane_process_info', process_info: { pane_id: CHILD.pane } } };
      if (request.method === 'pane.process_info' && front) return { result: { type: 'pane_process_info', process_info: { pane_id: CHILD.pane, shell_pid: shellPid, foreground_process_group_id: front, foreground_processes: [{ argv: ['claude'] }] } } };
      if (request.method !== 'tab.create') return world.respond(request);
      opened.push(JSON.stringify(request.params));
      return { error: { code: 'internal', message: 'this herdr opens no tab' } };
    },
  });
  world.emit = (frame) => fake.send(frame);
  process.env['HERDR_SOCKET_PATH'] = fake.socketPath;
  const socketPath = path.join(home, 'daemon.sock');
  const at = new Date(Date.now() - 60_000).toISOString();
  saveParent(emptyParent('claude-code', PARENT.session, root, { paneId: PARENT.pane, workspaceId: 'w1', host: LOCAL_HOST }));
  upsertChild(idOf(PARENT.session), { id: CHILD_ID, name: 'orchestrator', kind: 'claude', harness: 'claude-code', paneId: CHILD.pane, host: LOCAL_HOST, cwd: root, origin: 'spawn', startedAt: at, lastStatus: 'idle', statusChangedAt: at, lastBusyAt: at, depth: 1, session: { kind: 'id', value: CHILD.session }, ...options.child } as ChildRecord);
  const daemon = await startDaemon({ socketPath, home, pruneEveryMs: false });
  const clients: { close: () => unknown }[] = [];
  const say: Room['say'] = async (session, harnessPid, extra = {}) => {
    const hello: ParentHello = { harness: 'claude-code', session, cwd: root, host: os.hostname(), depth: 0, herdrSocket: fake.socketPath, accepts: ['message', 'tools'], instance: `adapter-of-${session}`, ...(harnessPid === undefined ? {} : { harnessPid }), ...extra };
    const client = await DaemonClient.connect(hello, { socketPath, home, spawn: false });
    clients.push(client);
    return client;
  };
  t.after(async () => {
    for (const client of clients) await client.close();
    await daemon.close();
    await fake.stop();
  });
  let parent: DaemonClient | undefined;
  let answers = 0;
  return {
    root,
    opened,
    asked,
    herdr,
    shows: (session) => {
      const pane = world.panes.get(CHILD.pane) as unknown as Record<string, unknown>;
      if (session) pane['agent_session'] = { agent: 'claude', kind: 'id', source: 'herdr:claude', value: session };
      else for (const key of ['agent', 'agent_session']) delete pane[key];
    },
    leaves: () => {
      const pane = world.panes.get(CHILD.pane) as unknown as Record<string, unknown>;
      for (const key of ['agent', 'agent_session']) delete pane[key];
      pane['foreground'] = 'shell';
    },
    foreground: (pid) => void (front = pid),
    say,
    sayChild: (harnessPid) => say(CHILD.session, harnessPid, { depth: 1, childId: CHILD_ID, paneId: CHILD.pane, workspaceId: 'w1', argv: ['claude', `--mcp-config=${mcpConfigPath(CHILD_ID)}`] }),
    transcript: (session) => {
      const dir = path.join(process.env['CLAUDE_CONFIG_DIR'] as string, 'projects', root.replace(/[^A-Za-z0-9]/g, '-'));
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, `${session}.jsonl`), `${JSON.stringify({ type: 'user', sessionId: session, cwd: root, timestamp: at, message: { role: 'user', content: 'hello' } })}\n`);
    },
    resume: (session) => said(daemonResume({ target: idOf(session), herdrSocket: fake.socketPath }, { home, socketPath, spawn: false })),
    inbox: async (target) => {
      const token = newPluginToken();
      await daemonPluginGrant({ name: 'example-inbox', visibility: 'machine', tokenSha256: tokenHash(token) }, { socketPath, home });
      const { client } = await PluginClient.connect({ name: 'example-inbox', token, socketPath });
      try {
        return await said(client.resume({ key: `card-1/answer-${(answers += 1)}`, to: target, text: 'Go on.', by: 'person' }));
      } finally {
        client.close();
      }
    },
    tool: async (name, args) => {
      parent ??= await say(PARENT.session, undefined, { paneId: PARENT.pane, workspaceId: 'w1' });
      return said(parent.tool(name, args));
    },
    consult: (target) => said(daemonConsult({ target, herdrSocket: fake.socketPath }, { home, socketPath, spawn: false })),
    stranger: (pane, session, shell) => void world.add({ pane_id: pane, agent: 'claude', agent_status: 'idle', cwd: root, agent_session: { agent: 'claude', kind: 'id', source: 'herdr:claude', value: session }, shellPid: shell, screen: CLAUDE_EMPTY }),
    relay: (request) =>
      new Promise((resolve, reject) => {
        const socket = net.connect(socketPath, () => socket.write(formatRequest(request)));
        let text = '';
        socket.setEncoding('utf8').on('error', reject).on('data', (chunk: string) => {
          text += chunk;
          if (!text.includes('\n')) return;
          socket.destroy();
          resolve(text);
        });
      }),
  };
}

/** The child ran /clear in its pane, and the session it ran before was resumed by hand outside that pane. */
export async function resumedByHand(space: Room, at: { harness: number; outside: number }): Promise<DaemonClient> {
  const child = await space.sayChild(at.harness);
  await child.reidentify(CLEARED);
  space.shows(CLEARED);
  await until('the record of the cleared session', () => readParent(idOf(CLEARED))?.childId === CHILD_ID);
  // Issue #1028 describes this state: the old session has a record of its own,
  // without the child id. The setup writes it, and doesn't show how it comes about.
  mutateParent(idOf(CHILD.session), (record) => void delete record.childId);
  return space.say(CHILD.session, at.outside, { argv: ['claude', '--resume', CHILD.session], instance: 'adapter-by-hand' });
}

/** Mark the child's run as ended, and take its harness out of the pane. */
export function childEnds(space: Room, at = new Date(Date.now() - 60_000)): void {
  space.leaves();
  updateChild(idOf(PARENT.session), CHILD_ID, (entry) => void Object.assign(entry, { exitedAt: at.toISOString() }));
}

export interface Places {
  /** The shell of the child's pane. */
  shell: number;
  /** The harness in that pane. */
  harness: number;
  /** A harness outside the pane. */
  outside: number;
}

/** A pane's shell with a harness under it, and a harness that runs outside the pane. They end with the test. */
export async function places(t: test.TestContext): Promise<Places> {
  const start = (script: string, names: readonly string[]): Promise<number[]> => {
    const shell = spawn('/bin/sh', ['-c', script], { stdio: ['ignore', 'pipe', 'ignore'], detached: true });
    t.after(() => {
      try {
        process.kill(-(shell.pid as number), 'SIGKILL');
      } catch {
        // The test ended them all.
      }
    });
    let out = '';
    shell.stdout.setEncoding('utf8').on('data', (chunk: string) => (out += chunk));
    const pidOf = (name: string): number => Number(new RegExp(`^${name} (\\d+)$`, 'm').exec(out)?.[1]);
    return until('the stand-in processes to start', () => names.every((name) => pidOf(name) > 1)).then(() => names.map(pidOf));
  };
  const [shell, harness] = (await start('echo shell $$; sleep 900 >/dev/null & echo harness $!; wait', ['shell', 'harness'])) as [number, number];
  const [outside] = (await start('sleep 900 >/dev/null & echo outside $!; wait', ['outside'])) as [number];
  return { shell, harness, outside };
}

/** End a stand-in process and wait until the operating system no longer lists it. */
export async function ends(pid: number): Promise<void> {
  process.kill(pid, 'SIGKILL');
  await until(`process ${pid} to end`, () => !runs(pid));
}

function runs(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** Claude Code's own file for the session a process runs. */
export function processFile(pid: number, session: string, facts: { procStart?: string; startedAt?: number }): void {
  const dir = path.join(process.env['CLAUDE_CONFIG_DIR'] as string, 'sessions');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${pid}.json`), JSON.stringify({ pid, sessionId: session, cwd: '/', ...facts }));
}
