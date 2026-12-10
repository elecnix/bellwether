// Tier 2: the classifier reads a turn's activity from the harness's own record,
// and a redraw resets nothing (issue #693). Each case is one of the reports the
// issue replaced: a call that never returns under a spinner (#512), a child a
// watch wakes (#526), a ticking counter (#584), and the idle gap before a turn
// (#623). The pane's screen changes on every read, the way a spinner and an
// elapsed counter redraw it, so a case that passes does so without the screen.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { HerdrClient } from '../../src/core/herdr-client.ts';
import { emptyParent, readParent, saveParent } from '../../src/core/registry.ts';
import { PROMPT_NOTICE } from '../../src/core/report.ts';
import { ActivityBook, ACTIVITY_NOTICE } from '../../src/core/turn-clock.ts';
import { Watcher } from '../../src/core/watcher.ts';
import type { ChildRecord, OutboxEntry } from '../../src/core/types.ts';
import { DaemonClient, defaultDaemonSocket } from '../../src/daemon/client.ts';
import { startDaemon, type ServiceFactory } from '../../src/daemon/server.ts';
import type { ServiceDeps } from '../../src/daemon/service.ts';
import { runBellwetherTool, type ToolContext } from '../../src/integrations/tools.ts';
import { startFakeHerdr, type FakeHerdr, type RecordedRequest } from '../fixtures/fake-herdr.ts';
import { paneReadAnswer } from '../fixtures/ghost-screens.ts';

const PANE = 'w1:p1';
const MINUTE = 60_000;
/** Two minutes to stuck. The inactivity threshold is the record's own, five minutes unless a case sets it. */
const LIMITS = { idleMs: 40, blockedMs: 20, stuckMs: 2 * MINUTE };
const START = Date.parse('2026-12-02T15:20:00.000Z');
const COMMAND = 'jobs attach b2z23ymwu';

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

async function until(what: string, check: () => boolean, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await sleep(5);
  }
}

/** One pane whose herdr status a case moves by hand, with a spinner and a counter that redraw on every read. */
class Pane {
  status = 'working';
  seq = 1;
  stateSeq = 1;
  reads = 0;
  fake!: FakeHerdr;
  respond = (request: RecordedRequest): { result: unknown } | undefined => {
    if (request.method === 'pane.read') {
      this.reads += 1;
      const spinner = '⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏'[this.reads % 10];
      return { result: paneReadAnswer(request.params, `${spinner} ${COMMAND} (${this.reads}m10s)`, PANE) };
    }
    if (request.method === 'agent.get') return { result: { type: 'agent_info', agent: this.info() } };
    if (request.method === 'agent.list') return { result: { type: 'agent_list', agents: [this.info()] } };
    if (request.method === 'session.snapshot') return { result: { type: 'session_snapshot', snapshot: { panes: [], agents: [this.info()] } } };
    if (request.method === 'pane.list') return { result: { type: 'pane_list', panes: [{ pane_id: PANE }] } };
    return undefined;
  };
  private info(): Record<string, unknown> {
    return { pane_id: PANE, workspace_id: 'w1', tab_id: 'w1:t1', terminal_id: 'term-1', agent: 'claude', name: 'kid', agent_status: this.status, completion_seq: this.seq, state_change_seq: this.stateSeq };
  }
  set(status: string): void {
    this.status = status;
    this.stateSeq += 1;
    if (status === 'idle' || status === 'done') this.seq += 1;
    this.fake.send({ event: 'pane_agent_status_changed', data: { pane_id: PANE, workspace_id: 'w1', agent_status: status, completion_seq: this.seq, state_change_seq: this.stateSeq } });
  }
}

interface Rig {
  pane: Pane;
  /** What the parent received, oldest first, one entry per event. */
  published: OutboxEntry[];
  record(): ChildRecord | undefined;
  /** Move the watcher's clock, which is the clock every settle time reads. */
  advance(ms: number): void;
  /** Start another watcher on the same registry, with a book of its own, as a daemon that started again does. */
  restart(): void;
  childId: string;
}

interface Shape {
  child: Partial<ChildRecord> & Pick<ChildRecord, 'kind' | 'harness'>;
  limits?: typeof LIMITS;
  start?: number;
  status?: string;
  book?: ActivityBook;
}

async function rig(t: test.TestContext, shape: Shape): Promise<Rig> {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'bellwether-turn-activity-')));
  const previous = process.env['BELLWETHER_HOME'];
  process.env['BELLWETHER_HOME'] = home;
  const pane = new Pane();
  pane.status = shape.status ?? 'working';
  const fake = await startFakeHerdr({ respond: pane.respond });
  pane.fake = fake;
  let now = shape.start ?? START;
  const at = new Date(now).toISOString();
  const record = emptyParent('claude-code', `turn-activity-${Math.random().toString(36).slice(2)}`, home, { workspaceId: 'w1' });
  const childId = `c0ffee${Math.random().toString(16).slice(2, 6)}`;
  record.children.push({ id: childId, name: 'kid', paneId: PANE, tabId: 'w1:t1', host: 'local', startedAt: at, lastStatus: pane.status, statusChangedAt: at, lastBusyAt: at, depth: 1, completionSeq: pane.seq, ...shape.child } as ChildRecord);
  const parent = saveParent(record);
  const published: OutboxEntry[] = [];
  const watchers: Watcher[] = [];
  const begin = (book: ActivityBook | undefined): void => {
    const watcher = new Watcher({
      client: new HerdrClient({ socketPath: fake.socketPath }),
      parentId: parent.id,
      limits: shape.limits ?? LIMITS,
      tickMs: 15,
      // Any positive value lets every pass read the screen, so a case shows the screen does not count.
      screenPollMs: 1,
      now: () => now,
      ...(book ? { activity: book } : {}),
      onEntries: (entries) => {
        for (const entry of entries) if (!entry.read && !published.some((seen) => seen.receipt === entry.receipt)) published.push(entry);
      },
    });
    watchers.push(watcher);
    watcher.start();
  };
  begin(shape.book ?? new ActivityBook());
  t.after(async () => {
    for (const watcher of watchers) watcher.stop();
    await fake.stop();
    if (previous === undefined) delete process.env['BELLWETHER_HOME'];
    else process.env['BELLWETHER_HOME'] = previous;
    fs.rmSync(home, { recursive: true, force: true });
  });
  return {
    pane,
    published,
    childId,
    record: () => readParent(parent.id)?.children.find((entry) => entry.id === childId),
    advance(ms: number) {
      now += ms;
    },
    restart() {
      for (const watcher of watchers.splice(0)) watcher.stop();
      begin(new ActivityBook());
    },
  };
}

/** A Claude Code line that makes one call at `at`, and the line that records its result. */
function call(id: string, command: string, at: number): string {
  return JSON.stringify({ type: 'assistant', isSidechain: false, timestamp: new Date(at).toISOString(), message: { id: `msg_${id}`, role: 'assistant', content: [{ type: 'tool_use', id, name: 'Bash', input: { command } }] } });
}

function result(id: string, at: number): string {
  return JSON.stringify({ type: 'user', isSidechain: false, timestamp: new Date(at).toISOString(), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: 'finished' }] } });
}

function transcript(t: test.TestContext, lines: string[]): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'bellwether-turn-file-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'session.jsonl');
  fs.writeFileSync(file, lines.map((line) => `${line}\n`).join(''));
  return file;
}

const stucks = (r: Rig): OutboxEntry[] => r.published.filter((entry) => entry.event === 'stuck');
const notices = (r: Rig): OutboxEntry[] => r.published.filter((entry) => entry.event === 'inactive');

test('#512: a call held open under working, with the screen redrawing, draws one stuck event naming the tool and its age', async (t) => {
  const file = transcript(t, [call('toolu_1', COMMAND, START)]);
  const r = await rig(t, { child: { kind: 'claude', harness: 'claude-code', transcript: file } });
  r.advance(MINUTE + 50_000);
  await sleep(150);
  assert.deepEqual(stucks(r), [], 'nothing before the threshold');
  r.advance(20_000);
  await until('the stuck event', () => stucks(r).length > 0);
  const text = stucks(r)[0]!.text;
  assert.match(text, /has been inside one Bash call for 2 min: jobs attach b2z23ymwu\./u, text);
  assert.match(text, /herdr reports it working/u, text);
  assert.equal(r.record()?.stuckCall, 'toolu_1', 'the record keeps the call the event named');
  // The screen kept moving the whole time, and the call stays open: still one event.
  r.advance(10 * MINUTE);
  await sleep(200);
  assert.equal(stucks(r).length, 1, JSON.stringify(r.published));
  assert.ok(r.pane.reads > 0, 'the pane was read, and its redraws counted for nothing');
});

test('#512: the same call ending before the threshold draws no event', async (t) => {
  const file = transcript(t, [call('toolu_1', COMMAND, START)]);
  const r = await rig(t, { child: { kind: 'claude', harness: 'claude-code', transcript: file } });
  r.advance(MINUTE + 30_000);
  await sleep(100);
  fs.appendFileSync(file, `${result('toolu_1', START + MINUTE + 30_000)}\n`);
  await sleep(100);
  r.advance(MINUTE);
  await sleep(200);
  assert.deepEqual(r.published, []);
});

test('#693: a daemon that starts again does not tell the same call twice', async (t) => {
  const file = transcript(t, [call('toolu_1', COMMAND, START)]);
  const r = await rig(t, { child: { kind: 'claude', harness: 'claude-code', transcript: file } });
  r.advance(2 * MINUTE + 10_000);
  await until('the stuck event', () => stucks(r).length === 1);
  // The new watcher's clock is rebuilt from the transcript's tail, and finds the same call open.
  r.restart();
  r.advance(5 * MINUTE);
  await sleep(250);
  assert.equal(stucks(r).length, 1, JSON.stringify(r.published));
});

test('#526: a child a watch wakes after longer than the stuck threshold draws no stuck event', async (t) => {
  // The child ended its turn to sleep on its watch, and has been done for six minutes.
  const file = transcript(t, [call('toolu_m', 'Monitor ci', START), result('toolu_m', START + 1_000)]);
  const r = await rig(t, { child: { kind: 'claude', harness: 'claude-code', transcript: file }, status: 'done' });
  await sleep(100);
  r.advance(6 * MINUTE);
  await sleep(100);
  // The watch wakes it: a new turn, whose first call starts at once.
  r.pane.set('working');
  fs.appendFileSync(file, `${call('toolu_2', 'gh pr checks', START + 6 * MINUTE)}\n`);
  await sleep(100);
  r.advance(MINUTE);
  await sleep(200);
  assert.deepEqual(stucks(r), [], JSON.stringify(r.published));
});

test('#584: a child whose only screen change is a ticking counter reaches inactive at its threshold', async (t) => {
  // No call open, and the turn wrote nothing since it began: only the counter moves.
  const file = transcript(t, [call('toolu_1', 'ls', START - 1_000), result('toolu_1', START)]);
  const r = await rig(t, { child: { kind: 'claude', harness: 'claude-code', transcript: file, inactiveMs: 3 * MINUTE }, limits: { ...LIMITS, stuckMs: 60 * MINUTE } });
  for (let minute = 1; minute < 3; minute += 1) {
    r.advance(MINUTE);
    await sleep(80);
  }
  assert.equal(r.published.length, 0, 'nothing before the threshold');
  r.advance(MINUTE);
  await until('the inactivity notice', () => notices(r).length > 0);
  const text = notices(r)[0]!.text;
  assert.match(text, /no activity for 3 min/u, text);
  // The counter was on the screen the notice quotes, and it moved nothing.
  assert.match(text, /jobs attach b2z23ymwu \(\d+m10s\)/u, text);
});

test('#623: a child idle for ten minutes that starts a turn draws no stuck event in that turn\'s first threshold', async (t) => {
  const file = transcript(t, [call('toolu_1', 'ls', START - 1_000), result('toolu_1', START)]);
  const r = await rig(t, { child: { kind: 'claude', harness: 'claude-code', transcript: file }, status: 'idle' });
  await sleep(100);
  r.advance(10 * MINUTE);
  await sleep(100);
  r.pane.set('working');
  await sleep(100);
  // herdr loses the status inside the new turn, which is where a stuck event can speak.
  r.pane.set('unknown');
  r.advance(LIMITS.stuckMs - 10_000);
  await sleep(200);
  assert.deepEqual(stucks(r), [], JSON.stringify(r.published));
});

test('#512: a pi child whose extension reports a call that never returns draws one stuck event, through the daemon', async (t) => {
  // The daemon routes the notice through the same tool dispatch it gives every session.
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'bellwether-turn-pi-')));
  const saved = { child: process.env['BELLWETHER_CHILD'], pane: process.env['HERDR_PANE_ID'] };
  const start = Date.now();
  const book = new ActivityBook();
  const r = await rig(t, { child: { kind: 'pi', harness: 'pi' }, start, book });
  // The extension finds its daemon on the home's own socket, which this daemon listens on.
  const home = process.env['BELLWETHER_HOME'] as string;
  process.env['BELLWETHER_CHILD'] = r.childId;
  process.env['HERDR_PANE_ID'] = PANE;
  t.after(() => {
    for (const [key, value] of [['BELLWETHER_CHILD', saved.child], ['HERDR_PANE_ID', saved.pane]] as const) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    fs.rmSync(root, { recursive: true, force: true });
  });
  const calls: string[] = [];
  // The watcher reads the book this daemon's tool handler writes, as one daemon's service does.
  const factory: ServiceFactory = () => ({
    pending: () => [],
    markRead: () => {},
    onEvents: () => {},
    tool: (name, args, caller) => {
      calls.push(name);
      return runBellwetherTool({ activity: book } as ToolContext, name, args, caller);
    },
    watchPane: () => () => {},
    stop: () => {},
  });
  const daemon = await startDaemon({ socketPath: defaultDaemonSocket(home), home, factory });
  t.after(() => daemon.close());
  const handlers = new Map<string, ((event: unknown, ctx: unknown) => unknown)[]>();
  const pi = {
    on: (event: string, handler: (event: unknown, ctx: unknown) => unknown) => handlers.set(event, [...(handlers.get(event) ?? []), handler]),
    registerTool: () => {},
    sendMessage: (message: unknown) => told.push(JSON.stringify(message)),
  };
  const told: string[] = [];
  const fire = async (event: string, payload: unknown, ctx: unknown = {}): Promise<void> => {
    for (const handler of handlers.get(event) ?? []) await handler(payload, ctx);
  };
  const { default: bellwether } = (await import('../../src/integrations/pi/extension.ts')) as { default: (pi: unknown) => void };
  bellwether(pi);
  const ctx = { isIdle: () => false, sessionManager: { getSessionId: () => 'pi-session', getCwd: () => root, getEntries: () => [] } };
  await fire('session_start', {}, ctx);
  t.after(() => fire('session_shutdown', {}, ctx));
  await fire('agent_start', { type: 'agent_start' });
  await fire('message_end', { message: { role: 'assistant' } });
  await fire('tool_execution_start', { type: 'tool_execution_start', toolCallId: 'call_jobs', toolName: 'jobs', args: { command: 'attach b2z23ymwu' } });
  await until('the call in the book', () => book.read(r.childId, PANE)?.calls.length === 1).catch((error: Error) => {
    throw new Error(`${error.message}; the daemon saw ${JSON.stringify(calls)}, pi was told ${JSON.stringify(told)}, and the book holds ${JSON.stringify(book.read(r.childId, PANE))}`);
  });
  // The extension sends its dialog state once at the start, and then one notice per event of the turn.
  assert.deepEqual(calls.filter((name) => name !== PROMPT_NOTICE), [ACTIVITY_NOTICE, ACTIVITY_NOTICE, ACTIVITY_NOTICE]);
  r.advance(2 * MINUTE + 10_000);
  await until('the stuck event', () => stucks(r).length > 0);
  assert.match(stucks(r)[0]!.text, /has been inside one jobs call for 2 min: attach b2z23ymwu\./u);
  // The call returns: the extension says so, and the clock closes it.
  await fire('tool_execution_end', { type: 'tool_execution_end', toolCallId: 'call_jobs', toolName: 'jobs', result: {}, isError: false });
  await until('the call to close', () => book.read(r.childId, PANE)?.calls.length === 0);
  await fire('agent_end', { type: 'agent_end', messages: [] });
  r.advance(10 * MINUTE);
  await sleep(150);
  assert.equal(stucks(r).length, 1);
});

test("#693: two daemons in one process keep their own turn clocks, though their children share an id and a pane", async (t) => {
  // Tests start several daemons in one process, and child ids repeat across
  // homes: a clock held for the whole process would hand one home's open call
  // to another home's watcher.
  const childId = 'c0ffee693';
  const machines = [] as { books: ActivityBook[]; client: DaemonClient }[];
  for (const name of ['first', 'second']) {
    const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `bellwether-two-books-${name}-`)));
    const books: ActivityBook[] = [];
    const factory: ServiceFactory = (_parent, _id, deps: ServiceDeps) => {
      if (deps.activity) books.push(deps.activity);
      return {
        pending: () => [],
        markRead: () => {},
        onEvents: () => {},
        tool: (tool, args, caller) => runBellwetherTool((deps.activity ? { activity: deps.activity } : {}) as ToolContext, tool, args, caller),
        watchPane: () => () => {},
        stop: () => {},
      };
    };
    const socketPath = defaultDaemonSocket(home);
    const daemon = await startDaemon({ socketPath, home, factory });
    const client = await DaemonClient.connect({ harness: 'pi', session: `pi-${name}`, cwd: home, host: 'local', paneId: PANE, depth: 1, herdrSocket: path.join(home, 'herdr.sock'), childId }, { home, socketPath });
    t.after(async () => {
      client.close();
      await daemon.close();
      fs.rmSync(home, { recursive: true, force: true });
    });
    machines.push({ books, client });
  }
  const [first, second] = machines as [(typeof machines)[number], (typeof machines)[number]];
  await first.client.tool(ACTIVITY_NOTICE, { event: 'tool-start', id: 'call_one', tool: 'bash', at: Date.now() });
  await second.client.tool(ACTIVITY_NOTICE, { event: 'turn-start', at: Date.now() });
  assert.equal(first.books.length, 1, 'the first daemon gives its session a turn book');
  assert.equal(second.books.length, 1, 'the second daemon gives its session a turn book');
  assert.notEqual(first.books[0], second.books[0], 'each daemon keeps a book of its own');
  assert.equal(first.books[0]!.read(childId, PANE)?.calls.length, 1, "the first daemon's child has its call open");
  assert.deepEqual(second.books[0]!.read(childId, PANE)?.calls, [], "the second daemon's child, with the same id and pane, has none");
});
