// Tier 2: agent_compact against the fake herdr socket. A Claude Code session
// that compacts itself gets its reply first, the daemon waits for its turn to
// end, types /compact once into its own pane, and reports it compacted only
// once a new compact_boundary appears in the transcript. A draft in the input
// box refuses with a sentence and types nothing. A compaction with no boundary
// within its bound stalls and tells the session why. Each case runs in its own
// root. A far compaction whose relay answer was lost is told as unknown, never
// as one that did not run.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { HerdrApiError, HerdrClient } from '../../src/core/herdr-client.ts';
import { LOCAL_HOST } from '../../src/core/machine.ts';
import { bellwetherHome } from '../../src/core/paths.ts';
import { RelayLinks } from '../../src/daemon/relay-links.ts';
import { emptyParent, readParent, saveParent, updateChild, upsertChild } from '../../src/core/registry.ts';
import { hostName } from '../../src/core/spawn.ts';
import { claudeTranscriptPath } from '../../src/core/transcript.ts';
import { Watcher } from '../../src/core/watcher.ts';
import type { ChildRecord, ParentRecord } from '../../src/core/types.ts';
import { COMPACT_NUDGE, acceptCompactFromAfar, armCompactFromAfar, armPendingCompacts, compactForRelay, compactLines, type CompactHooks } from '../../src/core/compact.ts';
import { pruneState } from '../../src/core/hygiene.ts';
import { RelayAnswerLost } from '../../src/core/relay-answer.ts';
import { RELAY_SCHEMA, saveRelayRecord } from '../../src/core/relay-records.ts';
import { compactAnswered, compactRequested, compactTaken } from '../../src/core/requests.ts';
import type { RestartHooks } from '../../src/core/restart.ts';
import type { Inbox } from '../../src/core/send.ts';
import { runBellwetherTool, type ToolContext } from '../../src/integrations/tools.ts';
import { startFakeHerdr, type FakeHerdr, type RecordedRequest } from '../fixtures/fake-herdr.ts';
import { CLAUDE_DRAFT, CLAUDE_EMPTY } from '../fixtures/ghost-screens.ts';
import { fakeWorld, type FakeWorld } from '../fixtures/fake-world.ts';
import { isolate } from '../fixtures/isolated.ts';

interface Rig {
  fake: FakeHerdr;
  world: FakeWorld;
  client: HerdrClient;
}

async function herdr(t: test.TestContext): Promise<Rig> {
  const world = fakeWorld('w1');
  const fake = await startFakeHerdr({ respond: (request) => world.respond(request) });
  world.emit = (frame) => fake.send(frame);
  t.after(() => fake.stop());
  return { fake, world, client: new HerdrClient({ socketPath: fake.socketPath }) };
}

function folder(name: string): string {
  const dir = path.join(bellwetherHome(), 'folders', name);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

interface Ctx {
  tool: (name: string, args: Record<string, unknown>, caller?: { paneId?: string; childId?: string }) => Promise<string>;
  jobs: Map<string, Promise<void>>;
  told: string[];
  held: () => boolean;
  /** What the inbox delivered to a child, in order. */
  pushed: { childId: string; text: string }[];
  hooks: CompactHooks;
}

function context(id: string, rig: Rig, options: { proofTimeoutMs?: number; deferTimeoutMs?: number; relayCompact?: CompactHooks['relayCompact'] } = {}): Ctx {
  const watcher = new Watcher({ client: rig.client, parentId: id, onEntries: () => {} });
  const jobs = new Map<string, Promise<void>>();
  const service = new AbortController();
  const told: string[] = [];
  const pushed: { childId: string; text: string }[] = [];
  let holding = false;
  const inbox: Inbox = async (_parentId, child, message) => {
    pushed.push({ childId: child.id, text: message.text });
    return { delivered: true, via: 'session' };
  };
  const restart: RestartHooks = {
    signal: service.signal,
    defer: (key, job) => {
      if (jobs.has(key)) return;
      const running = job()
        .catch(() => undefined)
        .finally(() => jobs.delete(key));
      jobs.set(key, running);
    },
    deferTimeoutMs: options.deferTimeoutMs ?? 2_000,
    inbox,
    log: () => {},
  };
  const compact: CompactHooks = {
    ...restart,
    ...(options.proofTimeoutMs === undefined ? {} : { proofTimeoutMs: options.proofTimeoutMs }),
    ...(options.relayCompact ? { relayCompact: options.relayCompact } : {}),
    herdrFor: async (host) => {
      if (host === LOCAL_HOST || (options.relayCompact && host === 'child-box')) return rig.client;
      throw new Error(`herdr has no saved machine ${host}`);
    },
    hold: (value) => {
      holding = value;
    },
    notifySelf: (_parentId, text) => {
      told.push(text);
      return true;
    },
  };
  const ctx: ToolContext = { client: rig.client, clientFor: async (host) => (host === LOCAL_HOST ? rig.client : Promise.reject(new Error(`herdr has no saved machine ${host}`))), parentId: id, watcher, restart, compact };
  return { tool: (name, args, caller) => runBellwetherTool(ctx, name, args, caller), jobs, told, held: () => holding, pushed, hooks: compact };
}

function calls(fake: FakeHerdr, method: string): RecordedRequest[] {
  return fake.requests.filter((request) => request.method === method);
}

function setStatus(rig: Rig, paneId: string, status: 'idle' | 'working' | 'blocked' | 'done'): void {
  const pane = rig.world.panes.get(paneId);
  if (pane) pane.agent_status = status;
  rig.fake.send({ event: 'pane_agent_status_changed', data: { pane_id: paneId, agent_status: status } });
}

/** The Claude Code session's transcript file, with one line already in it. */
function transcript(session: string, cwd: string): string {
  const file = claudeTranscriptPath(session, cwd);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify({ type: 'user', message: { role: 'user', content: 'hello' } })}\n`);
  return file;
}

/** What Claude Code writes when a compaction finishes: a system entry that marks the boundary. */
function boundary(file: string): void {
  fs.appendFileSync(file, `${JSON.stringify({ type: 'system', subtype: 'compact_boundary', compactMetadata: { trigger: 'manual' } })}\n`);
}

function kid(cwd: string, session: string, status: 'idle' | 'working'): ChildRecord {
  const at = new Date(Date.now() - 3_600_000).toISOString();
  return { id: 'child-worker', name: 'worker', kind: 'claude', harness: 'claude-code', paneId: 'w1:p3', tabId: 'w1:t3', workspaceId: 'w1', host: LOCAL_HOST, origin: 'spawn', cwd, startedAt: at, lastStatus: status, statusChangedAt: at, lastBusyAt: at, depth: 1, session: { kind: 'id', value: session } };
}

function compactLog(): Record<string, unknown>[] {
  const file = path.join(bellwetherHome(), 'compact.log');
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line) as Record<string, unknown>) : [];
}

test('a Claude Code session compacting itself waits for its turn, types /compact once, and reports it only on the boundary', async (t) => {
  isolate(t, 'bellwether-compact-');
  const rig = await herdr(t);
  const cwd = folder('work');
  const file = transcript('sess-self', cwd);
  rig.world.add({ pane_id: 'w1:p1', tab_id: 'w1:t1', agent: 'claude', name: 'lead', label: 'lead', agent_status: 'working', agent_session: { agent: 'claude', kind: 'id', source: 'herdr:claude', value: 'sess-self' }, screen: CLAUDE_EMPTY, cwd });
  const id = saveParent(emptyParent('claude-code', 'sess-self', cwd, { workspaceId: 'w1', host: hostName(), paneId: 'w1:p1' })).id;
  // Claude Code writes the boundary when it takes the line.
  const answer = rig.world.answer.bind(rig.world);
  let prompts = 0;
  rig.world.answer = (request) => {
    if (request.method === 'agent.prompt') {
      prompts += 1;
      boundary(file);
    }
    return answer(request);
  };
  const ctx = context(id, rig);

  const text = await ctx.tool('agent_compact', { instructions: 'keep the plan' }, { paneId: 'w1:p1' });
  assert.match(text, /^Compaction requested\./, text);
  assert.match(text, /types \/compact into pane w1:p1/);
  assert.match(text, /"keep the plan"/);
  assert.equal(calls(rig.fake, 'agent.prompt').length, 0, 'nothing is typed while the turn runs');
  assert.ok(readParent(id)?.compactRequest?.wait, 'the deferral is on the record');
  assert.equal(ctx.held(), true, 'the events bound for the session are held while it waits');

  // The turn ends: herdr reports idle, and only then does the daemon type.
  await rig.fake.waitFor('events.subscribe');
  setStatus(rig, 'w1:p1', 'idle');
  await ctx.jobs.get(`compact:parent:${id}`);

  const typed = calls(rig.fake, 'agent.prompt');
  assert.equal(typed.length, 1, 'typed once');
  assert.equal(typed[0]?.params['target'], 'w1:p1');
  assert.equal(typed[0]?.params['text'], '/compact keep the plan');
  assert.equal(prompts, 1);
  const record = readParent(id);
  assert.equal(record?.compactRequest, undefined, 'the request ended');
  assert.equal(record?.compactStalled, undefined);
  assert.ok(record?.compactedAt, 'it reports success only on the boundary');
  assert.equal(ctx.held(), false, 'the hold is released');
  assert.deepEqual(ctx.told, [COMPACT_NUDGE], 'the session reads the nudge once compacted');
  assert.equal(compactLog().at(-1)?.['outcome'], 'compacted');
});

test('a draft in the input box refuses with a sentence, and nothing is typed', async (t) => {
  isolate(t, 'bellwether-compact-');
  const rig = await herdr(t);
  const cwd = folder('work');
  transcript('sess-draft', cwd);
  rig.world.add({ pane_id: 'w1:p1', tab_id: 'w1:t1', agent: 'claude', name: 'lead', label: 'lead', agent_status: 'working', agent_session: { agent: 'claude', kind: 'id', source: 'herdr:claude', value: 'sess-draft' }, screen: CLAUDE_DRAFT, cwd });
  const id = saveParent(emptyParent('claude-code', 'sess-draft', cwd, { workspaceId: 'w1', host: hostName(), paneId: 'w1:p1' })).id;
  const ctx = context(id, rig);

  const text = await ctx.tool('agent_compact', {}, { paneId: 'w1:p1' });
  assert.match(text, /^Compaction requested\./);
  await rig.fake.waitFor('events.subscribe');
  setStatus(rig, 'w1:p1', 'idle');
  await ctx.jobs.get(`compact:parent:${id}`);

  assert.equal(calls(rig.fake, 'agent.prompt').length, 0, 'not one keystroke into a draft');
  const record = readParent(id);
  assert.equal(record?.compactedAt, undefined);
  assert.match(record?.compactStalled?.reason ?? '', /holds a draft nobody sent, so Bellwether did not type \/compact/, record?.compactStalled?.reason);
  assert.equal(ctx.told.length, 1);
  assert.match(ctx.told[0] ?? '', /did not run: .*holds a draft nobody sent/);
  assert.equal(record?.compactStalled?.paneId, 'w1:p1');
  assert.equal(compactLog().at(-1)?.['outcome'], 'refused');
});

test('a compaction with no new boundary within its bound stalls, and the session hears why', async (t) => {
  isolate(t, 'bellwether-compact-');
  const rig = await herdr(t);
  const cwd = folder('work');
  transcript('sess-timeout', cwd);
  rig.world.add({ pane_id: 'w1:p1', tab_id: 'w1:t1', agent: 'claude', name: 'lead', label: 'lead', agent_status: 'working', agent_session: { agent: 'claude', kind: 'id', source: 'herdr:claude', value: 'sess-timeout' }, screen: CLAUDE_EMPTY, cwd });
  const id = saveParent(emptyParent('claude-code', 'sess-timeout', cwd, { workspaceId: 'w1', host: hostName(), paneId: 'w1:p1' })).id;
  // The pane takes the line, and Claude Code writes no boundary.
  const ctx = context(id, rig, { proofTimeoutMs: 400 });

  await ctx.tool('agent_compact', {}, { paneId: 'w1:p1' });
  await rig.fake.waitFor('events.subscribe');
  setStatus(rig, 'w1:p1', 'idle');
  await ctx.jobs.get(`compact:parent:${id}`);

  assert.equal(calls(rig.fake, 'agent.prompt').length, 1);
  const record = readParent(id);
  assert.equal(record?.compactedAt, undefined, 'no success without a boundary');
  assert.match(record?.compactStalled?.reason ?? '', /no new compact_boundary appeared in the transcript/, record?.compactStalled?.reason);
  assert.match(record?.compactStalled?.reason ?? '', /within 0\.4 s/);
  assert.match(ctx.told.at(-1) ?? '', /The compaction you asked for at .* has an unknown result: no new compact_boundary/, ctx.told.at(-1));
  assert.equal(ctx.held(), false);
  assert.equal(compactLog().at(-1)?.['outcome'], 'unknown');
});

test('a parent compacts its child, hears how it ended as one tell, and the child reads the nudge', async (t) => {
  isolate(t, 'bellwether-compact-');
  const rig = await herdr(t);
  const cwd = folder('work');
  const file = transcript('sess-child', cwd);
  rig.world.add({ pane_id: 'w1:p3', tab_id: 'w1:t3', agent: 'claude', name: 'worker', agent_status: 'idle', agent_session: { agent: 'claude', kind: 'id', source: 'herdr:claude', value: 'sess-child' }, screen: CLAUDE_EMPTY, cwd });
  const id = saveParent(emptyParent('claude-code', 'sess-parent', cwd, { workspaceId: 'w1', host: hostName(), paneId: 'w1:p1' })).id;
  const at = new Date(Date.now() - 3_600_000).toISOString();
  const child: ChildRecord = { id: 'child-worker', name: 'worker', kind: 'claude', harness: 'claude-code', paneId: 'w1:p3', tabId: 'w1:t3', workspaceId: 'w1', host: LOCAL_HOST, origin: 'spawn', cwd, startedAt: at, lastStatus: 'idle', statusChangedAt: at, lastBusyAt: at, depth: 1, session: { kind: 'id', value: 'sess-child' } };
  upsertChild(id, child);
  const answer = rig.world.answer.bind(rig.world);
  rig.world.answer = (request) => {
    if (request.method === 'agent.prompt') boundary(file);
    return answer(request);
  };
  const ctx = context(id, rig);

  const text = await ctx.tool('agent_compact', { child: 'worker', nudge_text: 'Carry on with the parser.' });
  assert.match(text, /^Compaction requested for worker \(child child-worker\)/, text);
  // The child is idle, so the wait ends at once on the snapshot.
  await ctx.jobs.get('compact:child:child-worker');
  const record = readParent(id)?.children.find((entry) => entry.id === 'child-worker');
  assert.ok(record?.compactedAt);
  assert.equal(record?.compactRequest, undefined);
  const typed = calls(rig.fake, 'agent.prompt');
  assert.equal(typed.length, 1);
  assert.equal(typed[0]?.params['text'], '/compact');
  // The parent hears how it ended once, as a tell the watcher offers.
  assert.match(record?.compactTell?.text ?? '', /The compaction of worker \(child child-worker\) you asked for at .* ran: a new compaction boundary appeared/, record?.compactTell?.text);
  // The child reads the nudge through its session, never typed.
  assert.deepEqual(ctx.pushed, [{ childId: 'child-worker', text: 'Carry on with the parser.' }]);
  assert.equal(calls(rig.fake, 'agent.prompt').length, 1, 'only /compact was typed');
  assert.equal(compactLog().at(-1)?.['outcome'], 'compacted');
});

test('the tool refuses a target that is no child, a bad nudge or instruction, and a session with no transcript', async (t) => {
  isolate(t, 'bellwether-compact-');
  const rig = await herdr(t);
  const cwd = folder('work');
  const id = saveParent(emptyParent('claude-code', 'sess-refuse', cwd, { workspaceId: 'w1', host: hostName(), paneId: 'w1:p1' })).id;
  const ctx = context(id, rig);
  await assert.rejects(ctx.tool('agent_compact', { target: 'nobody' }, { paneId: 'w1:p1' }), /No child of this session matches "nobody"/);
  await assert.rejects(ctx.tool('agent_compact', { nudge: false, nudge_text: 'x' }, { paneId: 'w1:p1' }), /nudge_text names the words of a nudge, and nudge false sends none/);
  await assert.rejects(ctx.tool('agent_compact', { instructions: 'two\nlines' }, { paneId: 'w1:p1' }), /holds a line break/);
  // A session whose transcript Bellwether cannot find is refused before anything is recorded.
  await assert.rejects(ctx.tool('agent_compact', {}, { paneId: 'w1:p1' }), /found no transcript of session/);
  assert.equal(readParent(id)?.compactRequest, undefined);
  assert.equal(calls(rig.fake, 'agent.prompt').length, 0);
});

test('a pane that now holds another session takes nothing', async (t) => {
  isolate(t, 'bellwether-compact-');
  const rig = await herdr(t);
  const cwd = folder('work');
  transcript('sess-mine', cwd);
  rig.world.add({ pane_id: 'w1:p1', tab_id: 'w1:t1', agent: 'claude', name: 'lead', label: 'lead', agent_status: 'working', agent_session: { agent: 'claude', kind: 'id', source: 'herdr:claude', value: 'sess-other' }, screen: CLAUDE_EMPTY, cwd });
  const id = saveParent(emptyParent('claude-code', 'sess-mine', cwd, { workspaceId: 'w1', host: hostName(), paneId: 'w1:p1' })).id;
  const ctx = context(id, rig);
  await ctx.tool('agent_compact', {}, { paneId: 'w1:p1' });
  await rig.fake.waitFor('events.subscribe');
  setStatus(rig, 'w1:p1', 'idle');
  await ctx.jobs.get(`compact:parent:${id}`);
  assert.equal(calls(rig.fake, 'agent.prompt').length, 0, 'another session is never typed into');
  assert.match(readParent(id)?.compactStalled?.reason ?? '', /holds another session/);
});

test('a child whose own compaction fails keeps the message that tells it why', async (t) => {
  isolate(t, 'bellwether-compact-');
  const rig = await herdr(t);
  const cwd = folder('work');
  transcript('sess-kid', cwd);
  rig.world.add({ pane_id: 'w1:p3', tab_id: 'w1:t3', agent: 'claude', name: 'worker', agent_status: 'working', agent_session: { agent: 'claude', kind: 'id', source: 'herdr:claude', value: 'sess-kid' }, screen: CLAUDE_DRAFT, cwd });
  const id = saveParent(emptyParent('claude-code', 'sess-boss', cwd, { workspaceId: 'w1', host: hostName(), paneId: 'w1:p1' })).id;
  upsertChild(id, kid(cwd, 'sess-kid', 'working'));
  const ctx = context(id, rig);
  await ctx.tool('agent_compact', {}, { childId: 'child-worker', paneId: 'w1:p3' });
  await rig.fake.waitFor('events.subscribe');
  setStatus(rig, 'w1:p3', 'idle');
  await ctx.jobs.get('compact:child:child-worker');
  const record = readParent(id)?.children[0];
  assert.match(record?.compactStalled?.reason ?? '', /holds a draft/);
  assert.equal(ctx.pushed.length, 1);
  assert.equal(record?.messages?.length, 1, 'the message stays on the record the stall wrote');
});

test('a parent service that starts while a compaction runs leaves it to finish', async (t) => {
  isolate(t, 'bellwether-compact-');
  const rig = await herdr(t);
  const cwd = folder('work');
  const file = transcript('sess-kid', cwd);
  rig.world.add({ pane_id: 'w1:p3', tab_id: 'w1:t3', agent: 'claude', name: 'worker', agent_status: 'idle', agent_session: { agent: 'claude', kind: 'id', source: 'herdr:claude', value: 'sess-kid' }, screen: CLAUDE_EMPTY, cwd });
  const id = saveParent(emptyParent('claude-code', 'sess-boss', cwd, { workspaceId: 'w1', host: hostName(), paneId: 'w1:p1' })).id;
  upsertChild(id, kid(cwd, 'sess-kid', 'idle'));
  const ctx = context(id, rig);
  await ctx.tool('agent_compact', { child: 'worker' });
  await rig.fake.waitFor('agent.prompt');
  const second = context(id, rig);
  armPendingCompacts(rig.client, readParent(id) as ParentRecord, second.hooks);
  assert.equal(readParent(id)?.children[0]?.compactStalled, undefined, 'the running act is not called lost');
  assert.equal(second.jobs.size, 0, 'no second waiter');
  boundary(file);
  await ctx.jobs.get('compact:child:child-worker');
  assert.ok(readParent(id)?.children[0]?.compactedAt);
  assert.equal(calls(rig.fake, 'agent.prompt').length, 1);
});

test('a far request delivered again after it ended records nothing and compacts nothing', async (t) => {
  isolate(t, 'bellwether-compact-');
  const cwd = folder('work');
  const id = saveParent(emptyParent('claude-code', 'sess-boss', cwd, { workspaceId: 'w1', host: hostName(), paneId: 'w1:p1' })).id;
  upsertChild(id, { ...kid(cwd, 'sess-kid', 'working'), host: 'child-box' });
  assert.match(acceptCompactFromAfar(id, 'child-worker', {}, 'r-1'), /^Compaction requested/);
  const at = new Date().toISOString();
  updateChild(id, 'child-worker', (entry) => {
    compactTaken(entry, 'w1:p3');
    compactAnswered(entry, at);
  });
  assert.match(acceptCompactFromAfar(id, 'child-worker', {}, 'r-1'), /already ran/);
  assert.equal(readParent(id)?.children[0]?.compactRequest, undefined);
});

/** The longest instructions Claude Code 2.1.352 to 2.1.357 takes with /compact: the typed line holds 800 characters, "/compact " included. */
const CLAUDE_INSTRUCTIONS_MAX = 791;

test('instructions over what Claude Code takes as a command are refused before anything is recorded or typed (issue #926)', async (t) => {
  isolate(t, 'bellwether-compact-');
  const rig = await herdr(t);
  const cwd = folder('work');
  transcript('sess-long', cwd);
  transcript('sess-kid', cwd);
  rig.world.add({ pane_id: 'w1:p1', tab_id: 'w1:t1', agent: 'claude', name: 'lead', label: 'lead', agent_status: 'idle', agent_session: { agent: 'claude', kind: 'id', source: 'herdr:claude', value: 'sess-long' }, screen: CLAUDE_EMPTY, cwd });
  const id = saveParent(emptyParent('claude-code', 'sess-long', cwd, { workspaceId: 'w1', host: hostName(), paneId: 'w1:p1' })).id;
  upsertChild(id, kid(cwd, 'sess-kid', 'idle'));
  upsertChild(id, { ...kid(cwd, 'sess-far', 'idle'), id: 'child-far', name: 'far', paneId: 'w9:p9', host: 'child-box' });
  const ctx = context(id, rig);
  const over = 'x'.repeat(CLAUDE_INSTRUCTIONS_MAX + 1);
  // The session itself, a child here, and a child on another machine are each refused at the call.
  for (const target of [undefined, 'worker', 'far']) {
    await assert.rejects(ctx.tool('agent_compact', { ...(target ? { target } : {}), instructions: over }, { paneId: 'w1:p1' }), (error: Error) => {
      assert.match(error.message, /792 characters/, 'it gives the length');
      assert.match(error.message, /at most 791/, 'it gives the limit');
      assert.match(error.message, /Shorten them, or omit instructions for a plain \/compact/, 'it gives the way out');
      return true;
    });
  }
  // The limit counts what JavaScript counts, so an emoji takes two.
  await assert.rejects(ctx.tool('agent_compact', { instructions: '\u{1f600}'.repeat(396) }, { paneId: 'w1:p1' }), /792 characters/);
  // A child on another machine that asks for itself is refused on the parent's side too.
  assert.throws(() => acceptCompactFromAfar(id, 'child-far', { instructions: over }, 'r-long'), /at most 791/);
  const record = readParent(id);
  assert.equal(record?.compactRequest, undefined);
  assert.ok(record?.children.every((child) => child.compactRequest === undefined), 'no request is recorded');
  assert.equal(ctx.jobs.size, 0, 'nothing waits');
  assert.equal(ctx.held(), false);
  assert.equal(calls(rig.fake, 'agent.prompt').length, 0, 'nothing is typed');
});

for (const [what, instructions, typed] of [
  ['instructions at the limit are typed whole', 'x'.repeat(CLAUDE_INSTRUCTIONS_MAX), `/compact ${'x'.repeat(CLAUDE_INSTRUCTIONS_MAX)}`],
  ['a compaction with no instructions types a plain /compact', undefined, '/compact'],
] as const) {
  test(`${what} (issue #926)`, async (t) => {
    isolate(t, 'bellwether-compact-');
    const rig = await herdr(t);
    const cwd = folder('work');
    const file = transcript('sess-kid', cwd);
    rig.world.add({ pane_id: 'w1:p3', tab_id: 'w1:t3', agent: 'claude', name: 'worker', label: 'worker', agent_status: 'idle', agent_session: { agent: 'claude', kind: 'id', source: 'herdr:claude', value: 'sess-kid' }, screen: CLAUDE_EMPTY, cwd });
    const id = saveParent(emptyParent('claude-code', 'sess-boss', cwd, { workspaceId: 'w1', host: hostName(), paneId: 'w1:p1' })).id;
    upsertChild(id, kid(cwd, 'sess-kid', 'idle'));
    const answer = rig.world.answer.bind(rig.world);
    rig.world.answer = (request) => {
      if (request.method === 'agent.prompt') boundary(file);
      return answer(request);
    };
    const ctx = context(id, rig);
    await ctx.tool('agent_compact', { target: 'worker', ...(instructions ? { instructions } : {}) }, { paneId: 'w1:p1' });
    await ctx.jobs.get('compact:child:child-worker');
    assert.deepEqual(calls(rig.fake, 'agent.prompt').map((call) => call.params['text']), [typed]);
    assert.ok(readParent(id)?.children[0]?.compactedAt);
  });
}

test('a request an older daemon recorded over the limit is refused at the act, and nothing is typed (issue #926)', async (t) => {
  isolate(t, 'bellwether-compact-');
  const rig = await herdr(t);
  const cwd = folder('work');
  transcript('sess-kid', cwd);
  rig.world.add({ pane_id: 'w1:p3', tab_id: 'w1:t3', agent: 'claude', name: 'worker', label: 'worker', agent_status: 'idle', agent_session: { agent: 'claude', kind: 'id', source: 'herdr:claude', value: 'sess-kid' }, screen: CLAUDE_EMPTY, cwd });
  const id = saveParent(emptyParent('claude-code', 'sess-boss', cwd, { workspaceId: 'w1', host: hostName(), paneId: 'w1:p1' })).id;
  upsertChild(id, kid(cwd, 'sess-kid', 'idle'));
  updateChild(id, 'child-worker', (entry) => {
    compactRequested(entry, { at: new Date().toISOString(), by: 'parent', instructions: 'x'.repeat(CLAUDE_INSTRUCTIONS_MAX + 1) }, { paneId: 'w1:p3', until: new Date(Date.now() + 60_000).toISOString() });
  });
  const ctx = context(id, rig, { proofTimeoutMs: 200 });
  armPendingCompacts(rig.client, readParent(id) as ParentRecord, ctx.hooks);
  await ctx.jobs.get('compact:child:child-worker');
  assert.match(readParent(id)?.children[0]?.compactStalled?.reason ?? '', /at most 791/);
  assert.equal(calls(rig.fake, 'agent.prompt').length, 0);
  assert.equal(compactLog().at(-1)?.['outcome'], 'refused');
});

/** What the relay throws when the request went out and no answer came back, and when the far daemon refused it. */
const LOST = 'the connection to machine child-box ended: ssh exited';
const lost = async (): Promise<never> => {
  throw new RelayAnswerLost(LOST);
};

/** A parent with an idle child, on another machine unless the case says otherwise, whose herdr the rig stands in for. */
function farRig(rig: Rig, cwd: string, host = 'child-box'): string {
  rig.world.add({ pane_id: 'w1:p3', tab_id: 'w1:t3', agent: 'claude', name: 'worker', agent_status: 'idle', agent_session: { agent: 'claude', kind: 'id', source: 'herdr:claude', value: 'sess-kid' }, screen: CLAUDE_EMPTY, cwd });
  const id = saveParent(emptyParent('claude-code', 'sess-boss', cwd, { workspaceId: 'w1', host: hostName(), paneId: 'w1:p1' })).id;
  upsertChild(id, { ...kid(cwd, 'sess-kid', 'idle'), host });
  return id;
}

test('a far compaction whose answer the relay lost is told to the parent as unknown, never as one that did not run', async (t) => {
  isolate(t, 'bellwether-compact-');
  const rig = await herdr(t);
  const id = farRig(rig, folder('work'));
  const ctx = context(id, rig, { relayCompact: lost });
  await ctx.tool('agent_compact', { child: 'worker' });
  await ctx.jobs.get('compact:child:child-worker');

  const record = readParent(id)?.children[0];
  const told = record?.compactTell?.text ?? '';
  assert.doesNotMatch(told, /did not run/, told);
  assert.match(told, /^The compaction of worker \(child child-worker\) you asked for at .* has an unknown result: .*the connection to machine child-box ended/, told);
  assert.match(told, /check its context or transcript first, and ask for another compaction only if it did not compact/, told);
  assert.equal(record?.compactStalled?.outcome, 'unknown');
  assert.equal(record?.compactedAt, undefined, 'and nothing claims it ran');
  assert.equal(compactLog().at(-1)?.['outcome'], 'unknown');

  const [line] = compactLines([readParent(id) as ParentRecord]);
  assert.doesNotMatch(line ?? '', /did not run/, line);
  assert.match(line ?? '', /^warn  compact: the compaction of worker requested at .* has an unknown result: .*only if it did not compact\.$/, line);

  // The child may have compacted and sit idle, so it is nudged, in words that claim no compaction.
  assert.equal(ctx.pushed.length, 1);
  const nudge = ctx.pushed[0]?.text ?? '';
  assert.match(nudge, /your parent asked for at .* has an unknown result/, nudge);
  assert.match(nudge, /Please continue\.$/, nudge);
  assert.doesNotMatch(nudge, /was compacted|did not run/, nudge);
});

test('a far child whose own compaction lost its answer reads that the result is unknown, and a second delivery says the same', async (t) => {
  isolate(t, 'bellwether-compact-');
  const rig = await herdr(t);
  const id = farRig(rig, folder('work'));
  const ctx = context(id, rig, { relayCompact: lost });
  // The wait reads the pane at its deadline, where herdr reports it idle.
  const hooks: CompactHooks = { ...ctx.hooks, deferTimeoutMs: 300 };
  acceptCompactFromAfar(id, 'child-worker', { nudge: 'Carry on with the parser.' }, 'r-1', hooks);
  assert.ok(armCompactFromAfar(id, 'child-worker', hooks));
  await ctx.jobs.get('compact:child:child-worker');

  assert.equal(ctx.pushed.length, 1, 'one message carries the result and the nudge');
  const text = ctx.pushed[0]?.text ?? '';
  assert.doesNotMatch(text, /did not run/, text);
  assert.match(text, /^The compaction you asked for at .* has an unknown result: .*the connection to machine child-box ended/, text);
  assert.match(text, /don't ask for another compaction on this message alone\. First check whether a summary replaced your context: if one did, the compaction ran\./, text);
  assert.match(text, /The request left this note for after a compaction: "Carry on with the parser\."$/, text);
  assert.equal(readParent(id)?.children[0]?.compactTell, undefined, 'the parent did not ask');

  const again = acceptCompactFromAfar(id, 'child-worker', {}, 'r-1');
  assert.doesNotMatch(again, /did not run/, again);
  assert.match(again, /has an unknown result/, again);
});

test('nudge false keeps an unknown result from the child its parent compacted', async (t) => {
  isolate(t, 'bellwether-compact-');
  const rig = await herdr(t);
  const id = farRig(rig, folder('work'));
  const ctx = context(id, rig, { relayCompact: lost });
  await ctx.tool('agent_compact', { child: 'worker', nudge: false });
  await ctx.jobs.get('compact:child:child-worker');
  assert.match(readParent(id)?.children[0]?.compactTell?.text ?? '', /has an unknown result/);
  assert.deepEqual(ctx.pushed, []);
});

test('a far compaction that was never sent, or that the far machine refused, still did not run', async (t) => {
  isolate(t, 'bellwether-compact-');
  const rig = await herdr(t);
  const id = farRig(rig, folder('work'));
  const acts: NonNullable<CompactHooks['relayCompact']>[] = [
    async () => {
      throw new Error('machine child-box runs a daemon that predates relay-compact');
    },
    async () => ({ compacted: false, outcome: 'not-run', reason: 'its input box holds a draft' }),
  ];
  for (const relayCompact of acts) {
    const ctx = context(id, rig, { relayCompact });
    await ctx.tool('agent_compact', { child: 'worker' });
    await ctx.jobs.get('compact:child:child-worker');
    const record = readParent(id)?.children[0];
    assert.match(record?.compactTell?.text ?? '', /did not run: .*(predates relay-compact|holds a draft)/, record?.compactTell?.text);
    assert.equal(record?.compactStalled?.outcome, 'not-run');
    assert.match(compactLines([readParent(id) as ParentRecord])[0] ?? '', /did not run/);
    assert.deepEqual(ctx.pushed, [], 'a child nothing touched is left alone');
  }
});

test('a far machine whose release cannot say whether it asked leaves the compaction unconfirmed, and nobody nudges the child', async (t) => {
  isolate(t, 'bellwether-compact-');
  const rig = await herdr(t);
  const id = farRig(rig, folder('work'));
  const older: NonNullable<CompactHooks['relayCompact']> = async () => ({ compacted: false, reason: 'no new compact_boundary appeared' });
  const ctx = context(id, rig, { relayCompact: older });
  await ctx.tool('agent_compact', { child: 'worker' });
  await ctx.jobs.get('compact:child:child-worker');
  const record = readParent(id)?.children[0];
  const told = record?.compactTell?.text ?? '';
  assert.doesNotMatch(told, /did not run/, told);
  assert.match(told, /has an unknown result: machine child-box runs a release that cannot tell whether it asked the session to compact\. It answered: "no new compact_boundary appeared"\. .*check its context or transcript first/, told);
  assert.equal(record?.compactStalled?.outcome, 'unknown');
  assert.deepEqual(ctx.pushed, [], 'it may have been a plain refusal');

  // A session that asked for itself still reads what came of it, without the nudge.
  const own = context(id, rig, { relayCompact: older, deferTimeoutMs: 300 });
  acceptCompactFromAfar(id, 'child-worker', {}, 'r-1', own.hooks);
  assert.ok(armCompactFromAfar(id, 'child-worker', own.hooks));
  await own.jobs.get('compact:child:child-worker');
  assert.equal(own.pushed.length, 1);
  assert.match(own.pushed[0]?.text ?? '', /has an unknown result: machine child-box/);
  assert.doesNotMatch(own.pushed[0]?.text ?? '', /Please continue/);
});

test('the far act answers unknown only once it may have asked the session', async (t) => {
  isolate(t, 'bellwether-compact-');
  const rig = await herdr(t);
  const cwd = folder('work');
  transcript('sess-kid', cwd);
  const id = farRig(rig, cwd);
  saveRelayRecord({ schema: RELAY_SCHEMA, childId: 'child-worker', name: 'worker', kind: 'claude', parentId: id, cwd, registeredAt: new Date().toISOString() });
  const ask = { parentId: id, childId: 'child-worker', name: 'worker', kind: 'claude', paneId: 'w1:p3', cwd, session: { kind: 'id' as const, value: 'sess-kid' } };
  const act = () => compactForRelay(ask, { herdr: rig.client, proofTimeoutMs: 100 });

  const silent = await act();
  assert.ok(!silent.compacted && silent.outcome === 'unknown', JSON.stringify(silent));
  assert.match(silent.reason, /no new compact_boundary appeared/);

  const prompt = rig.client.agentPrompt;
  rig.client.agentPrompt = () => {
    throw new Error('the example herdr client broke');
  };
  const typing = await act();
  assert.ok(!typing.compacted && typing.outcome === 'unknown', JSON.stringify(typing));
  rig.client.agentPrompt = prompt;

  // A throw that comes before the keys proves nothing was typed.
  const typed = calls(rig.fake, 'agent.prompt').length;
  const request = rig.client.request.bind(rig.client);
  let looks = 0;
  rig.client.request = ((method: string, ...rest: [Record<string, unknown>]) => {
    // The gate's own look goes through, and the check of the session right before the keys breaks.
    if (method === 'agent.get' && (looks += 1) > 1) throw new Error('the example herdr client broke');
    return request(method, ...rest);
  }) as typeof rig.client.request;
  const before = await act();
  assert.ok(!before.compacted && before.outcome === 'not-run', JSON.stringify(before));
  assert.match(before.reason, /the compaction of .* failed: the example herdr client broke/);
  assert.equal(calls(rig.fake, 'agent.prompt').length, typed);
  rig.client.request = request;

  // So does one while the act is still being prepared.
  const unprepared = { ...ask, get session(): never { throw new Error('the example setup broke'); } };
  const early = await compactForRelay(unprepared, { herdr: rig.client, proofTimeoutMs: 100 });
  assert.ok(!early.compacted && early.outcome === 'not-run', JSON.stringify(early));
  assert.match(early.reason, /before it asked the session: the example setup broke/);
  assert.equal(calls(rig.fake, 'agent.prompt').length, typed);

  // A pi extension whose door breaks as it takes the ask may have the request already.
  const file = path.join(cwd, 'pi-kid.jsonl');
  fs.writeFileSync(file, `${JSON.stringify({ type: 'session', id: 'pi-kid', cwd })}\n`);
  saveRelayRecord({ schema: RELAY_SCHEMA, childId: 'child-pi', name: 'helper', kind: 'pi', parentId: id, cwd, registeredAt: new Date().toISOString() });
  const door = {
    reach: () => undefined,
    ask: () => {
      throw new Error('the example door broke');
    },
  };
  const asked = await compactForRelay({ ...ask, childId: 'child-pi', name: 'helper', kind: 'pi', session: { kind: 'path', value: file } }, { herdr: rig.client, door, proofTimeoutMs: 100 });
  assert.ok(!asked.compacted && asked.outcome === 'unknown', JSON.stringify(asked));
  assert.match(asked.reason, /the example door broke/);
});

test('a /compact that herdr provably never typed did not run, and one it may have typed is unknown', async (t) => {
  isolate(t, 'bellwether-compact-');
  const rig = await herdr(t);
  const cwd = folder('work');
  transcript('sess-kid', cwd);
  const id = farRig(rig, cwd, LOCAL_HOST);
  const cases: [Error, 'not-run' | 'unknown'][] = [
    [new HerdrApiError('agent_not_found', 'no agent in the pane'), 'not-run'],
    [Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }), 'not-run'],
    [new Error('agent.prompt timed out'), 'unknown'],
  ];
  for (const [error, outcome] of cases) {
    rig.client.agentPrompt = () => Promise.reject(error);
    const ctx = context(id, rig);
    await ctx.tool('agent_compact', { child: 'worker' });
    await ctx.jobs.get('compact:child:child-worker');
    assert.equal(readParent(id)?.children[0]?.compactStalled?.outcome, outcome, error.message);
    assert.equal(ctx.pushed.length, outcome === 'unknown' ? 1 : 0, error.message);
  }
});

test('a compaction whose daemon stopped mid-act is unknown, whether the next service or the prune ends it', async (t) => {
  isolate(t, 'bellwether-compact-');
  const rig = await herdr(t);
  const id = farRig(rig, folder('work'));
  const take = (at: number): void => {
    updateChild(id, 'child-worker', (entry) => {
      assert.ok(compactRequested(entry, { at: new Date(at).toISOString(), by: 'parent' }, { paneId: 'w1:p3', until: new Date(at + 1_000).toISOString() }));
      assert.ok(compactTaken(entry, 'w1:p3', at));
    });
  };
  const unknown = (): void => {
    const record = readParent(id)?.children[0];
    assert.equal(record?.compactRequest, undefined, 'the request ended');
    assert.match(record?.compactTell?.text ?? '', /has an unknown result/, record?.compactTell?.text);
    assert.doesNotMatch(record?.compactTell?.text ?? '', /did not run/, record?.compactTell?.text);
  };
  take(Date.now());
  armPendingCompacts(rig.client, readParent(id) as ParentRecord, context(id, rig).hooks);
  unknown();
  take(Date.now() - 3_600_000);
  await pruneState({ connected: new Set(), now: Date.now() });
  unknown();
});

test('an outcome this release does not know, in a far answer, is read as unknown', async () => {
  const links = new RelayLinks({ resolve: async (label) => ({ id: label, label, target: label, session: 'default', enabled: true }) });
  let answer: Record<string, unknown> = {};
  (links as unknown as { ask: () => Promise<string> }).ask = async () => JSON.stringify({ compacted: false, reason: 'an example reason', ...answer });
  const heard = async (outcome?: unknown) => {
    answer = outcome === undefined ? {} : { outcome };
    return links.compact('child-box', { parentId: 'p-1', childId: 'child-worker', name: 'worker', kind: 'claude', paneId: 'w1:p3' });
  };
  assert.deepEqual(await heard('not-run'), { compacted: false, reason: 'an example reason', outcome: 'not-run' });
  assert.deepEqual(await heard('unknown'), { compacted: false, reason: 'an example reason', outcome: 'unknown' });
  assert.deepEqual(await heard('example-later-word'), { compacted: false, reason: 'an example reason', outcome: 'unknown' });
  assert.deepEqual(await heard(), { compacted: false, reason: 'an example reason' }, 'an older machine names none');
});
