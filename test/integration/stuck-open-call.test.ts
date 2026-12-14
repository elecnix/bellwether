// Tier 2: a child inside a long quiet command (#592). The classifier read only
// screen changes, so a full test tier or a build, which writes nothing for
// minutes while the pane shows the command and its elapsed time, read as a
// frozen turn. The watcher reads the harness's record for the open tool call,
// and the inactivity notice names that command. One call open past the stuck
// threshold draws one stuck event that names it (#693). A harness that keeps
// no record the watcher can read keeps the screen-only rule it had.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { HerdrClient } from '../../src/core/herdr-client.ts';
import { emptyParent, saveParent } from '../../src/core/registry.ts';
import { Watcher } from '../../src/core/watcher.ts';
import type { ChildRecord, OutboxEntry } from '../../src/core/types.ts';
import { startFakeHerdr, type FakeHerdr, type RecordedRequest } from '../fixtures/fake-herdr.ts';
import { paneReadAnswer } from '../fixtures/ghost-screens.ts';

const PANE = 'w1:p1';
const MINUTE = 60_000;
/** Two minutes to stuck, three to inactivity, so a case crosses both on a clock it moves by hand. */
const LIMITS = { idleMs: 40, blockedMs: 20, stuckMs: 2 * MINUTE, inactiveMs: 3 * MINUTE };
const START = Date.parse('2026-12-02T15:20:00.000Z');
const COMMAND = "bash -c 'sleep 180; echo finished'";

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

async function until(what: string, check: () => boolean, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await sleep(5);
  }
}

/** One pane whose herdr status a case moves by hand, with a screen that never changes. */
class Pane {
  // herdr has no status for this child: the stuck event speaks only for one
  // it cannot name (2026-12-07).
  status = 'unknown';
  seq = 1;
  stateSeq = 1;
  screen = 'Waiting three minutes in the foreground, then printing finished · 2m 1s\nbash -c `sleep 180; echo finished`';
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
  set(status: string): void {
    this.status = status;
    this.stateSeq += 1;
    this.fake.send({ event: 'pane_agent_status_changed', data: { pane_id: PANE, workspace_id: 'w1', agent_status: status, completion_seq: this.seq, state_change_seq: this.stateSeq } });
  }
}

interface Rig {
  /** What the parent received, oldest first, one entry per event. */
  published: OutboxEntry[];
  /** Move the watcher's clock, which is the clock every settle time reads. */
  advance(ms: number): void;
  stop(): Promise<void>;
}

/** A child whose transcript the case writes, watched with a clock the case moves. */
async function rig(t: test.TestContext, child: Partial<ChildRecord> & Pick<ChildRecord, 'kind' | 'harness'>): Promise<Rig> {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'bellwether-stuck-call-')));
  const previous = process.env['BELLWETHER_HOME'];
  process.env['BELLWETHER_HOME'] = home;
  const pane = new Pane();
  const fake = await startFakeHerdr({ respond: pane.respond });
  pane.fake = fake;
  let now = START;
  const client = new HerdrClient({ socketPath: fake.socketPath });
  const at = new Date(START - MINUTE).toISOString();
  const record = emptyParent('pi', 'stuck-call', home, { workspaceId: 'w1' });
  record.children.push({ id: 'c0ffee59', name: 'kid', paneId: PANE, tabId: 'w1:t1', host: 'local', startedAt: at, lastStatus: 'unknown', statusChangedAt: at, lastBusyAt: at, depth: 1, completionSeq: pane.seq, ...child } as ChildRecord);
  const parent = saveParent(record);
  const published: OutboxEntry[] = [];
  const watcher = new Watcher({
    client,
    parentId: parent.id,
    limits: LIMITS,
    tickMs: 15,
    screenPollMs: 0,
    now: () => {
      if (process.env['PROBE']) console.error('CLOCKREAD', now);
      return now;
    },
    onEntries: (entries) => {
      for (const entry of entries) if (!entry.read && !published.some((seen) => seen.receipt === entry.receipt)) published.push(entry);
    },
  });
  watcher.start();
  t.after(async () => {
    watcher.stop();
    await fake.stop();
    if (previous === undefined) delete process.env['BELLWETHER_HOME'];
    else process.env['BELLWETHER_HOME'] = previous;
    fs.rmSync(home, { recursive: true, force: true });
  });
  return {
    published,
    advance(ms: number) {
      now += ms;
      if (process.env['PROBE']) console.error('CLOCKSET', now);
    },
    async stop() {
      watcher.stop();
      await fake.stop();
    },
  };
}

/** A Claude Code line that makes one call, and the line that records its result. */
function call(id: string, command: string): string {
  return JSON.stringify({ type: 'assistant', isSidechain: false, timestamp: new Date(START).toISOString(), message: { id: `msg_${id}`, role: 'assistant', content: [{ type: 'tool_use', id, name: 'Bash', input: { command } }] } });
}

function result(id: string): string {
  return JSON.stringify({ type: 'user', isSidechain: false, timestamp: new Date(START + MINUTE).toISOString(), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: 'finished' }] } });
}

function transcript(t: test.TestContext, lines: string[]): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'bellwether-stuck-file-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'session.jsonl');
  fs.writeFileSync(file, lines.join('\n') + '\n');
  return file;
}

test('a child whose transcript shows one call open past the threshold draws one stuck event naming it, and the notice after it names the command', async (t) => {
  // Issue #693 settled what #592 left open: the harness's record shows the call
  // has not returned, so it is stuck once, by its id, and never again.
  const file = transcript(t, [call('toolu_1', COMMAND)]);
  const r = await rig(t, { kind: 'claude', harness: 'claude-code', transcript: file });
  r.advance(2 * MINUTE + 10_000);
  await until('the stuck event', () => r.published.some((entry) => entry.event === 'stuck'));
  const stuck = r.published.find((entry) => entry.event === 'stuck')!.text;
  assert.match(stuck, /has been inside one Bash call for 2 min/u, stuck);
  assert.ok(stuck.includes(COMMAND), stuck);
  // The inactivity notice still reaches the parent later, and names the command rather than the screen.
  r.advance(2 * MINUTE);
  await until('the inactivity notice', () => r.published.some((entry) => entry.event === 'inactive'));
  const notice = r.published.find((entry) => entry.event === 'inactive')!.text;
  assert.match(notice, /inside a Bash call that started \d+ min ago/u, notice);
  assert.ok(notice.includes(COMMAND), notice);
  assert.equal(r.published.filter((entry) => entry.event === 'stuck').length, 1);
});

test('the same child once the result lands draws a stuck event when it then goes quiet', async (t) => {
  const file = transcript(t, [call('toolu_1', COMMAND)]);
  const r = await rig(t, { kind: 'claude', harness: 'claude-code', transcript: file });
  r.advance(MINUTE + 50_000);
  await sleep(150);
  assert.ok(!r.published.some((entry) => entry.event === 'stuck'), 'inside the call and inside the threshold, nothing fires');
  // The command returns at one minute, and its result is the movement that restarts the clock.
  fs.appendFileSync(file, result('toolu_1') + '\n');
  await sleep(150);
  r.advance(MINUTE);
  await sleep(150);
  assert.ok(!r.published.some((entry) => entry.event === 'stuck'), `still inside the threshold after the result: ${JSON.stringify(r.published)}`);
  r.advance(20_000);
  await until('the stuck event', () => r.published.some((entry) => entry.event === 'stuck'));
  assert.match(r.published.find((entry) => entry.event === 'stuck')!.text, /has been quiet for/u);
});

test('a harness that keeps no record the watcher reads keeps the screen-only rule', async (t) => {
  // Codex records its calls in its own rollout format, which this change does not read.
  const r = await rig(t, { kind: 'codex', harness: 'codex' });
  r.advance(2 * MINUTE + 10_000);
  await until('the stuck event', () => r.published.some((entry) => entry.event === 'stuck'));
  assert.match(r.published.find((entry) => entry.event === 'stuck')!.text, /Last screen lines/u);
});

test('an adopted child with no transcript path is unchanged', async (t) => {
  const r = await rig(t, { kind: 'claude', harness: 'claude-code', origin: 'adopt' });
  r.advance(2 * MINUTE + 10_000);
  await until('the stuck event', () => r.published.some((entry) => entry.event === 'stuck'));
  assert.match(r.published.find((entry) => entry.event === 'stuck')!.text, /Last screen lines/u);
});
