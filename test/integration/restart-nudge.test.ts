// Tier 2: the nudge a restart sends. A session that comes back from
// agent_restart reads "You were restarted. Please continue." in its own
// session, so it carries on rather than waiting at its prompt for a message.
// A child takes it through the path agent_send uses, once its new session has
// connected; a parent session takes it with the notice its hello reads. The
// caller turns it off with nudge false, or names other words with nudge_text,
// and a self-restart keeps that choice on its request, so a daemon that arms
// the request again sends what the caller asked for. The reply says whether
// the session took the nudge. Each case runs in its own root.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { HerdrClient } from '../../src/core/herdr-client.ts';
import { LOCAL_HOST } from '../../src/core/machine.ts';
import { bellwetherHome } from '../../src/core/paths.ts';
import { emptyParent, readParent, saveParent, upsertChild } from '../../src/core/registry.ts';
import { hostName } from '../../src/core/spawn.ts';
import { Watcher } from '../../src/core/watcher.ts';
import { armPendingRestarts, RESTART_NUDGE, type RestartHooks } from '../../src/core/restart.ts';
import type { Inbox, InboxAnswer, InboxMessage, InboxOptions } from '../../src/core/send.ts';
import type { ChildRecord, ParentRecord } from '../../src/core/types.ts';
import { DaemonClient } from '../../src/daemon/client.ts';
import { startDaemon } from '../../src/daemon/server.ts';
import { runBellwetherTool, type ToolContext } from '../../src/integrations/tools.ts';
import { startFakeHerdr, type FakeHerdr, harnessStarts } from '../fixtures/fake-herdr.ts';
import { CLAUDE_EMPTY } from '../fixtures/ghost-screens.ts';
import { fakeWorld, type FakeWorld } from '../fixtures/fake-world.ts';
import { isolate } from '../fixtures/isolated.ts';
import { until } from '../fixtures/until.ts';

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

/** A folder that exists on this machine, under the case's own root, because a restart refuses a folder that is not there. */
function folder(name: string): string {
  const dir = path.join(bellwetherHome(), 'folders', name);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function parent(session: string, extra: Partial<ParentRecord> = {}): string {
  return saveParent(emptyParent('claude-code', session, folder('work'), { workspaceId: 'w1', host: hostName(), ...extra })).id;
}

function worker(extra: Partial<ChildRecord> = {}): ChildRecord {
  const at = new Date(Date.now() - 3_600_000).toISOString();
  return {
    id: 'child-worker',
    name: 'worker',
    kind: 'claude',
    harness: 'claude-code',
    paneId: 'w1:p3',
    tabId: 'w1:t3',
    workspaceId: 'w1',
    host: LOCAL_HOST,
    origin: 'spawn',
    cwd: folder('repo'),
    startedAt: at,
    lastStatus: 'idle',
    statusChangedAt: at,
    lastBusyAt: at,
    session: { kind: 'id', value: 'sess-1' },
    depth: 1,
    ...extra,
  };
}

function liveWorker(world: FakeWorld, status: 'idle' | 'working' = 'idle'): void {
  world.add({ pane_id: 'w1:p3', tab_id: 'w1:t3', agent: 'claude', name: 'worker', agent_status: status, agent_session: { agent: 'claude', kind: 'id', source: 'herdr:claude', value: 'sess-1' } });
}

function liveSession(world: FakeWorld, session: string, paneId: string, status: 'idle' | 'working' = 'idle'): void {
  const n = paneId.split(':p')[1];
  world.add({ pane_id: paneId, tab_id: `w1:t${n}`, agent: 'claude', name: session, label: session, agent_status: status, agent_session: { agent: 'claude', kind: 'id', source: 'herdr:claude', value: session }, screen: CLAUDE_EMPTY });
}

function setStatus(rig: Rig, paneId: string, status: 'idle' | 'working'): void {
  const pane = rig.world.panes.get(paneId);
  if (pane) pane.agent_status = status;
  rig.fake.send({ event: 'pane_agent_status_changed', data: { pane_id: paneId, agent_status: status } });
}

interface InboxCall {
  parentId: string;
  child: ChildRecord;
  message: InboxMessage;
  options: InboxOptions | undefined;
}

/** A daemon's door into a child's session that answers as the test says and keeps every push. */
function fakeInbox(answer: InboxAnswer): Inbox & { calls: InboxCall[] } {
  const calls: InboxCall[] = [];
  const inbox = (async (parentId: string, child: ChildRecord, message: InboxMessage, options?: InboxOptions) => {
    calls.push({ parentId, child, message, options });
    return answer;
  }) as Inbox & { calls: InboxCall[] };
  inbox.calls = calls;
  return inbox;
}

interface NoticeWait {
  noticeId: string;
  answer: (value: InboxAnswer | undefined) => void;
}

interface Ctx {
  tool: (name: string, args: Record<string, unknown>, caller?: { paneId?: string; childId?: string }) => Promise<string>;
  jobs: Map<string, Promise<void>>;
  hooks: RestartHooks;
  notices: NoticeWait[];
}

function context(id: string, rig: Rig, extra: { inbox?: Inbox; noticeAnswer?: InboxAnswer } = {}): Ctx {
  const watcher = new Watcher({ client: rig.client, parentId: id, onEntries: () => {} });
  const jobs = new Map<string, Promise<void>>();
  const notices: NoticeWait[] = [];
  const hooks: RestartHooks = {
    defer: (key, job) => {
      if (!jobs.has(key)) {
        const running = job();
        jobs.set(key, running);
        void running.finally(() => jobs.delete(key));
      }
    },
    waitTimeoutMs: 300,
    deferTimeoutMs: 2_000,
    startupTimeoutMs: 3_000,
    redrawMs: 10,
    sessionReportMs: 600,
    sessionWaitMs: 300,
    // The session's hello takes the notice that carries the nudge, as the daemon's would.
    noticeTold: (noticeId, signal) =>
      new Promise<InboxAnswer | undefined>((resolve) => {
        const wait = { noticeId, answer: resolve };
        notices.push(wait);
        if (extra.noticeAnswer) setTimeout(() => resolve(extra.noticeAnswer), 20);
        signal.addEventListener('abort', () => resolve(undefined), { once: true });
      }),
  };
  const ctx: ToolContext = {
    client: rig.client,
    clientFor: async (host) => {
      if (host === LOCAL_HOST) return rig.client;
      throw new Error(`herdr has no saved machine ${host}`);
    },
    parentId: id,
    watcher,
    restart: hooks,
    ...(extra.inbox ? { inbox: extra.inbox } : {}),
  };
  return { tool: (name, args, caller) => runBellwetherTool(ctx, name, args, caller), jobs, hooks, notices };
}

function children(id: string): ChildRecord[] {
  return readParent(id)?.children ?? [];
}

const DELIVERED: InboxAnswer = { delivered: true, via: 'claude-channel' };

test('a restarted child is nudged through its session by default, once its new session connects, and the reply says it took the nudge', async (t) => {
  isolate(t, 'bellwether-nudge-');
  const rig = await herdr(t);
  const id = parent('nudge-child');
  upsertChild(id, worker());
  liveWorker(rig.world);
  const inbox = fakeInbox(DELIVERED);

  const text = await context(id, rig, { inbox }).tool('agent_restart', { target: 'worker' });
  assert.match(text, /Restarted worker \(child child-worker\)/);
  const child = children(id)[0] as ChildRecord;
  assert.notEqual(child.paneId, 'w1:p3', 'the child came back in a new pane');
  assert.equal(inbox.calls.length, 1, 'one nudge');
  const call = inbox.calls[0] as InboxCall;
  assert.equal(call.message.text, RESTART_NUDGE);
  assert.equal(RESTART_NUDGE, 'You were restarted. Please continue.');
  assert.equal(call.message.from, 'Bellwether');
  assert.equal(call.child.paneId, child.paneId, 'the nudge goes to the session the restart started');
  assert.equal(call.options?.awaitSession, true, 'it waits for the new session to connect');
  assert.equal(call.options?.hold, true, 'and a session that has not connected yet keeps it for its hello');
  assert.match(text, /\nNudge "You were restarted\. Please continue\.": Delivered to worker's session as message m-[0-9a-f]+, through its Bellwether channel; nothing was typed into its pane\./);
  assert.equal(rig.fake.requests.filter((request) => request.method === 'agent.prompt').length, 0, 'nothing was typed');
  const message = child.messages?.find((entry) => entry.id === call.message.id);
  assert.equal(message?.path, 'session', 'the record keeps the nudge as a session message');
  assert.equal(message?.from, 'Bellwether');
});

test('nudge false restarts the child and sends it nothing', async (t) => {
  isolate(t, 'bellwether-nudge-');
  const rig = await herdr(t);
  const id = parent('nudge-off');
  upsertChild(id, worker());
  liveWorker(rig.world);
  const inbox = fakeInbox(DELIVERED);

  const text = await context(id, rig, { inbox }).tool('agent_restart', { target: 'worker', nudge: false });
  assert.match(text, /Restarted worker \(child child-worker\)/);
  assert.equal(inbox.calls.length, 0, 'no message went to the session');
  assert.doesNotMatch(text, /Nudge/);
  assert.equal(children(id)[0]?.messages, undefined, 'the record holds no message');
});

test('nudge_text sends the caller\'s words in place of the default sentence', async (t) => {
  isolate(t, 'bellwether-nudge-');
  const rig = await herdr(t);
  const id = parent('nudge-text');
  upsertChild(id, worker());
  liveWorker(rig.world);
  const inbox = fakeInbox(DELIVERED);

  const text = await context(id, rig, { inbox }).tool('agent_restart', { target: 'worker', nudge_text: 'Restarted for the new route. Run the tests again.' });
  assert.equal(inbox.calls[0]?.message.text, 'Restarted for the new route. Run the tests again.');
  assert.match(text, /\nNudge "Restarted for the new route\. Run the tests again\.": Delivered/);
});

test('nudge false with nudge_text, or an empty nudge_text, is refused before anything closes', async (t) => {
  isolate(t, 'bellwether-nudge-');
  const rig = await herdr(t);
  const id = parent('nudge-refused');
  upsertChild(id, worker());
  liveWorker(rig.world);
  const { tool } = context(id, rig, { inbox: fakeInbox(DELIVERED) });

  await assert.rejects(tool('agent_restart', { target: 'worker', nudge: false, nudge_text: 'Carry on.' }), /nudge_text names the words of a nudge, and nudge false sends none/);
  await assert.rejects(tool('agent_restart', { target: 'worker', nudge_text: '   ' }), /nudge_text is empty/);
  assert.equal(rig.fake.requests.filter((request) => request.method === 'tab.close' || request.method === 'agent.send_keys').length, 0, 'nothing was quit or closed');
  assert.equal(harnessStarts(rig.fake).length, 0, 'nothing was started');
});

test('a child whose new session has not connected keeps the nudge for its hello, and nothing is typed', async (t) => {
  isolate(t, 'bellwether-nudge-');
  const rig = await herdr(t);
  const id = parent('nudge-held');
  upsertChild(id, worker());
  liveWorker(rig.world);
  const inbox = fakeInbox({ delivered: false, reason: "worker's session had not connected to this daemon within 30 s", held: true });

  const text = await context(id, rig, { inbox }).tool('agent_restart', { target: 'worker' });
  assert.match(text, /\nNudge "You were restarted\. Please continue\.": worker's session has not connected yet, so Bellwether held message m-[0-9a-f]+ for it/);
  assert.equal(rig.fake.requests.filter((request) => request.method === 'agent.prompt').length, 0, 'nothing was typed');
  const message = children(id)[0]?.messages?.at(-1);
  assert.ok(message?.held, 'the record keeps it for the hello');
});

test('a child that restarts itself is nudged once the act brings it back', async (t) => {
  isolate(t, 'bellwether-nudge-');
  const rig = await herdr(t);
  const id = parent('nudge-self-child');
  upsertChild(id, worker({ lastStatus: 'working' }));
  liveWorker(rig.world, 'working');
  const inbox = fakeInbox(DELIVERED);
  const { tool, jobs } = context(id, rig, { inbox });

  const text = await tool('agent_restart', {}, { childId: 'child-worker', paneId: 'w1:p3' });
  assert.match(text, /Restart requested for worker \(child child-worker\)/);
  assert.match(text, /Once the new session connects, Bellwether sends it "You were restarted\. Please continue\." in its own session/);
  assert.equal(children(id)[0]?.restartNudge, RESTART_NUDGE, 'the request keeps the nudge');
  assert.equal(inbox.calls.length, 0, 'nothing goes before the act');

  await rig.fake.waitFor('events.subscribe');
  setStatus(rig, 'w1:p3', 'idle');
  await until('the deferred act', () => !jobs.has('child:child-worker'));
  const child = children(id)[0] as ChildRecord;
  assert.notEqual(child.paneId, 'w1:p3');
  assert.equal(inbox.calls.length, 1, 'one nudge after the act');
  assert.equal(inbox.calls[0]?.message.text, RESTART_NUDGE);
  assert.equal(inbox.calls[0]?.child.paneId, child.paneId);
  assert.equal(child.restartNudge, undefined, 'the request is answered, and its nudge with it');
});

for (const nudge of [undefined, false] as const) test(`a child that restarts itself on the model its record keeps reads that ${nudge === false ? 'with nudge false too' : 'with its nudge'}, in one message`, async (t) => {
  isolate(t, 'bellwether-nudge-');
  const rig = await herdr(t);
  const id = parent('nudge-self-model');
  upsertChild(id, worker({ lastStatus: 'working', bareModel: 'example-model-a' }));
  liveWorker(rig.world, 'working');
  const inbox = fakeInbox(DELIVERED);
  const { tool, jobs } = context(id, rig, { inbox });
  await tool('agent_restart', nudge === false ? { nudge } : {}, { childId: 'child-worker', paneId: 'w1:p3' });
  await rig.fake.waitFor('events.subscribe');
  setStatus(rig, 'w1:p3', 'idle');
  await until('the deferred act', () => !jobs.has('child:child-worker'));
  assert.equal(inbox.calls.length, 1);
  const text = inbox.calls[0]?.message.text ?? '';
  assert.match(text, /^This session started on model example-model-a\. That model came from its Bellwether record/);
  assert.equal(text.endsWith(`\n\n${RESTART_NUDGE}`), nudge !== false, text);
});

test('a self-restart with nudge false keeps that on its request, and a daemon that arms it again sends nothing', async (t) => {
  isolate(t, 'bellwether-nudge-');
  const rig = await herdr(t);
  const id = parent('nudge-self-off');
  upsertChild(id, worker({ lastStatus: 'working' }));
  liveWorker(rig.world, 'working');
  const inbox = fakeInbox(DELIVERED);
  const first = context(id, rig, { inbox });

  const text = await first.tool('agent_restart', { nudge: false }, { childId: 'child-worker', paneId: 'w1:p3' });
  assert.doesNotMatch(text, /sends it/);
  assert.equal(children(id)[0]?.restartNudge, false, 'the request says no nudge');

  // The daemon that took the request stops, and the next one arms it from the record.
  const second = context(id, rig, { inbox });
  armPendingRestarts(rig.client, readParent(id) as ParentRecord, { ...second.hooks, inbox });
  await rig.fake.waitFor('events.subscribe');
  setStatus(rig, 'w1:p3', 'idle');
  await until('the re-armed act', () => {
    const child = children(id)[0];
    return Boolean(child && child.paneId !== 'w1:p3' && child.restartedAt);
  });
  await until('the jobs to end', () => first.jobs.size === 0 && second.jobs.size === 0);
  assert.equal(inbox.calls.length, 0, 'no nudge went');
});

test('a parent session another session restarts reads the nudge in the notice its hello takes, and the reply says it did', async (t) => {
  isolate(t, 'bellwether-nudge-');
  const rig = await herdr(t);
  const caller = parent('nudge-caller', { paneId: 'w1:p1' });
  const target = parent('nudge-target', { paneId: 'w1:p2' });
  liveSession(rig.world, 'nudge-caller', 'w1:p1');
  liveSession(rig.world, 'nudge-target', 'w1:p2');
  const ctx = context(caller, rig, { noticeAnswer: DELIVERED });

  const text = await ctx.tool('agent_restart', { target });
  assert.match(text, /^Restarted /);
  const notice = readParent(target)?.restartNotice;
  assert.equal(notice?.text, RESTART_NUDGE, 'a restart that changed no launch leaves the nudge alone in the notice');
  assert.ok(notice?.id, 'the notice carries the id its hello pushes it under');
  assert.equal(ctx.notices.length, 1, 'the restart waited on that notice');
  assert.equal(ctx.notices[0]?.noticeId, notice?.id);
  assert.match(text, new RegExp(`\\nNudge "You were restarted\\. Please continue\\.": delivered at the session's hello as message ${notice?.id}, through its Bellwether channel; nothing was typed into its pane\\.`));
  assert.equal(readParent(caller)?.restartNotice, undefined, 'the caller is left alone');
});

test('a parent session whose adapter does not say hello within the wait keeps the nudge on its record, and the reply says so', async (t) => {
  isolate(t, 'bellwether-nudge-');
  const rig = await herdr(t);
  const caller = parent('nudge-caller-quiet', { paneId: 'w1:p1' });
  const target = parent('nudge-target-quiet', { paneId: 'w1:p2' });
  liveSession(rig.world, 'nudge-caller-quiet', 'w1:p1');
  liveSession(rig.world, 'nudge-target-quiet', 'w1:p2');

  const text = await context(caller, rig).tool('agent_restart', { target });
  assert.match(text, /\nNudge "You were restarted\. Please continue\.": no adapter of the session took it within 0\.3 s, so the nudge waits on its record, and its adapter puts it in the session at its next hello\. Nothing was typed into its pane\./);
  assert.equal(readParent(target)?.restartNotice?.toldAt, undefined);
});

test('nudge false leaves a parent session no notice, and a launch change keeps its own notice without the nudge', async (t) => {
  isolate(t, 'bellwether-nudge-');
  const rig = await herdr(t);
  const caller = parent('nudge-caller-off', { paneId: 'w1:p1' });
  const target = parent('nudge-target-off', { paneId: 'w1:p2' });
  liveSession(rig.world, 'nudge-caller-off', 'w1:p1');
  liveSession(rig.world, 'nudge-target-off', 'w1:p2');
  const ctx = context(caller, rig, { noticeAnswer: DELIVERED });

  const text = await ctx.tool('agent_restart', { target, nudge: false });
  assert.doesNotMatch(text, /Nudge/);
  assert.equal(readParent(target)?.restartNotice, undefined, 'no notice');
  assert.equal(ctx.notices.length, 0, 'nothing waited for a hello');
});

test('a session that restarts itself on another launch reads what changed and the nudge in one notice', async (t) => {
  isolate(t, 'bellwether-nudge-');
  const rig = await herdr(t);
  const id = parent('nudge-self-session', { paneId: 'w1:p1', route: { name: 'example-router', tier: 'example-frontier' } });
  liveSession(rig.world, 'nudge-self-session', 'w1:p1', 'working');
  const { tool, jobs } = context(id, rig, { noticeAnswer: DELIVERED });

  const text = await tool('agent_restart', { via: 'none' }, { paneId: 'w1:p1' });
  assert.match(text, /Restart requested\./);
  assert.match(text, /Once the new session connects, Bellwether sends it "You were restarted\. Please continue\." in its own session/);
  assert.equal(readParent(id)?.restartNudge, RESTART_NUDGE);

  await rig.fake.waitFor('events.subscribe');
  setStatus(rig, 'w1:p1', 'idle');
  await until('the deferred act', () => !jobs.has(`parent:${id}`));
  const notice = readParent(id)?.restartNotice?.text ?? '';
  assert.match(notice, /^Bellwether restarted this session on a different launch: it ran on route example-router at tier example-frontier/);
  assert.match(notice, /\n\nYou were restarted\. Please continue\.$/, 'the nudge closes the one message');
  assert.equal(readParent(id)?.restartNudge, undefined);
});

test('the daemon delivers a parent session\'s nudge at its hello, and the restart reply names the adapter that took it', async (t) => {
  const { home } = isolate(t, 'bellwether-nudge-');
  const rig = await herdr(t);
  const caller = parent('nudge-lead', { paneId: 'w1:p1' });
  const target = parent('nudge-other', { paneId: 'w1:p2' });
  liveSession(rig.world, 'nudge-lead', 'w1:p1');
  liveSession(rig.world, 'nudge-other', 'w1:p2');
  const daemon = await startDaemon({ socketPath: path.join(home, 'daemon.sock'), home, idleMs: 300_000 });
  const lead = await DaemonClient.connect({ harness: 'claude-code', session: 'nudge-lead', cwd: folder('work'), host: hostName(), depth: 0, paneId: 'w1:p1', herdrSocket: rig.fake.socketPath }, { socketPath: daemon.socketPath, home, spawn: false });
  const seen: InboxMessage[] = [];
  let other: DaemonClient | undefined;
  t.after(async () => {
    await other?.close();
    await lead.close();
    await daemon.close();
  });
  assert.equal(lead.parentId, caller);
  // The restarted harness's adapter connects once herdr starts it, as a Claude Code channel server does.
  const answer = rig.world.answer.bind(rig.world);
  rig.world.answer = (request) => {
    const reply = answer(request);
    if (harnessStarts({ requests: [request] } as unknown as FakeHerdr).length && !other) {
      void DaemonClient.connect({ harness: 'claude-code', session: 'nudge-other', cwd: folder('work'), host: hostName(), depth: 0, paneId: 'w1:p2', herdrSocket: rig.fake.socketPath, accepts: ['message'] }, { socketPath: daemon.socketPath, home, spawn: false }).then((client) => {
        other = client;
        client.onMessage((message) => {
          seen.push(message);
          client.messageAck(message.id, 'queued', { via: 'claude-channel' });
        });
      });
    }
    return reply;
  };

  const text = await lead.tool('agent_restart', { target });
  assert.equal(seen.length, 1, 'the session read one message');
  assert.equal(seen[0]?.text, RESTART_NUDGE);
  assert.equal(seen[0]?.from, 'Bellwether');
  assert.match(text, new RegExp(`\\nNudge "You were restarted\\. Please continue\\.": delivered at the session's hello as message ${seen[0]?.id}, through its Bellwether channel`));
  assert.ok(readParent(target)?.restartNotice?.toldAt, 'the record says the session read it');
});

test('the daemon delivers a child\'s nudge through the child\'s own adapter once it connects', async (t) => {
  const { home } = isolate(t, 'bellwether-nudge-');
  const rig = await herdr(t);
  const id = parent('nudge-daemon-parent', { paneId: 'w1:p1' });
  liveSession(rig.world, 'nudge-daemon-parent', 'w1:p1');
  upsertChild(id, worker());
  liveWorker(rig.world);
  const daemon = await startDaemon({ socketPath: path.join(home, 'daemon.sock'), home, idleMs: 300_000 });
  const lead = await DaemonClient.connect({ harness: 'claude-code', session: 'nudge-daemon-parent', cwd: folder('work'), host: hostName(), depth: 0, paneId: 'w1:p1', herdrSocket: rig.fake.socketPath }, { socketPath: daemon.socketPath, home, spawn: false });
  const seen: InboxMessage[] = [];
  let child: DaemonClient | undefined;
  t.after(async () => {
    await child?.close();
    await lead.close();
    await daemon.close();
  });
  const answer = rig.world.answer.bind(rig.world);
  rig.world.answer = (request) => {
    const reply = answer(request);
    const start = harnessStarts({ requests: [request] } as unknown as FakeHerdr)[0];
    if (start && !child) {
      void DaemonClient.connect({ harness: 'claude-code', session: 'sess-1', cwd: folder('repo'), host: hostName(), depth: 1, paneId: start.paneId, childId: 'child-worker', herdrSocket: rig.fake.socketPath, accepts: ['message'] }, { socketPath: daemon.socketPath, home, spawn: false }).then((client) => {
        child = client;
        client.onMessage((message) => {
          seen.push(message);
          client.messageAck(message.id, 'queued', { via: 'claude-channel' });
        });
      });
    }
    return reply;
  };

  const text = await lead.tool('agent_restart', { target: 'worker' });
  assert.equal(seen.length, 1, 'the child read one message');
  assert.equal(seen[0]?.text, RESTART_NUDGE);
  assert.match(text, /\nNudge "You were restarted\. Please continue\.": Delivered to worker's session as message m-[0-9a-f]+, through its Bellwether channel/);
  assert.equal(rig.fake.requests.filter((request) => request.method === 'agent.prompt').length, 0, 'nothing was typed');
});
