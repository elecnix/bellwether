// Tier 2: a child whose turn ended on a provider error is not reported as
// healthy (#401, #471). A harness writes the failed turn as an assistant
// message: pi writes `stopReason: "error"` with an `errorMessage`, and Claude
// Code writes a synthetic message flagged `isApiErrorMessage`. Either way the
// watcher reads it from the transcript before the idle event, puts it on the
// record, and names the provider's own words in the event the parent receives.
// Every provider name here is synthetic.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { HerdrClient } from '../../src/core/herdr-client.ts';
import { saveParent, emptyParent } from '../../src/core/registry.ts';
import { Watcher } from '../../src/core/watcher.ts';
import { routedFirstTurnLines } from '../../src/core/routes.ts';
import { readParent } from '../../src/core/registry.ts';
import type { ChildRecord, OutboxEntry } from '../../src/core/types.ts';
import { runBellwetherTool, type ToolContext } from '../../src/integrations/tools.ts';
import { startFakeHerdr, type FakeHerdr, type RecordedRequest } from '../fixtures/fake-herdr.ts';
import { paneReadAnswer } from '../fixtures/ghost-screens.ts';

const PANE = 'w1:p1';
// The child's record already shows a minute of quiet when the watcher seeds it,
// and these cases are about the turn's outcome, so the stuck threshold stays well
// past that: a stuck event would arrive first and hide the idle one.
const LIMITS = { idleMs: 40, blockedMs: 20, stuckMs: 600_000 };
const REFUSED = 'API key auth failed for provider "example-host": Failed to resolve API key for provider "example-host" from environment variable: EXAMPLE_ROUTER_KEY';

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

async function until(what: string, check: () => boolean, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await sleep(5);
  }
}

/** One pane whose herdr status a case moves by hand. */
class Pane {
  status = 'working';
  seq = 1;
  stateSeq = 1;
  screen = '';
  agent = 'pi';
  fake!: FakeHerdr;
  respond = (request: RecordedRequest): { result: unknown } | undefined => {
    if (request.method === 'pane.read') return { result: paneReadAnswer(request.params, this.screen, PANE) };
    if (request.method === 'agent.get') return { result: { type: 'agent_info', agent: this.info() } };
    if (request.method === 'agent.list') return { result: { type: 'agent_list', agents: [this.info()] } };
    if (request.method === 'session.snapshot') return { result: { type: 'session_snapshot', snapshot: { panes: [], agents: [this.info()] } } };
    if (request.method === 'pane.list') return { result: { type: 'pane_list', panes: [{ pane_id: PANE }] } };
    return undefined;
  };
  private info(): Record<string, unknown> {
    return { pane_id: PANE, workspace_id: 'w1', tab_id: 'w1:t1', terminal_id: 'term-1', agent: this.agent, name: 'kid', agent_status: this.status, completion_seq: this.seq, state_change_seq: this.stateSeq };
  }
  set(status: string, endsTurn = false): void {
    if (endsTurn) this.seq += 1;
    this.status = status;
    this.stateSeq += 1;
    this.fake.send({ event: 'pane_agent_status_changed', data: { pane_id: PANE, workspace_id: 'w1', agent_status: status, completion_seq: this.seq, state_change_seq: this.stateSeq } });
  }
}

interface Rig {
  parentId: string;
  childId: string;
  published: OutboxEntry[];
  record(): ChildRecord | undefined;
  list(): Promise<string>;
  stop(): Promise<void>;
}

async function rig(pane: Pane, transcript: string, kind: 'pi' | 'claude' = 'pi', extra: Partial<ChildRecord> = {}): Promise<Rig> {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'bellwether-turn-'));
  const previous = process.env['BELLWETHER_HOME'];
  const previousRoutes = process.env['BELLWETHER_ROUTES'];
  process.env['BELLWETHER_HOME'] = home;
  // A route whose tiers serve the model the failed turn asked, so the event
  // can name the launcher that supplies that provider's key.
  const routes = path.join(home, 'routes.json');
  fs.writeFileSync(routes, JSON.stringify({ routes: { 'example-router': { launcher: ['example-router'], tiers: ['example-model'], defaultTier: 'example-model' } } }));
  process.env['BELLWETHER_ROUTES'] = routes;
  const fake = await startFakeHerdr({ respond: pane.respond });
  pane.fake = fake;
  const client = new HerdrClient({ socketPath: fake.socketPath });
  const at = new Date(Date.now() - 60_000).toISOString();
  const child: ChildRecord = { id: 'c0ffee03', name: 'kid', kind, harness: kind === 'claude' ? 'claude-code' : 'pi', paneId: PANE, tabId: 'w1:t1', host: 'local', startedAt: at, lastStatus: 'working', statusChangedAt: at, lastBusyAt: at, depth: 1, completionSeq: pane.seq, transcript, ...extra };
  const record = emptyParent('claude-code', 'turn-error', home, { workspaceId: 'w1' });
  record.children.push(child);
  const parent = saveParent(record);
  const published: OutboxEntry[] = [];
  const watcher = new Watcher({
    client,
    parentId: parent.id,
    limits: LIMITS,
    tickMs: 15,
    screenPollMs: 0,
    onEntries: (entries) => {
      for (const entry of entries) if (!entry.read && !published.some((seen) => seen.receipt === entry.receipt)) published.push(entry);
    },
  });
  watcher.start();
  const ctx: ToolContext = { client, clientFor: async () => client, parentId: parent.id, watcher };
  return {
    parentId: parent.id,
    childId: child.id,
    published,
    record: () => (JSON.parse(fs.readFileSync(path.join(home, 'parents', `${parent.id}.json`), 'utf8')) as { children: ChildRecord[] }).children.find((entry) => entry.id === child.id),
    list: () => runBellwetherTool(ctx, 'agent_list', {}),
    async stop() {
      watcher.stop();
      await fake.stop();
      if (previous === undefined) delete process.env['BELLWETHER_HOME'];
      else process.env['BELLWETHER_HOME'] = previous;
      if (previousRoutes === undefined) delete process.env['BELLWETHER_ROUTES'];
      else process.env['BELLWETHER_ROUTES'] = previousRoutes;
      fs.rmSync(home, { recursive: true, force: true });
    },
  };
}

/** A pi transcript whose newest assistant message is a failed turn, or a finished one. */
function transcript(file: string, failed: boolean): void {
  const assistant = (extra: Record<string, unknown>): unknown => ({ type: 'message', message: { role: 'assistant', content: [], provider: 'example-host', model: 'example-model', timestamp: new Date().toISOString(), ...extra } });
  fs.writeFileSync(file, [assistant({ stopReason: 'stop', content: [{ type: 'text', text: 'before' }] }), failed ? assistant({ stopReason: 'error', errorMessage: REFUSED }) : assistant({ stopReason: 'stop', content: [{ type: 'text', text: 'the work is done' }] })].map((entry) => JSON.stringify(entry)).join('\n'));
}

const CLAUDE_REFUSED = 'Please run /login · API Error: 401 Invalid API key.';

/** A Claude Code transcript whose newest assistant message is a refused turn, or a finished one. */
function claudeTranscript(file: string, failed: boolean): void {
  const assistant = (top: Record<string, unknown>, text: string): unknown => ({
    type: 'assistant',
    isSidechain: false,
    timestamp: new Date().toISOString(),
    message: { role: 'assistant', model: '<synthetic>', stop_reason: 'stop_sequence', content: [{ type: 'text', text }] },
    ...top,
  });
  const failedTurn = assistant({ isApiErrorMessage: true, error: 'authentication_failed', apiErrorStatus: 401 }, CLAUDE_REFUSED);
  fs.writeFileSync(file, [assistant({}, 'before'), failed ? failedTurn : assistant({}, 'the work is done')].map((entry) => JSON.stringify(entry)).join('\n'));
}

test('a turn that failed on a refused key is recorded and named in the idle event, not reported as a finished turn (#401)', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bellwether-transcript-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'session.jsonl');
  transcript(file, true);
  const pane = new Pane();
  const r = await rig(pane, file);
  try {
    await sleep(200);
    pane.set('idle', true);
    await until('the idle event', () => r.published.length >= 1);
    const idle = r.published.at(-1);
    assert.equal(idle?.event, 'idle');
    assert.match(idle?.text ?? '', /went idle after .*, and its last turn failed: provider example-host and model example-model did not accept its credential, so every turn it takes fails until the credential changes\./);
    assert.match(idle?.text ?? '', /Start it on route example-router, whose launcher supplies the key, with agent_restart via example-router\./, 'the event names the route that can supply the key');
    assert.match(idle?.text ?? '', /Failed to resolve API key for provider "example-host"/, 'the provider words reach the parent');
    const failed = r.record()?.turnFailed;
    assert.ok(failed, 'the record says the turn failed');
    assert.equal(failed.auth, true);
    assert.equal(failed.provider, 'example-host');
    assert.match(await r.list(), /last turn failed \(auth\)/, 'agent_list never calls such a child healthy');
  } finally {
    await r.stop();
  }
});

test('a Claude Code turn that failed on a refused key is recorded and named in the idle event (#471)', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bellwether-transcript-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'session.jsonl');
  claudeTranscript(file, true);
  const pane = new Pane();
  pane.agent = 'claude';
  const r = await rig(pane, file, 'claude');
  try {
    await sleep(200);
    pane.set('idle', true);
    await until('the idle event', () => r.published.length >= 1);
    const idle = r.published.at(-1);
    assert.equal(idle?.event, 'idle');
    assert.match(idle?.text ?? '', /and its last turn failed: its provider did not accept its credential, so every turn it takes fails until the credential changes\./, 'the event says the provider refused the credential');
    assert.match(idle?.text ?? '', /What Claude Code reported: Please run \/login · API Error: 401 Invalid API key\./, "the event names the harness that reported, and quotes its own line");
    const failed = r.record()?.turnFailed;
    assert.ok(failed, 'the record says the turn failed');
    assert.equal(failed.auth, true);
    assert.equal(failed.model, undefined, 'the synthetic model is not a model to report');
    assert.match(await r.list(), /last turn failed \(auth\)/, 'agent_list never calls such a child healthy');
  } finally {
    await r.stop();
  }
});

test('a turn that finished clears a failure the record already held (#401)', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bellwether-transcript-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'session.jsonl');
  transcript(file, false);
  const pane = new Pane();
  const r = await rig(pane, file);
  try {
    // The record already holds a failure, as it would after a refused turn.
    const stored = JSON.parse(fs.readFileSync(path.join(process.env['BELLWETHER_HOME'] as string, 'parents', `${r.parentId}.json`), 'utf8')) as { children: (Omit<ChildRecord, 'turnFailed'> & { turnFailed?: unknown })[] };
    stored.children[0]!.turnFailed = { at: '2026-11-29T19:00:00.000Z', message: 'Failed to resolve API key', auth: true };
    fs.writeFileSync(path.join(process.env['BELLWETHER_HOME'] as string, 'parents', `${r.parentId}.json`), JSON.stringify(stored));
    await sleep(200);
    pane.set('idle', true);
    await until('the idle event', () => r.published.length >= 1);
    assert.doesNotMatch(r.published.at(-1)?.text ?? '', /turn failed/);
    assert.match(r.published.at(-1)?.text ?? '', /the work is done/);
    assert.equal(r.record()?.turnFailed, undefined);
  } finally {
    await r.stop();
  }
});

/** A Claude Code transcript whose only turn the provider refused as a request it could not serve. */
function claudeRejectedTurn(file: string): void {
  const entry = {
    type: 'assistant',
    isSidechain: false,
    timestamp: new Date().toISOString(),
    isApiErrorMessage: true,
    error: 'invalid_request',
    apiErrorStatus: 400,
    message: { role: 'assistant', model: '<synthetic>', stop_reason: 'stop_sequence', content: [{ type: 'text', text: 'API Error: 400 invalid_request_error: example-deep is not a model this endpoint serves' }] },
  };
  fs.writeFileSync(file, `${JSON.stringify(entry)}\n`);
}

test("a routed child's first turn that failed on its provider names the route and the restart that has fixed one, in the event and in doctor (issue #681)", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bellwether-transcript-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'session.jsonl');
  claudeRejectedTurn(file);
  const pane = new Pane();
  pane.agent = 'claude';
  const r = await rig(pane, file, 'claude', { route: { name: 'example-router', tier: 'example-deep' } });
  try {
    await sleep(200);
    pane.set('idle', true);
    await until('the idle event', () => r.published.length >= 1);
    const idle = r.published.at(-1);
    assert.equal(idle?.event, 'idle');
    assert.match(idle?.text ?? '', /It runs on route example-router:example-deep, and this was its first turn\. .*agent_restart on route example-router starts it again on the same session behind that launcher/);
    assert.equal(r.record()?.turnFailed?.firstTurn, true, 'the record says the failure was the first turn');
    const parent = readParent(r.parentId);
    assert.ok(parent);
    const lines = routedFirstTurnLines([parent]);
    assert.equal(lines.length, 1);
    assert.match(lines[0] ?? '', /^warn {2}routed first turn: kid \(child c0ffee03 of .*\) failed on its provider: API Error: 400 .*agent_restart on route example-router/);
  } finally {
    await r.stop();
  }
});

test("a routed child's later failed turn carries no route sentence (issue #681)", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bellwether-transcript-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'session.jsonl');
  claudeRejectedTurn(file);
  const pane = new Pane();
  pane.agent = 'claude';
  // The parent already heard of a turn in this pane, so the failure is a later one.
  const r = await rig(pane, file, 'claude', { route: { name: 'example-router', tier: 'example-deep' }, turnNotified: { paneId: PANE, seq: pane.seq } });
  try {
    await sleep(200);
    pane.set('idle', true);
    await until('the idle event', () => r.published.length >= 1);
    assert.doesNotMatch(r.published.at(-1)?.text ?? '', /first turn/);
    assert.equal(r.record()?.turnFailed?.firstTurn, undefined);
    const parent = readParent(r.parentId);
    assert.ok(parent);
    assert.deepEqual(routedFirstTurnLines([parent]), []);
  } finally {
    await r.stop();
  }
});
