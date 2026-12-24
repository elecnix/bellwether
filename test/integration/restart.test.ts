// Tier 2: agent_restart against the fake herdr socket. A restart keeps the
// session and leaves no pane behind: a child comes back in a new tab under the
// same child id, a parent session's pane closes before the same session starts
// in a new one, and a caller restarting itself is deferred until its turn
// ends. A live agent no registry holds restarts in its own pane from what herdr
// names for it, and the call records no child. The daemon refuses a target with
// no session to name, one on another machine it holds no relay to, a session
// whose file it cannot find or that the file does not name, a parent pane that
// now holds another session, and a mid-turn pane that never settles. Each case
// runs in its own root.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { HerdrClient } from '../../src/core/herdr-client.ts';
import { LOCAL_HOST } from '../../src/core/machine.ts';
import { bellwetherHome, parentId as registryId } from '../../src/core/paths.ts';
import { PI_EXTENSION_ENV, piExtensionEntry } from '../../src/core/pi-extension.ts';
import { withChildLock } from '../../src/core/child-lock.ts';
import { emptyParent, listParents, mutateParent, readParent, saveParent, updateChild, upsertChild } from '../../src/core/registry.ts';
import { learnChild } from '../../src/core/knowledge-lineage.ts';
import { addPeer } from '../../src/core/peers.ts';
import { store } from '../../src/core/store/index.ts';
import { hostName } from '../../src/core/spawn.ts';
import { requireHarness } from '../../src/core/harnesses/index.ts';
import { Watcher } from '../../src/core/watcher.ts';
import type { ChildRecord, OutboxEntry, ParentRecord } from '../../src/core/types.ts';
import { restartFailureLines, restartFailureText, restartNoticeFor, restartNoticeTold, restartWaitLines, armPendingRestarts, type RestartHooks } from '../../src/core/restart.ts';
import { restartConnected } from '../../src/core/requests.ts';
import { DaemonClient } from '../../src/daemon/client.ts';
import { claimPane } from '../../src/core/pane-claims.ts';
import { listRelayRecords } from '../../src/core/relay-records.ts';
import { startDaemon, type Daemon } from '../../src/daemon/server.ts';
import { runBellwetherTool, type ToolContext } from '../../src/integrations/tools.ts';
import { claudeTree } from '../fixtures/claude-process-tree.ts';
import { startFakeHerdr, type FakeHerdr, type RecordedRequest, harnessStart, harnessStarts, type HarnessStartRequest } from '../fixtures/fake-herdr.ts';
import { CLAUDE_DRAFT, CLAUDE_EMPTY, PERMISSION_DIMMED, TYPED } from '../fixtures/ghost-screens.ts';
import { addedDirScreen } from '../fixtures/claude-screens.ts';
import { SHELL_PROMPT } from '../fixtures/fake-world.ts';
import { resumeChild } from '../../src/core/resume.ts';
import { resumeSession } from '../../src/core/session-resume.ts';
import { claudeTranscriptPath } from '../../src/core/transcript.ts';
import { fakeWorld, type FakePane, type FakeWorld } from '../fixtures/fake-world.ts';
import { isolate } from '../fixtures/isolated.ts';
import { mcpConfigPath } from '../../src/core/paths.ts';

interface Rig {
  fake: FakeHerdr;
  world: FakeWorld;
  client: HerdrClient;
}

async function herdr(t: test.TestContext, options: Parameters<typeof fakeWorld>[1] = {}): Promise<Rig> {
  const world = fakeWorld('w1', options);
  const fake = await startFakeHerdr({ respond: (request) => world.respond(request) });
  world.emit = (frame) => fake.send(frame);
  t.after(() => fake.stop());
  return { fake, world, client: new HerdrClient({ socketPath: fake.socketPath }) };
}


/**
 * A folder that exists on this machine, under the case's own root: a restart
 * refuses to start a session in a folder that is not there (2026-12-07), and a
 * fixture's folder has to be one a person could have.
 */
function folder(name: string): string {
  const dir = path.join(bellwetherHome(), 'folders', name);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

const workspaceFolder = (): string => folder('work');
const repoFolder = (): string => folder('repo');
const opsFolder = (): string => folder('ops');
const elsewhereFolder = (): string => folder('elsewhere');
const strayFolder = (): string => folder('stray');

function parent(session: string, extra: Partial<ParentRecord> = {}): string {
  return saveParent(emptyParent('claude-code', session, workspaceFolder(), { workspaceId: 'w1', host: hostName(), ...extra })).id;
}

/** The model the claude entry gives a bare start, which a fixture never names itself. */
const BARE_MODEL = requireHarness('claude').bareModel as string;

const SESSION_1 = { agent: 'claude', kind: 'id' as const, source: 'herdr:claude', value: 'sess-1' };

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
    cwd: repoFolder(),
    startedAt: at,
    lastStatus: 'idle',
    statusChangedAt: at,
    lastBusyAt: at,
    session: { kind: 'id', value: 'sess-1' },
    depth: 1,
    ...extra,
  };
}

/** Put the worker's pane in the world, with the status herdr would report. */
function liveWorker(world: FakeWorld, status: 'idle' | 'working' | 'blocked' | 'done' = 'idle'): void {
  world.add({ pane_id: 'w1:p3', tab_id: 'w1:t3', agent: 'claude', name: 'worker', agent_status: status, agent_session: SESSION_1 });
}

interface Ctx {
  tool: (name: string, args: Record<string, unknown>, caller?: { paneId?: string; childId?: string }) => Promise<string>;
  jobs: Map<string, Promise<void>>;
  watcher: Watcher;
  /** Aborts the service signal, as the daemon does when the session's adapter says bye. */
  service: AbortController;
}

function context(id: string, rig: Rig, more: Partial<RestartHooks> = {}): Ctx {
  const watcher = new Watcher({ client: rig.client, parentId: id, onEntries: () => {} });
  const jobs = new Map<string, Promise<void>>();
  const service = new AbortController();
  const hooks: RestartHooks = {
    signal: service.signal,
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
    // The bound a restart waits for herdr to name the new session, short
    // enough that a case whose herdr never names one answers promptly.
    sessionReportMs: 600,
    ...more,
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
  };
  return { tool: (name, args, caller) => runBellwetherTool(ctx, name, args, caller), jobs, watcher, service };
}

/**
 * Stop the caller's service the moment herdr closes its pane or tab, before
 * herdr answers: the adapter in that pane dies and says bye, so the daemon
 * stops its service while the restart is still under way.
 */
function byeOnClose(rig: Rig, service: AbortController, close: { method: 'tab.close' | 'pane.close'; id: string }): void {
  const answer = rig.world.answer.bind(rig.world);
  rig.world.answer = (request) => {
    const id = request.params[close.method === 'tab.close' ? 'tab_id' : 'pane_id'];
    if (request.method === close.method && id === close.id) service.abort();
    return answer(request);
  };
}

/**
 * The session's own adapter leaves as its harness quits: the harness's process
 * ends, its server goes with it, and the daemon stops the service the act runs
 * in (issue #407). The restart must outlive that, as a child's restart does.
 */
function byeOnQuit(rig: Rig, service: AbortController): void {
  const answer = rig.world.answer.bind(rig.world);
  rig.world.answer = (request) => {
    if (request.method === 'agent.send_keys') service.abort();
    return answer(request);
  };
}

function calls(fake: FakeHerdr, method: string): RecordedRequest[] {
  return fake.requests.filter((request) => request.method === method);
}

function lastStart(fake: FakeHerdr): HarnessStartRequest {
  return harnessStarts(fake).at(-1) as HarnessStartRequest;
}

function listParentsBySession(session: string): ParentRecord | undefined {
  return listParents().find((record) => record.session === session);
}

function children(id: string): ChildRecord[] {
  return readParent(id)?.children ?? [];
}

async function until<T>(what: string, check: () => T | undefined, timeoutMs = 5_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = check();
    if (value !== undefined) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

function restartLog(): Record<string, unknown>[] {
  const file = path.join(bellwetherHome(), 'restart.log');
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line) as Record<string, unknown>) : [];
}

function setStatus(rig: Rig, paneId: string, status: 'idle' | 'working' | 'blocked' | 'done'): void {
  const pane = rig.world.panes.get(paneId);
  if (pane) pane.agent_status = status;
  rig.fake.send({ event: 'pane_agent_status_changed', data: { pane_id: paneId, agent_status: status } });
}

/** Put the worker's pane in the world with what its screen shows, and the shell or the harness in the foreground. */
function liveWorkerAt(world: FakeWorld, extra: Partial<Parameters<FakeWorld['add']>[0]> = {}): void {
  world.add({ pane_id: 'w1:p3', tab_id: 'w1:t3', agent: 'claude', name: 'worker', agent_status: 'idle', agent_session: SESSION_1, foreground: 'program', ...extra });
}

test('an adopted child restarts in the pane it already has, and its pane is never closed', async (t) => {
  isolate(t, 'bellwether-restart-');
  const rig = await herdr(t);
  const id = parent('restart-adopted-kept');
  upsertChild(id, worker({ origin: 'adopt' }));
  liveWorkerAt(rig.world, { screen: CLAUDE_EMPTY });

  const text = await context(id, rig).tool('agent_restart', { target: 'worker' });
  assert.match(text, /Restarted worker \(child child-worker\): kept pane w1:p3 \(tab w1:t3\) and started claude there/);
  assert.match(text, /--resume sess-1/);
  assert.equal(calls(rig.fake, 'tab.create').length, 0, 'no new tab');
  assert.equal(calls(rig.fake, 'tab.close').length, 0, 'the person\'s tab is never closed');
  assert.equal(calls(rig.fake, 'pane.close').length, 0, 'the person\'s pane is never closed');
  const starts = harnessStarts(rig.fake);
  assert.equal(starts.length, 1);
  assert.equal(starts[0]?.paneId, 'w1:p3', 'the same pane got the new harness');
  const pane = rig.world.panes.get('w1:p3');
  assert.equal(pane?.agent, 'claude', 'a harness runs there again');
  assert.equal(pane?.agent_session?.value, 'sess-1');

  const child = children(id)[0];
  assert.equal(child?.paneId, 'w1:p3');
  assert.equal(child?.tabId, 'w1:t3');
  assert.equal(child?.origin, 'adopt', 'the child stays one the parent adopted');
  assert.equal(child?.launchedAt, undefined, 'so every adopted policy still applies');
  // The line carries the child's own directory and variables, and clears the
  // ones an earlier child in that shell left behind.
  assert.ok(String(pane?.typed).startsWith(`cd ${repoFolder()} && BELLWETHER_PARENT=`), String(pane?.typed));
  assert.match(String(pane?.typed), /BELLWETHER_CHILD=child-worker/);
  assert.match(String(pane?.typed), / -u BELLWETHER_ROUTE /);
  assert.equal(pane?.cwd, repoFolder(), 'the harness runs in the child\'s directory');
});


/** Write this case's routes file: a launcher whose tier the command line carries. */
function writeRoutes(root: string): void {
  const file = path.join(root, 'routes.json');
  process.env['BELLWETHER_ROUTES'] = file;
  fs.writeFileSync(
    file,
    `${JSON.stringify({
      routes: {
        'example-router': {
          launcher: ['example-router', '--yes'],
          tierArgs: ['--model', '{tier}'],
          tiers: ['example-front', 'example-fast'],
          defaultTier: 'example-front',
          harnesses: ['claude'],
        },
      },
    }, null, 2)}\n`,
  );
}

test('a restart keeps the route its pane runs under when the record names none', async (t) => {
  const { root } = isolate(t, 'bellwether-restart-');
  writeRoutes(root);
  const rig = await herdr(t);
  const id = parent('restart-keeps-route');
  // An adopted record names no route: adoption derives a bare start line.
  upsertChild(id, worker({ origin: 'adopt' }));
  liveWorkerAt(rig.world, {
    screen: CLAUDE_EMPTY,
    launcher: ['example-router', '--yes', '--model', 'example-front'],
    args: ['--resume', 'sess-1'],
  });

  await context(id, rig).tool('agent_restart', { target: 'worker' });

  const typed = String(rig.world.panes.get('w1:p3')?.typed);
  assert.match(typed, /example-router --yes --model example-front claude /, 'the new harness goes through the launcher the pane ran under');
  assert.deepEqual(children(id)[0]?.route, { name: 'example-router', tier: 'example-front' }, 'and the record keeps it for the next restart');
});

test('a restart judges the pane herdr reports for the session, not a stale pane on the record', async (t) => {
  isolate(t, 'bellwether-restart-');
  const rig = await herdr(t);
  const id = parent('restart-live-pane');
  // A resume by hand left the record naming a pane that no longer exists.
  upsertChild(id, worker({ origin: 'adopt', paneId: 'w1:p9', tabId: 'w1:t9' }));
  liveWorkerAt(rig.world, { screen: CLAUDE_EMPTY });

  const text = await context(id, rig).tool('agent_restart', { target: 'worker' });

  assert.match(text, /Restarted worker .*kept pane w1:p3/);
  assert.equal(rig.world.panes.get('w1:p3')?.agent, 'claude', 'the pane that runs the session got the new harness');
  assert.equal(children(id)[0]?.paneId, 'w1:p3', 'and the record now names it');
  assert.equal(children(id)[0]?.tabId, 'w1:t3');
});

test('a restart that follows its session into the pane of this parent\'s second record for it leaves one record', async (t) => {
  isolate(t, 'bellwether-restart-');
  const rig = await herdr(t);
  const id = parent('restart-duplicate');
  // The two records of 2026-12-21: the first names a pane that closed, and an adoption made the second.
  upsertChild(id, worker({ paneId: 'w1:p9', tabId: 'w1:t9' }));
  upsertChild(id, worker({ id: 'child-second', origin: 'adopt', startedAt: new Date().toISOString(), messages: [{ id: 'm-held', at: new Date().toISOString(), path: 'session', preview: 'go on', text: 'go on', from: 'parent', held: 'no session yet' }] }));
  liveWorkerAt(rig.world, { screen: CLAUDE_EMPTY });

  const text = await context(id, rig).tool('agent_restart', { target: 'child-worker' });

  assert.match(text, /Restarted worker .*kept pane w1:p3/);
  assert.deepEqual(children(id).map((entry) => [entry.id, entry.paneId]), [['child-worker', 'w1:p3']]);
  assert.deepEqual(children(id)[0]?.messages?.map((message) => message.id), ['m-held'], 'the unread message of the second record came along');
});

test('a restart that cannot join this parent\'s second record yet leaves both records as they were', async (t) => {
  isolate(t, 'bellwether-restart-');
  const rig = await herdr(t);
  const id = parent('restart-duplicate-busy');
  upsertChild(id, worker({ paneId: 'w1:p9', tabId: 'w1:t9' }));
  upsertChild(id, worker({ id: 'child-second', origin: 'adopt' }));
  liveWorkerAt(rig.world, { screen: CLAUDE_EMPTY });
  const before = children(id);

  await withChildLock('child-second', 'worker (child child-second)', 'resume', async () => {
    await assert.rejects(context(id, rig).tool('agent_restart', { target: 'child-worker' }), /child-second/);
  });
  assert.deepEqual(children(id), before, 'a record moved onto the pane first would leave the two holders the join exists to prevent');

  upsertChild(id, worker({ id: 'child-second', origin: 'adopt', retireRequestedAt: new Date().toISOString() }));
  await assert.rejects(context(id, rig).tool('agent_restart', { target: 'child-worker' }), /cannot join them yet: .*waits on its retirement.*Nothing was closed/);
  assert.equal(children(id).find((entry) => entry.id === 'child-worker')?.paneId, 'w1:p9');
  assert.equal(harnessStarts(rig.fake).length, 0);
});

test('a restart refuses to follow its session into a pane another parent holds, and changes nothing', async (t) => {
  isolate(t, 'bellwether-restart-');
  const rig = await herdr(t);
  const id = parent('restart-other-holder');
  const other = parent('other-holder');
  upsertChild(id, worker({ paneId: 'w1:p9', tabId: 'w1:t9' }));
  upsertChild(other, worker({ id: 'child-theirs', origin: 'adopt' }));
  liveWorkerAt(rig.world, { screen: CLAUDE_EMPTY });

  await assert.rejects(context(id, rig).tool('agent_restart', { target: 'child-worker' }), new RegExp(`nothing was closed: herdr runs its session in pane w1:p3, and pane w1:p3 is already a child of ${other}`));
  assert.equal(children(id)[0]?.paneId, 'w1:p9');
  assert.equal(children(other)[0]?.paneId, 'w1:p3');
  assert.equal(harnessStarts(rig.fake).length, 0);
});

test('a restart that follows its session drops a far claim whose session left that pane', async (t) => {
  isolate(t, 'bellwether-restart-');
  const rig = await herdr(t);
  const id = parent('restart-stale-claim');
  upsertChild(id, worker({ paneId: 'w1:p9', tabId: 'w1:t9' }));
  claimPane({ parentId: 'pi-far', childId: 'child-far', name: 'far', kind: 'claude', paneId: 'w1:p3', session: 'sess-gone' });
  liveWorkerAt(rig.world, { screen: CLAUDE_EMPTY });

  await context(id, rig).tool('agent_restart', { target: 'child-worker' });

  assert.equal(children(id)[0]?.paneId, 'w1:p3');
  assert.deepEqual(listRelayRecords(), [], 'the session that comes back to the pane answers to one parent');
});

test('an adopted child restarts with the files it names and every channel its session loaded', async (t) => {
  isolate(t, 'bellwether-restart-');
  const rig = await herdr(t);
  const id = parent('restart-adopted-channels');
  upsertChild(id, worker({ origin: 'adopt', channels: ['plugin:bellwether@elecnix-plugins', 'server:example-inbox'] }));
  liveWorkerAt(rig.world, { screen: CLAUDE_EMPTY });
  // What the record says at the moment the new harness is told to start.
  let closingAtStart: string | undefined;
  let filesAtStart: { config: string; settings: string } | undefined;
  const answer = rig.world.respond.bind(rig.world);
  rig.world.respond = (request) => {
    if (request.method === 'pane.send_input' && String(request.params['text'] ?? '').includes('--resume')) {
      closingAtStart = readParent(id)?.children[0]?.closing?.pane;
      const words = String(request.params['text'] ?? '').split(' ');
      filesAtStart = {
        config: words.find((word) => word.startsWith('--mcp-config='))?.slice('--mcp-config='.length) ?? '',
        settings: words.find((word) => word.startsWith('--settings='))?.slice('--settings='.length) ?? '',
      };
    }
    return answer(request);
  };
  const watcher = new Watcher({ client: rig.client, parentId: id, onEntries: () => {}, tickMs: 60_000 });
  t.after(() => watcher.stop());
  watcher.start();

  await context(id, rig).tool('agent_restart', { target: 'worker' });

  const args = harnessStarts(rig.fake)[0]?.args ?? [];
  const channels = args.filter((arg) => arg.startsWith('--dangerously-load-development-channels='));
  assert.deepEqual(
    channels,
    ['--dangerously-load-development-channels=plugin:bellwether@elecnix-plugins', '--dangerously-load-development-channels=server:example-inbox', '--dangerously-load-development-channels=server:bellwether'],
    'every channel the session loaded comes back once, and its own server is added',
  );
  assert.ok(filesAtStart?.config.endsWith('.json') && filesAtStart.settings.endsWith('.json'), 'the line names a config and a settings file');
  assert.equal(fs.existsSync(filesAtStart?.config ?? ''), true, 'the MCP configuration the line names exists');
  assert.equal(fs.existsSync(filesAtStart?.settings ?? ''), true, 'the settings file the line names exists');
  assert.equal(filesAtStart?.config, mcpConfigPath('child-worker'), 'the config is the child\'s own, not the shared adopted one');
  const config = JSON.parse(fs.readFileSync(filesAtStart?.config ?? '', 'utf8')) as { mcpServers: Record<string, { args: string[] }> };
  assert.deepEqual(config.mcpServers['bellwether']?.args.slice(-2), ['--child', 'child-worker'], 'so its server knows which child it serves, and offers parent_report');
  assert.equal(closingAtStart, 'w1:p3', 'the record still marks the pane as closing when the new harness starts, so the watcher cannot read the release as an exit');
  // The mark is released by the run that started, so nothing waits on it.
  assert.equal(readParent(id)?.children[0]?.closing, undefined, 'a started run clears the closing mark with the rest of the run');
  const child = children(id)[0];
  assert.equal(child?.paneId, 'w1:p3', 'the record names the pane the harness runs in');
  assert.equal(child?.restartFailed, undefined, 'and records no failed restart');
  assert.equal(rig.world.panes.get('w1:p3')?.agent, 'claude');
});

test('an adopted child that is working, on a dialog, or holding a draft is refused before any key goes out', async (t) => {
  isolate(t, 'bellwether-restart-');
  const rig = await herdr(t);
  const id = parent('restart-adopted-refused');
  upsertChild(id, worker({ origin: 'adopt', lastStatus: 'working' }));
  liveWorkerAt(rig.world, { agent_status: 'working', screen: CLAUDE_EMPTY });
  const { tool } = context(id, rig);

  await assert.rejects(tool('agent_restart', { target: 'worker', wait_seconds: 1 }), /still working after/);
  assert.equal(calls(rig.fake, 'agent.send_keys').length, 0, 'a working child gets no key');

  setStatus(rig, 'w1:p3', 'idle');
  const onDialog = rig.world.panes.get('w1:p3');
  assert.ok(onDialog);
  onDialog.screen = PERMISSION_DIMMED;
  await assert.rejects(tool('agent_restart', { target: 'worker' }), /worker is on a dialog in pane w1:p3, and quitting would leave the question unanswered: Bash command/);

  onDialog.screen = CLAUDE_DRAFT;
  await assert.rejects(tool('agent_restart', { target: 'worker' }), /worker's input box in pane w1:p3 holds text nobody sent, and quitting would throw it away/);
  assert.equal(calls(rig.fake, 'agent.send_keys').length, 0, 'no key went out for either refusal');
  assert.equal(rig.world.panes.get('w1:p3')?.agent, 'claude', 'the child still runs where it was');
  assert.equal(children(id).length, 1);
  assert.deepEqual(calls(rig.fake, 'tab.close'), []);
  assert.equal(calls(rig.fake, 'tab.create').length, 0);
});

test('a spawned child holding a draft is refused too, and its pane and the draft stay', async (t) => {
  isolate(t, 'bellwether-restart-');
  const rig = await herdr(t);
  const id = parent('restart-spawned-draft');
  upsertChild(id, worker());
  liveWorkerAt(rig.world, { screen: CLAUDE_DRAFT, draft: 'half a sentence' });

  await assert.rejects(
    context(id, rig).tool('agent_restart', { target: 'worker' }),
    /worker \(child child-worker\) was started by Bellwether, so Bellwether keeps its pane w1:p3 and will not close it: worker's input box in pane w1:p3 holds text nobody sent, and quitting would throw it away\. Send it or clear it, then restart, or stop the child and resume the session in a tab of its own\./,
  );
  assert.equal(calls(rig.fake, 'agent.send_keys').length, 0, 'no key went out');
  const pane = rig.world.panes.get('w1:p3');
  assert.ok(pane, 'the pane is still there');
  assert.equal(pane?.agent, 'claude', 'the child still runs where it was');
  assert.equal(pane?.draft, 'half a sentence', 'the text is still in the box');
  assert.equal(pane?.screen, CLAUDE_DRAFT, 'and still on screen');
  assert.deepEqual(calls(rig.fake, 'tab.create'), [], 'no tab was opened');
  assert.deepEqual(calls(rig.fake, 'tab.close'), [], 'nothing was closed');
  assert.deepEqual(calls(rig.fake, 'pane.close'), [], 'the pane was not closed');
  assert.equal(children(id)[0]?.paneId, 'w1:p3', 'the record still names the pane');
  assert.equal(children(id)[0]?.closing, undefined, 'and keeps no closing mark');
  assert.equal(children(id)[0]?.restartRequestedAt, undefined, 'nothing was taken as a restart');
});

test('a restart waits for herdr to name the session, so a late report still matches', async (t) => {
  isolate(t, 'bellwether-restart-');
  const rig = await herdr(t, { sessionReportsAfterMs: 250 });
  const id = parent('restart-session-late');
  upsertChild(id, worker());
  liveWorkerAt(rig.world, { screen: CLAUDE_EMPTY });

  const text = await context(id, rig).tool('agent_restart', { target: 'worker' });
  assert.match(text, /kept pane w1:p3/);
  assert.match(text, /The session id matches\./);
  assert.equal(restartLog().at(-1)?.sessionMatched, true, 'the log says the session matched');
});

test('a restart whose herdr names no session says so, and never calls it another session', async (t) => {
  isolate(t, 'bellwether-restart-');
  const rig = await herdr(t, { sessionReportsAfterMs: 'never' });
  const id = parent('restart-session-unreported');
  upsertChild(id, worker());
  liveWorkerAt(rig.world, { screen: CLAUDE_EMPTY });

  const text = await context(id, rig).tool('agent_restart', { target: 'worker' });
  assert.match(text, /kept pane w1:p3/);
  assert.match(text, /herdr has not named a session for the new pane yet/);
  assert.doesNotMatch(text, /another session/);
  const entry = restartLog().at(-1);
  assert.equal(entry?.sessionReported, false, 'the log says herdr named no session');
  assert.equal(entry?.sessionMatched, undefined, 'and nothing was compared');
});

test('a spawned child restarts in its own pane, and its tab keeps its id', async (t) => {
  isolate(t, 'bellwether-restart-');
  const rig = await herdr(t);
  const id = parent('restart-same-pane');
  upsertChild(id, worker());
  liveWorkerAt(rig.world, { screen: CLAUDE_EMPTY });

  const text = await context(id, rig).tool('agent_restart', { target: 'worker' });
  assert.match(text, /kept pane w1:p3 \(tab w1:t3\) and started claude there/);
  assert.equal(calls(rig.fake, 'tab.create').length, 0, 'no new tab');
  assert.equal(calls(rig.fake, 'tab.close').length, 0, 'nothing was closed');
  assert.equal(children(id)[0]?.tabId, 'w1:t3', 'the tab id stays');
  assert.equal(children(id)[0]?.paneId, 'w1:p3', 'the pane stays');
  assert.equal(harnessStarts(rig.fake)[0]?.paneId, 'w1:p3');
});

test('a session id a child record holds restarts that child, not a pane the record leaves out', async (t) => {
  isolate(t, 'bellwether-restart-');
  const rig = await herdr(t);
  const id = parent('restart-child-by-session');
  upsertChild(id, worker());
  liveWorkerAt(rig.world, { screen: CLAUDE_EMPTY });

  const text = await context(id, rig).tool('agent_restart', { target: 'sess-1' });
  assert.match(text, /Restarted worker \(child child-worker\): kept pane w1:p3 \(tab w1:t3\) and started claude there/);
  assert.equal(children(id)[0]?.paneId, 'w1:p3', 'the child keeps its pane');
  assert.equal(children(id)[0]?.restartedAt === undefined, false, 'the record takes the restart as a child restart');
});

test('a keystroke herdr answers with an error still keeps the pane when the harness left', async (t) => {
  isolate(t, 'bellwether-restart-');
  const rig = await herdr(t);
  const id = parent('restart-keys-errored');
  upsertChild(id, worker({ origin: 'adopt' }));
  liveWorkerAt(rig.world, { screen: CLAUDE_EMPTY });
  // herdr takes the keys and leaves the harness running, then answers an
  // error, which is what a dropped answer to a 5 s request looks like.
  const answer = rig.world.answer.bind(rig.world);
  let keystrokes = 0;
  rig.world.answer = (request) => {
    const result = answer(request);
    if (request.method !== 'agent.send_keys') return result;
    keystrokes += 1;
    // The first call is the restart's quit. The dialog answers after it are
    // herdr's own, and they work.
    return keystrokes === 1 ? { error: { code: 'timeout', message: 'herdr timed out on the keystroke' } } : result;
  };

  const text = await context(id, rig).tool('agent_restart', { target: 'worker' });
  assert.match(text, /kept pane w1:p3 \(tab w1:t3\) and started claude there/);
  assert.equal(rig.world.panes.get('w1:p3')?.agent_session?.value, 'sess-1');
  assert.equal(calls(rig.fake, 'tab.close').length, 0);
});

test('a spawned child whose pane went away restarts in a new tab, and the reply says so', async (t) => {
  isolate(t, 'bellwether-restart-');
  const rig = await herdr(t);
  const id = parent('restart-pane-gone');
  upsertChild(id, worker());

  const text = await context(id, rig).tool('agent_restart', { target: 'worker' });
  assert.match(text, /closed pane w1:p3, started claude in pane w1:p\d+/);
  assert.match(text, /pane w1:p3 closed with the harness, so Bellwether started it in a new tab\./);
  assert.equal(calls(rig.fake, 'tab.close').length, 0, 'there is no tab to close');
  assert.equal(calls(rig.fake, 'tab.create').length, 1);
  assert.notEqual(children(id)[0]?.paneId, 'w1:p3');
});

test('a harness that leaves and hands its pane to another program gives way to a new tab, leaving that pane open', async (t) => {
  isolate(t, 'bellwether-restart-');
  const rig = await herdr(t);
  const id = parent('restart-no-prompt');
  upsertChild(id, worker());
  liveWorkerAt(rig.world, { screen: CLAUDE_EMPTY, quitLeaves: 'program' });

  const text = await context(id, rig).tool('agent_restart', { target: 'worker' });
  assert.match(text, /pane w1:p3 came back with something other than its shell in the foreground, so Bellwether left it open and started a new tab\./);
  assert.equal(calls(rig.fake, 'tab.close').length, 0, 'a tab whose foreground is another program is not Bellwether\'s to close');
  assert.equal(calls(rig.fake, 'pane.close').length, 0);
  assert.equal(calls(rig.fake, 'tab.create').length, 1);
  assert.equal(rig.world.panes.get('w1:p3')?.screen, 'building the example release…', 'the program that took the pane goes on running');
});

test('an adopted child whose pane closes with its harness comes back in a new tab, with nothing closed', async (t) => {
  isolate(t, 'bellwether-restart-');
  const rig = await herdr(t);
  const id = parent('restart-adopted-closed');
  upsertChild(id, worker({ origin: 'adopt' }));
  liveWorkerAt(rig.world, { screen: CLAUDE_EMPTY, quitLeaves: 'close' });

  const text = await context(id, rig).tool('agent_restart', { target: 'worker' });
  assert.match(text, /pane w1:p3 closed with the harness, so Bellwether started it in a new tab\./);
  assert.equal(calls(rig.fake, 'pane.close').length, 0);
  assert.equal(calls(rig.fake, 'tab.close').length, 0);
  const child = children(id)[0];
  assert.notEqual(child?.paneId, 'w1:p3');
  assert.ok(child?.launchedAt, 'a tab Bellwether opened makes it one it started');
});

test('a parent session restarts in the pane it already has, in its own directory', async (t) => {
  isolate(t, 'bellwether-restart-');
  const rig = await herdr(t);
  const ops = emptyParent('claude-code', 'ops-kept', opsFolder(), { workspaceId: 'w1', host: hostName(), paneId: 'w1:p7' });
  saveParent(ops);
  rig.world.add({ pane_id: 'w1:p7', tab_id: 'w1:t7', agent: 'claude', name: 'ops', agent_status: 'idle', agent_session: { agent: 'claude', kind: 'id', source: 'herdr:claude', value: 'ops-kept' }, cwd: elsewhereFolder(), screen: CLAUDE_EMPTY });
  const callerId = parent('restart-parent-kept');

  const text = await context(callerId, rig).tool('agent_restart', { target: 'ops-kept' });
  assert.match(text, /Restarted ops: kept pane w1:p7 \(tab w1:t7\) and started claude there with --resume ops-kept/);
  assert.equal(calls(rig.fake, 'pane.close').length, 0, 'the session keeps its pane');
  assert.equal(calls(rig.fake, 'tab.create').length, 0);
  const cd = calls(rig.fake, 'pane.send_input').find((request) => String(request.params['text'] ?? '').startsWith('cd '));
  assert.equal(cd?.params['text'], `cd ${opsFolder()}`, 'the shell changes into the session\'s own directory first');
  assert.equal(readParent(registryId('claude-code', 'ops-kept'))?.paneId, 'w1:p7');
});

// A top-level session's record holds this machine's host name, not the word
// "local", and an MCP config file it names is on this machine all the same.
function mcpConfigFile(): string {
  const file = path.join(os.tmpdir(), 'example-session-mcp.json');
  fs.writeFileSync(file, JSON.stringify({ mcpServers: { 'example-tools': { command: 'example-tools' } } }));
  return file;
}

test("another agent's restart of a top-level session takes an --mcp-config file on this machine", async (t) => {
  isolate(t, 'bellwether-restart-');
  const rig = await herdr(t);
  const file = mcpConfigFile();
  saveParent(emptyParent('claude-code', 'ops-mcp', opsFolder(), { workspaceId: 'w1', host: hostName(), paneId: 'w1:p7' }));
  rig.world.add({ pane_id: 'w1:p7', tab_id: 'w1:t7', agent: 'claude', name: 'ops', agent_status: 'idle', agent_session: { agent: 'claude', kind: 'id', source: 'herdr:claude', value: 'ops-mcp' }, cwd: opsFolder(), screen: CLAUDE_EMPTY });
  const callerId = parent('restart-parent-mcp');

  await context(callerId, rig).tool('agent_restart', { target: 'ops-mcp', add_args: ['--mcp-config', file] });
  const line = lastStart(rig.fake).args ?? [];
  assert.ok(line.includes(file), `the file is on the line: ${line.join(' ')}`);
});

test('a top-level session that restarts itself takes an --mcp-config file on this machine', async (t) => {
  isolate(t, 'bellwether-restart-');
  const rig = await closingHerdr(t, 'w74');
  const file = mcpConfigFile();
  const id = parent('self-mcp-session', { paneId: 'w74:p1', workspaceId: 'w74' });
  rig.world.add({ pane_id: 'w74:p1', tab_id: 'w74:t1', workspace_id: 'w74', agent: 'claude', name: 'lead', label: 'lead', agent_status: 'working', agent_session: { agent: 'claude', kind: 'id', source: 'herdr:claude', value: 'self-mcp-session' } });
  const { tool, jobs, service } = context(id, rig);
  byeOnClose(rig, service, { method: 'pane.close', id: 'w74:p1' });

  await tool('agent_restart', { add_args: ['--mcp-config', file] }, { paneId: 'w74:p1' });
  await rig.fake.waitFor('events.subscribe');
  setStatus(rig, 'w74:p1', 'idle');
  await jobs.get(`parent:${id}`);
  const line = lastStart(rig.fake).args ?? [];
  assert.ok(line.includes(file), `the file is on the line: ${line.join(' ')}`);
});

test('a session holding a draft is refused as well, and its pane keeps the text', async (t) => {
  isolate(t, 'bellwether-restart-');
  const rig = await herdr(t);
  const ops = emptyParent('claude-code', 'ops-draft', opsFolder(), { workspaceId: 'w1', host: hostName(), paneId: 'w1:p7' });
  saveParent(ops);
  rig.world.add({ pane_id: 'w1:p7', tab_id: 'w1:t7', agent: 'claude', name: 'ops', agent_status: 'idle', agent_session: { agent: 'claude', kind: 'id', source: 'herdr:claude', value: 'ops-draft' }, cwd: opsFolder(), screen: CLAUDE_DRAFT, draft: 'a half sentence' });
  const callerId = parent('restart-parent-draft');

  await assert.rejects(
    context(callerId, rig).tool('agent_restart', { target: 'ops-draft' }),
    /session .* was not restarted: ops's input box in pane w1:p7 holds text nobody sent, and quitting would throw it away\. Send it or clear it, then restart, or bring it back with `bellwether resume /,
  );
  const pane = rig.world.panes.get('w1:p7');
  assert.equal(pane?.agent, 'claude', 'the session still runs there');
  assert.equal(pane?.draft, 'a half sentence', 'the text is still in the box');
  assert.equal(pane?.screen, CLAUDE_DRAFT, 'and still on screen');
  assert.deepEqual(calls(rig.fake, 'tab.create'), [], 'no tab was opened');
  assert.deepEqual(calls(rig.fake, 'pane.close'), [], 'the pane was not closed');
  assert.equal(readParent(registryId('claude-code', 'ops-draft'))?.paneId, 'w1:p7', 'the record still names the pane');
});

test('a resume starts in the pane a harness left at its shell, keeping that tab', async (t) => {
  isolate(t, 'bellwether-restart-');
  const rig = await herdr(t);
  const id = parent('resume-kept-pane');
  const at = new Date().toISOString();
  upsertChild(id, worker({ exitedAt: at, paneEnd: { pane: 'w1:p3', how: 'harness-ended', at }, awaitsResume: at }));
  rig.world.add({ pane_id: 'w1:p3', tab_id: 'w1:t3', agent_status: 'unknown', foreground: 'shell', screen: SHELL_PROMPT });

  const parentRecord = readParent(id);
  assert.ok(parentRecord);
  const resumed = await resumeChild(rig.client, parentRecord, { child: parentRecord.children[0] as ChildRecord }, { prompt: undefined });
  assert.equal(resumed.child.paneId, 'w1:p3');
  assert.equal(resumed.child.tabId, 'w1:t3');
  assert.equal(calls(rig.fake, 'tab.create').length, 0, 'no new tab');
  assert.equal(harnessStarts(rig.fake)[0]?.paneId, 'w1:p3');
  assert.ok(String(rig.world.panes.get('w1:p3')?.typed).startsWith(`cd ${repoFolder()} && BELLWETHER_PARENT=`), String(rig.world.panes.get('w1:p3')?.typed));
  assert.match(String(rig.world.panes.get('w1:p3')?.typed), /BELLWETHER_CHILD=child-worker/);
});

test('a child restart closes its tab and starts it on the same session under the same child id', async (t) => {
  isolate(t, 'bellwether-restart-');
  const rig = await herdr(t);
  const id = parent('restart-idle');
  upsertChild(id, worker());
  liveWorker(rig.world);

  const text = await context(id, rig).tool('agent_restart', { target: 'worker' });
  assert.match(text, /Restarted worker \(child child-worker\)/);
  const child = children(id)[0];
  assert.ok(child);
  assert.equal(children(id).length, 1, 'no second child record');
  assert.notEqual(child.paneId, 'w1:p3');
  assert.match(text, new RegExp(`started claude in pane ${child.paneId.replace(':', '\\:')}`));
  assert.match(text, /--resume sess-1/);
  assert.match(text, /The session id matches\./);

  assert.deepEqual(calls(rig.fake, 'tab.close').map((request) => request.params['tab_id']), ['w1:t3']);
  const created = calls(rig.fake, 'tab.create')[0]?.params;
  assert.equal(created?.['label'], 'worker', 'same tab label');
  assert.equal(created?.['cwd'], repoFolder(), 'same working directory');
  const env = created?.['env'] as Record<string, string>;
  assert.equal(env['BELLWETHER_CHILD'], 'child-worker', 'same child id');
  assert.equal(env['BELLWETHER_PARENT'], id, 'same parent');
  const args = lastStart(rig.fake).args;
  assert.deepEqual(args.slice(args.indexOf('--resume'), args.indexOf('--resume') + 2), ['--resume', 'sess-1']);
  assert.equal(rig.world.panes.get(child.paneId)?.agent_session?.value, 'sess-1');
  assert.equal(rig.world.panes.has('w1:p3'), false, 'the old pane is gone');

  assert.ok(child.restartedAt, 'the record carries the restart');
  assert.equal(child.restartRequestedAt, undefined);
  const log = restartLog();
  assert.equal(log.length, 1);
  assert.equal(log[0]?.['outcome'], 'restarted');
  assert.equal(log[0]?.['child'], 'child-worker');
  assert.equal(log[0]?.['oldPane'], 'w1:p3');
  assert.equal(log[0]?.['newPane'], child.paneId);
  assert.equal(log[0]?.['sessionMatched'], true);
});

test('a mid-turn child is waited on, and the reply reports the wait', async (t) => {
  isolate(t, 'bellwether-restart-');
  const rig = await herdr(t);
  const id = parent('restart-working');
  upsertChild(id, worker({ lastStatus: 'working' }));
  liveWorker(rig.world, 'working');

  const run = context(id, rig).tool('agent_restart', { target: 'worker', wait_seconds: 30 });
  await rig.fake.waitFor('events.subscribe');
  await new Promise((resolve) => setTimeout(resolve, 50));
  setStatus(rig, 'w1:p3', 'idle');
  const text = await run;
  assert.match(text, /Restarted worker/);
  assert.match(text, /waited \d+ ms for the turn to end/);
  assert.equal(calls(rig.fake, 'tab.close').length, 1);
  assert.equal(harnessStarts(rig.fake).length, 1);
});

test('a child still working when the wait runs out is refused and left alone', async (t) => {
  isolate(t, 'bellwether-restart-');
  const rig = await herdr(t);
  const id = parent('restart-busy');
  upsertChild(id, worker({ lastStatus: 'working' }));
  liveWorker(rig.world, 'working');

  await assert.rejects(context(id, rig).tool('agent_restart', { target: 'worker' }), /worker is still working after the 0\.3 s wait; agent_restart never restarts a pane mid-turn/);
  assert.equal(calls(rig.fake, 'tab.close').length, 0, 'nothing was closed');
  assert.equal(harnessStarts(rig.fake).length, 0);
  assert.equal(children(id)[0]?.paneId, 'w1:p3', 'the record still points at the live pane');
  assert.equal(restartLog().length, 0);
});

test('a child restarting itself defers to the end of its turn and then restarts in place, even as its own service stops', async (t) => {
  isolate(t, 'bellwether-restart-');
  const rig = await herdr(t);
  const id = parent('restart-self-child');
  upsertChild(id, worker({ lastStatus: 'working' }));
  liveWorker(rig.world, 'working');
  const { tool, jobs, service } = context(id, rig);
  byeOnClose(rig, service, { method: 'tab.close', id: 'w1:t3' });
  const caller = { childId: 'child-worker', paneId: 'w1:p3' };

  const text = await tool('agent_restart', {}, caller);
  assert.match(text, /Restart requested for worker \(child child-worker\)/);
  assert.match(text, /Once this turn ends/);
  assert.equal(calls(rig.fake, 'tab.close').length, 0, 'the caller is not killed mid-call');
  assert.ok(children(id)[0]?.restartRequestedAt, 'the deferral is on the record');
  assert.ok(jobs.has('child:child-worker'), 'the deferred act was armed');
  assert.equal(children(id)[0]?.paneId, 'w1:p3');

  // The turn ends: herdr reports idle, and only then does the daemon act.
  await rig.fake.waitFor('events.subscribe');
  setStatus(rig, 'w1:p3', 'idle');
  const newPane = await until('the new pane', () => {
    const pane = children(id)[0]?.paneId;
    return pane && pane !== 'w1:p3' ? pane : undefined;
  });
  await jobs.get('child:child-worker');

  assert.deepEqual(calls(rig.fake, 'tab.close').map((request) => request.params['tab_id']), ['w1:t3']);
  assert.equal(service.signal.aborted, true, 'the caller\'s service stopped when its tab closed');
  const args = lastStart(rig.fake).args;
  assert.deepEqual(args.slice(args.indexOf('--resume'), args.indexOf('--resume') + 2), ['--resume', 'sess-1']);
  const child = children(id)[0];
  assert.equal(child?.paneId, newPane);
  assert.equal(child?.id, 'child-worker');
  assert.equal(child?.restartRequestedAt, undefined);
  assert.ok(child?.restartedAt);
  assert.equal(rig.world.panes.get(newPane)?.agent_session?.value, 'sess-1');
  assert.equal(restartLog().at(-1)?.['sessionMatched'], true);
});

test('a session restarting itself keeps its own pane and tab, even as its own service stops', async (t) => {
  isolate(t, 'bellwether-restart-');
  const rig = await herdr(t);
  const id = parent('parent-session', { paneId: 'w1:p1' });
  rig.world.add({ pane_id: 'w1:p1', tab_id: 'w1:t1', agent: 'claude', name: 'lead', label: 'lead', agent_status: 'working', agent_session: { agent: 'claude', kind: 'id', source: 'herdr:claude', value: 'parent-session' }, screen: CLAUDE_EMPTY });
  const { tool, jobs, service } = context(id, rig);
  byeOnQuit(rig, service);

  const text = await tool('agent_restart', {}, { paneId: 'w1:p1' });
  assert.match(text, /Restart requested\. Once this turn ends/);
  assert.equal(calls(rig.fake, 'agent.send_keys').length, 0, 'the caller is not killed mid-call');
  assert.ok(readParent(id)?.restartRequestedAt, 'the deferral is on the parent record');
  assert.ok(jobs.has(`parent:${id}`));

  await rig.fake.waitFor('events.subscribe');
  setStatus(rig, 'w1:p1', 'idle');
  await jobs.get(`parent:${id}`);

  assert.equal(service.signal.aborted, true, 'the caller\'s service stopped when its harness quit');
  assert.deepEqual(calls(rig.fake, 'pane.close'), [], 'the pane stays');
  assert.deepEqual(calls(rig.fake, 'tab.create'), [], 'no new tab');
  const kept = lastStart(rig.fake);
  assert.equal(kept.paneId, 'w1:p1', 'the harness starts again in the same pane');
  const record = readParent(id);
  assert.equal(record?.paneId, 'w1:p1', 'the record keeps the pane');
  assert.equal(record?.restartRequestedAt, undefined);
  assert.ok(record?.restartedAt);
  assert.equal(rig.world.panes.get('w1:p1')?.agent_session?.value, 'parent-session');
  const args = kept.args;
  assert.deepEqual(args.slice(args.indexOf('--resume'), args.indexOf('--resume') + 2), ['--resume', 'parent-session'], 'the harness command carries the same session');
  assert.ok(args.includes('--dangerously-load-development-channels=plugin:bellwether@elecnix-plugins'), `the restarted session loads the Bellwether channel: ${JSON.stringify(args)}`);
  assert.equal(rig.world.panes.get('w1:p1')?.screen?.includes('Loading development channels'), false, 'the daemon answered the channel question');
  assert.equal(record?.label, 'lead', 'the record keeps the tab label');
  const log = restartLog().at(-1);
  assert.equal(log?.['target'], 'parent');
  assert.equal(log?.['keptPane'], true, 'the log says the pane was kept');
});

test('a session that has to come back in a new tab keeps the tab label it had, never the harness kind', async (t) => {
  isolate(t, 'bellwether-restart-');
  const rig = await herdr(t);
  // A session a person started by hand: herdr names no agent for it, the tab
  // carries the label, and an earlier restart wrote the harness kind on the record.
  const ops = emptyParent('claude-code', 'ops-label', opsFolder(), { workspaceId: 'w1', host: hostName(), paneId: 'w1:p7', label: 'claude-code' });
  saveParent(ops);
  rig.world.add({ pane_id: 'w1:p7', tab_id: 'w1:t7', agent: 'claude', agent_status: 'idle', agent_session: { agent: 'claude', kind: 'id', source: 'herdr:claude', value: 'ops-label' }, cwd: opsFolder(), screen: CLAUDE_EMPTY, quitLeaves: 'program', label: 'First Mate' });
  const callerId = parent('restart-parent-label');

  const text = await context(callerId, rig).tool('agent_restart', { target: 'ops-label' });
  assert.match(text, /pane w1:p7 came back with something other than its shell in the foreground, so Bellwether left it open and started a new tab\./);
  const created = calls(rig.fake, 'tab.create')[0]?.params;
  assert.equal(created?.['label'], 'First Mate', 'the new tab carries the label the old one had');
  assert.equal(readParent(ops.id)?.label, 'First Mate', 'and the record keeps it for the next restart');
  assert.equal(lastStart(rig.fake).name, 'first-mate', 'herdr is given a name it takes, not the label');
});

test('a restart keeps a free-text tab label and gives herdr a name it takes', async (t) => {
  isolate(t, 'bellwether-restart-');
  const rig = await herdr(t);
  const id = parent('parent-free-label', { paneId: 'w1:p1' });
  // A person renamed the tab after the session started, and herdr names no
  // agent for a session started by hand. The restart must not pass the label
  // to herdr as the agent name (2026-12-07).
  rig.world.add({ pane_id: 'w1:p1', tab_id: 'w1:t1', agent: 'claude', agent_status: 'working', label: 'First Mate', agent_session: { agent: 'claude', kind: 'id', source: 'herdr:claude', value: 'parent-free-label' }, screen: CLAUDE_EMPTY });
  const { tool, jobs, service } = context(id, rig);
  byeOnQuit(rig, service);

  await tool('agent_restart', {}, { paneId: 'w1:p1' });
  await rig.fake.waitFor('events.subscribe');
  setStatus(rig, 'w1:p1', 'idle');
  await jobs.get(`parent:${id}`);

  const record = readParent(id);
  assert.equal(record?.restartFailed, undefined, 'a label never fails a restart');
  assert.equal(record?.label, 'First Mate', 'the record keeps the free-text tab label');
  const kept = lastStart(rig.fake);
  assert.equal(kept.paneId, 'w1:p1', 'the pane is kept');
  assert.equal(kept.name, 'first-mate', 'herdr is given the name its rule takes');
  assert.equal(rig.world.panes.get('w1:p1')?.label, 'First Mate', 'the tab keeps what the person wrote');
});

test('a restart keeps the agent name herdr already reports, whatever the tab label says', async (t) => {
  isolate(t, 'bellwether-restart-');
  const rig = await herdr(t);
  const id = parent('parent-named', { paneId: 'w1:p1' });
  rig.world.add({ pane_id: 'w1:p1', tab_id: 'w1:t1', agent: 'claude', name: 'first-mate', label: 'First Mate: the sequel', agent_status: 'working', agent_session: { agent: 'claude', kind: 'id', source: 'herdr:claude', value: 'parent-named' }, screen: CLAUDE_EMPTY });
  const { tool, jobs, service } = context(id, rig);
  byeOnQuit(rig, service);

  await tool('agent_restart', {}, { paneId: 'w1:p1' });
  await rig.fake.waitFor('events.subscribe');
  setStatus(rig, 'w1:p1', 'idle');
  await jobs.get(`parent:${id}`);

  assert.equal(lastStart(rig.fake).name, 'first-mate', 'the name herdr already has is kept');
  assert.equal(readParent(id)?.label, 'First Mate: the sequel', 'the label stays free text');
});

test('a self-restart that cannot start leaves doctor a fail line and the session a notice', async (t) => {
  isolate(t, 'bellwether-restart-');
  const rig = await herdr(t);
  const id = parent('parent-failed', { paneId: 'w1:p1' });
  rig.world.add({ pane_id: 'w1:p1', tab_id: 'w1:t1', agent: 'claude', name: 'lead', label: 'lead', agent_status: 'working', agent_session: { agent: 'claude', kind: 'id', source: 'herdr:claude', value: 'parent-failed' }, screen: CLAUDE_EMPTY });
  const { tool, jobs, service } = context(id, rig);
  byeOnQuit(rig, service);
  // herdr takes the quit keys and then refuses the start.
  const answer = rig.world.answer.bind(rig.world);
  rig.world.answer = (request) => request.method === 'agent.start' ? { error: { code: 'agent_start_failed', message: 'herdr could not start the example harness' } } : answer(request);

  await tool('agent_restart', {}, { paneId: 'w1:p1' });
  await rig.fake.waitFor('events.subscribe');
  setStatus(rig, 'w1:p1', 'idle');
  await jobs.get(`parent:${id}`);

  const record = readParent(id);
  assert.match(record?.restartFailed?.error ?? '', /herdr could not start the example harness/, 'the record keeps what failed');
  assert.match(record?.restartFailed?.reopen ?? '', /bellwether resume /, 'and the way back');
  const lines = restartFailureLines(listParents());
  assert.ok(lines.some((line) => line.startsWith('fail  restart: session ') && line.includes('herdr could not start the example harness')), lines.join('\n'));
  const notice = record?.restartNotice;
  assert.ok(notice, 'the session is left a notice for its next connection');
  assert.equal(notice?.toldAt, undefined, 'which it has not read yet');
  assert.match(notice?.text ?? '', /herdr could not start the example harness/);
  assert.match(notice?.text ?? '', /agent_restart/, 'and says how to try again');
  assert.equal(restartNoticeFor(record as ParentRecord), notice?.text, 'the hello reads it');
  restartNoticeTold(id);
  assert.equal(restartNoticeFor(readParent(id) as ParentRecord), undefined, 'the session is told once');
  assert.equal(readParent(id)?.restartFailed, undefined, 'and doctor needs no fail line once the session has read it');
});

test('a session whose restart failed on a startup question in its kept pane is not started again beside it', async (t) => {
  isolate(t, 'bellwether-restart-');
  const rig = await herdr(t, { sessionReportsAfterMs: 'never' });
  const id = parent('ops-asks', { paneId: 'w1:p7' });
  const transcript = claudeTranscriptPath('ops-asks', workspaceFolder());
  fs.mkdirSync(path.dirname(transcript), { recursive: true });
  fs.writeFileSync(transcript, '{}\n');
  rig.world.add({ pane_id: 'w1:p7', tab_id: 'w1:t7', agent: 'claude', name: 'ops', agent_status: 'idle', agent_session: { agent: 'claude', kind: 'id', source: 'herdr:claude', value: 'ops-asks' }, cwd: workspaceFolder(), screen: CLAUDE_EMPTY });
  // The harness starts, and stops on a question Bellwether has no answer for.
  const answer = rig.world.answer.bind(rig.world);
  rig.world.answer = (request) => {
    const said = answer(request);
    const pane = rig.world.panes.get('w1:p7');
    if (request.method === 'agent.start' && pane) Object.assign(pane, { screen: PERMISSION_DIMMED, agent_status: 'blocked' });
    return said;
  };
  const text = await context(parent('restart-asker'), rig).tool('agent_restart', { target: 'ops-asks' }).catch((error: Error) => error.message);
  const record = readParent(id);
  assert.equal(record?.restartFailed?.oldPane, 'w1:p7', text);
  assert.equal(record?.paneId, undefined, 'only the failure names the pane now');
  assert.equal(rig.world.panes.get('w1:p7')?.agent, 'claude', 'the harness it started still waits there');
  assert.equal(harnessStarts(rig.fake).length, 1);

  const again = await resumeSession(rig.client, id, { sessionReportMs: 200, startupTimeoutMs: 3_000, redrawMs: 10 }).catch((error: Error) => error.message);
  assert.equal(harnessStarts(rig.fake).length, 1, `the resume started a second copy, and answered: ${again}`);
  assert.match(again, /w1:p7.*named no session/s);

  // The refusal ends with the harness, whose shell keeps the pane.
  const pane = rig.world.panes.get('w1:p7');
  assert.ok(pane);
  delete pane.agent;
  Object.assign(pane, { foreground: 'shell', agent_status: 'unknown', screen: SHELL_PROMPT });
  rig.world.answer = answer;
  await resumeSession(rig.client, id, { sessionReportMs: 200, startupTimeoutMs: 3_000, redrawMs: 10 });
  assert.equal(harnessStarts(rig.fake).length, 2, 'and the session starts again');
});

for (const [what, leave] of [
  ['somebody moved to another tab', (rig: Rig, opened: string) => { const pane = rig.world.panes.get(opened); if (pane) pane.tab_id = 'w1:t90'; }],
  ['herdr did not close', (rig: Rig) => void refusePaneClose(rig)],
] as const) {
  test(`a session whose start failed is not started again beside the new pane that ${what}`, async (t) => {
    isolate(t, 'bellwether-restart-');
    const rig = await herdr(t, { sessionReportsAfterMs: 'never' });
    // Its old pane has closed, so only the failed start's own pane can hold it.
    const id = parent('ops-left', { paneId: 'w1:p7' });
    const transcript = claudeTranscriptPath('ops-left', workspaceFolder());
    fs.mkdirSync(path.dirname(transcript), { recursive: true });
    fs.writeFileSync(transcript, '{}\n');
    const answer = rig.world.answer.bind(rig.world);
    let opened = '';
    rig.world.answer = (request) => {
      const said = answer(request);
      if (request.method === 'tab.create') opened = (said as { root_pane?: { pane_id: string } }).root_pane?.pane_id ?? '';
      const pane = rig.world.panes.get(opened);
      if (request.method === 'agent.start' && pane) Object.assign(pane, { screen: PERMISSION_DIMMED, agent_status: 'blocked' });
      return said;
    };
    const hooks = { sessionReportMs: 200, startupTimeoutMs: 3_000, redrawMs: 10 };
    const seen = rig.world.answer;
    rig.world.answer = (request) => {
      const said = seen(request);
      if (request.method === 'agent.start') leave(rig, opened);
      return said;
    };
    const failed = await resumeSession(rig.client, id, hooks).catch((error: Error) => error.message);
    assert.match(failed, /something may still run in it/);
    assert.equal(rig.world.panes.get(opened)?.agent, 'claude', 'the harness it started still waits there');
    const again = await resumeSession(rig.client, id, hooks).catch((error: Error) => error.message);
    assert.equal(harnessStarts(rig.fake).length, 1, `the resume started a second copy, and answered: ${again}`);
    assert.ok(again.includes(opened), again);
    assert.match(again, /named no session/);

    rig.world.panes.delete(opened);
    rig.world.answer = answer;
    await resumeSession(rig.client, id, hooks);
    assert.equal(harnessStarts(rig.fake).length, 2, 'and the session starts again once that pane has gone');
  });
}

test('a session whose pane shows no session name restarts in it as before, asked by another session or by itself', async (t) => {
  for (const self of [false, true]) {
    await t.test(self ? 'by itself' : 'by another session', async (t) => {
      isolate(t, 'bellwether-restart-');
      const rig = await herdr(t, { sessionReportsAfterMs: 'never' });
      const id = parent('unnamed', { paneId: 'w1:p1' });
      rig.world.add({ pane_id: 'w1:p1', tab_id: 'w1:t1', agent: 'claude', name: 'lead', agent_status: 'idle', cwd: workspaceFolder(), screen: CLAUDE_EMPTY });
      if (self) {
        const { tool, jobs } = context(id, rig);
        assert.match(await tool('agent_restart', {}, { paneId: 'w1:p1' }), /Restart requested/);
        await jobs.get(`parent:${id}`);
      } else {
        assert.match(await context(parent('restart-asker'), rig).tool('agent_restart', { target: 'unnamed' }), /kept pane w1:p1/);
      }
      assert.equal(harnessStarts(rig.fake).length, 1);
      assert.equal(lastStart(rig.fake).paneId, 'w1:p1', 'one copy, in the pane it had');
      assert.equal(readParent(id)?.restartFailed, undefined);
    });
  }
});

test('a restart refuses before any key when the folder the record names does not exist here', async (t) => {
  isolate(t, 'bellwether-restart-');
  const rig = await herdr(t);
  // A record adopted with a folder from another machine, which this one lacks.
  const gone = path.join(bellwetherHome(), 'no-such-folder');
  const ops = emptyParent('claude-code', 'ops-gone-folder', gone, { workspaceId: 'w1', host: hostName(), paneId: 'w1:p7' });
  saveParent(ops);
  rig.world.add({ pane_id: 'w1:p7', tab_id: 'w1:t7', agent: 'claude', name: 'ops', agent_status: 'idle', agent_session: { agent: 'claude', kind: 'id', source: 'herdr:claude', value: 'ops-gone-folder' }, cwd: gone, screen: CLAUDE_EMPTY });
  const callerId = parent('restart-parent-gone-folder');

  const named = gone.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  await assert.rejects(context(callerId, rig).tool('agent_restart', { target: 'ops-gone-folder' }), (error: Error) => {
    assert.match(error.message, new RegExp(`session ${registryId('claude-code', 'ops-gone-folder')} runs in folder ${named}, and this machine has no such folder, so agent_restart closed nothing and started nothing; the session keeps running`));
    assert.match(error.message, /bellwether resume claude-code-ops-gone-folder --cwd <folder>/, 'the refusal names the fix');
    return true;
  });
  assert.deepEqual(calls(rig.fake, 'agent.send_keys'), [], 'no quit key went out');
  assert.deepEqual(calls(rig.fake, 'pane.close'), [], 'nothing was closed');
  assert.equal(rig.world.panes.get('w1:p7')?.agent, 'claude', 'the harness still runs there');
  assert.equal(readParent(ops.id)?.paneId, 'w1:p7', 'and the record still names it');
});

test('a session with no live pane and a record labelled by its harness comes back under its agent name', async (t) => {
  isolate(t, 'bellwether-restart-');
  const rig = await herdr(t);
  const ops = emptyParent('claude-code', 'ops-named', opsFolder(), { workspaceId: 'w1', host: hostName(), paneId: 'w1:p7', label: 'claude-code', agentName: 'example-otter-42', disconnectedAt: new Date().toISOString() });
  saveParent(ops);
  const callerId = parent('restart-parent-named');

  const text = await context(callerId, rig).tool('agent_restart', { target: 'ops-named' });
  assert.doesNotMatch(text, /claude-code/, 'the harness kind never names the session');
  const created = calls(rig.fake, 'tab.create')[0]?.params;
  assert.equal(created?.['label'], 'example-otter-42', 'the agent name labels the new tab');
  assert.equal(readParent(ops.id)?.label, 'example-otter-42');
});


test('a session restarting itself with via none starts bare on its harness bare model, and its record and notice say what changed', async (t) => {
  isolate(t, 'bellwether-restart-');
  const rig = await herdr(t);
  const id = parent('parent-model', { paneId: 'w1:p1', route: { name: 'example-router', tier: 'example-frontier' } });
  rig.world.add({ pane_id: 'w1:p1', tab_id: 'w1:t1', agent: 'claude', name: 'lead', label: 'lead', agent_status: 'working', agent_session: { agent: 'claude', kind: 'id', source: 'herdr:claude', value: 'parent-model' } });
  const { tool, jobs, service } = context(id, rig);
  byeOnClose(rig, service, { method: 'pane.close', id: 'w1:p1' });

  const text = await tool('agent_restart', { via: 'none' }, { paneId: 'w1:p1' });
  assert.match(text, /Restart requested\./);
  assert.match(text, new RegExp(`It starts bare with --model ${BARE_MODEL}\\.`), 'the reply names the model the act will start');
  assert.ok(readParent(id)?.restartRoute, 'the act keeps the change the caller named');

  await rig.fake.waitFor('events.subscribe');
  setStatus(rig, 'w1:p1', 'idle');
  await jobs.get(`parent:${id}`);

  const args = lastStart(rig.fake).args;
  assert.deepEqual(args.slice(args.indexOf('--model'), args.indexOf('--model') + 2), ['--model', BARE_MODEL], 'the resumed session is told which model to run');
  assert.deepEqual(args.slice(args.indexOf('--resume'), args.indexOf('--resume') + 2), ['--resume', 'parent-model']);
  const record = readParent(id);
  assert.equal(record?.route, undefined, 'the route it left is gone from the record');
  assert.equal(record?.bareModel, BARE_MODEL, 'the record keeps the model the bare start named');
  const notice = record?.restartNotice?.text ?? '';
  assert.match(notice, /it ran on route example-router at tier example-frontier/, 'the notice names what the session ran on');
  assert.match(notice, new RegExp(`it now runs on a bare start with --model ${BARE_MODEL}`), 'the notice names what it runs on now');
  assert.equal(record?.restartNotice?.toldAt, undefined, 'the session has not read it yet');
  assert.equal(rig.world.panes.size, 1, 'only the new pane is left');
});

test('a session that restarts itself on the model its record keeps reads that in its notice', async (t) => {
  isolate(t, 'bellwether-restart-');
  const rig = await herdr(t);
  const id = parent('parent-kept-model', { paneId: 'w1:p1', bareModel: 'example-model-a' });
  rig.world.add({ pane_id: 'w1:p1', tab_id: 'w1:t1', agent: 'claude', name: 'lead', label: 'lead', agent_status: 'working', agent_session: { agent: 'claude', kind: 'id', source: 'herdr:claude', value: 'parent-kept-model' } });
  const { tool, jobs, service } = context(id, rig);
  byeOnClose(rig, service, { method: 'pane.close', id: 'w1:p1' });
  await tool('agent_restart', {}, { paneId: 'w1:p1' });
  await rig.fake.waitFor('events.subscribe');
  setStatus(rig, 'w1:p1', 'idle');
  await jobs.get(`parent:${id}`);
  assert.match(readParent(id)?.restartNotice?.text ?? '', /This session started on model example-model-a\. That model came from its Bellwether record/);
});

test('a parent session restarted by another session on its recorded model says so in the reply', async (t) => {
  isolate(t, 'bellwether-restart-');
  const rig = await herdr(t);
  const id = parent('caller-kept-model');
  parent('ops-kept-model', { paneId: 'w1:p4', bareModel: 'example-model-a' });
  rig.world.add({ pane_id: 'w1:p4', tab_id: 'w1:t4', agent: 'claude', name: 'ops', agent_status: 'idle', agent_session: { agent: 'claude', kind: 'id', source: 'herdr:claude', value: 'ops-kept-model' }, screen: CLAUDE_EMPTY });
  const text = await context(id, rig).tool('agent_restart', { target: 'ops-kept-model' });
  assert.match(text, /started on model example-model-a\. That model came from its Bellwether record/);
});

test('a restart that names a route the routes file does not define is refused before anything closes', async (t) => {
  isolate(t, 'bellwether-restart-');
  const rig = await herdr(t);
  const id = parent('caller-route');
  const target = parent('ops-route', { paneId: 'w1:p4' });
  rig.world.add({ pane_id: 'w1:p4', tab_id: 'w1:t4', agent: 'claude', name: 'ops', agent_status: 'idle', agent_session: { agent: 'claude', kind: 'id', source: 'herdr:claude', value: 'ops-route' }, screen: CLAUDE_EMPTY });

  await assert.rejects(context(id, rig).tool('agent_restart', { target: 'ops-route', via: 'example-router' }), /names a route, and the routes file .* does not exist/);
  assert.equal(calls(rig.fake, 'pane.close').length, 0, 'nothing was closed');
  assert.equal(rig.world.panes.has('w1:p4'), true, 'the session still runs where it was');
  assert.equal(readParent(target)?.route, undefined);
});

test('a parent session comes back with every channel its command line loaded, and the Bellwether plugin among them', async (t) => {
  isolate(t, 'bellwether-restart-');
  const rig = await herdr(t);
  const id = parent('parent-channels', {
    paneId: 'w1:p1',
    channels: ['plugin:example-inbox@example-owner', 'plugin:bellwether@elecnix-plugins'],
  });
  const caller = parent('restart-channels-caller');
  rig.world.add({ pane_id: 'w1:p1', tab_id: 'w1:t1', agent: 'claude', name: 'lead', label: 'lead', agent_status: 'idle', agent_session: { agent: 'claude', kind: 'id', source: 'herdr:claude', value: 'parent-channels' }, screen: CLAUDE_EMPTY });

  await context(caller, rig).tool('agent_restart', { target: 'parent-channels' });
  const args = lastStart(rig.fake).args;
  assert.deepEqual(
    args.filter((arg) => arg.startsWith('--dangerously-load-development-channels=')),
    ['--dangerously-load-development-channels=plugin:example-inbox@example-owner', '--dangerously-load-development-channels=plugin:bellwether@elecnix-plugins'],
    'both channels come back, once each, in the loading form',
  );
});

test('a parent pane that now holds another session is refused, and nothing is closed or started', async (t) => {
  isolate(t, 'bellwether-restart-');
  const rig = await herdr(t);
  saveParent(emptyParent('claude-code', 'ops-session', opsFolder(), { workspaceId: 'w1', host: hostName(), paneId: 'w1:p7' }));
  rig.world.add({ pane_id: 'w1:p7', tab_id: 'w1:t7', agent: 'claude', name: 'other', agent_status: 'idle', agent_session: { agent: 'claude', kind: 'id', source: 'herdr:claude', value: 'someone-else' } });
  await assert.rejects(context(parent('restart-reused'), rig).tool('agent_restart', { target: 'ops-session' }), /pane w1:p7 now holds session someone-else, not ops-session, so agent_restart closed nothing and started nothing/);
  assert.equal(calls(rig.fake, 'pane.close').length, 0);
  assert.equal(calls(rig.fake, 'tab.create').length, 0);
  assert.equal(rig.world.panes.has('w1:p7'), true);
});

test('a session that is itself a child restarts as that child, under its child id', async (t) => {
  isolate(t, 'bellwether-restart-');
  const rig = await herdr(t);
  const outer = parent('outer');
  upsertChild(outer, worker());
  liveWorker(rig.world);
  const nested = saveParent(emptyParent('claude-code', 'sess-1', repoFolder(), { workspaceId: 'w1', host: hostName(), paneId: 'w1:p3', depth: 1 })).id;

  const text = await context(parent('restart-nested-caller'), rig).tool('agent_restart', { target: nested });
  assert.match(text, /Restarted worker/);
  assert.deepEqual(calls(rig.fake, 'tab.close').map((request) => request.params['tab_id']), ['w1:t3'], 'the tab Bellwether started is closed');
  assert.equal(calls(rig.fake, 'pane.close').length, 0);
  const child = children(outer)[0];
  assert.equal(child?.id, 'child-worker');
  assert.notEqual(child?.paneId, 'w1:p3');
  assert.equal((calls(rig.fake, 'tab.create')[0]?.params['env'] as Record<string, string>)['BELLWETHER_CHILD'], 'child-worker');
  assert.equal(readParent(nested)?.paneId, child?.paneId, 'the session\'s own record follows it');
});

test('a pi child restarts with the extension and the provider and model it was spawned with', async (t) => {
  isolate(t, 'bellwether-restart-');
  const rig = await herdr(t);
  const id = parent('restart-pi-child');
  const session = '/sessions/2026-11-27T00-00-00_pi-child.jsonl';
  upsertChild(id, worker({ kind: 'pi', harness: 'pi', session: { kind: 'path', value: session }, model: { provider: 'openrouter', id: 'example-cheap', source: 'parent' } }));
  rig.world.add({ pane_id: 'w1:p3', tab_id: 'w1:t3', agent: 'pi', name: 'worker', agent_status: 'idle', agent_session: { agent: 'pi', kind: 'path', source: 'herdr:pi', value: session } });

  const text = await context(id, rig).tool('agent_restart', { target: 'worker' });
  assert.match(text, /Restarted worker \(child child-worker\): closed pane w1:p3, started pi/);
  const extension = piExtensionEntry();
  const args = lastStart(rig.fake).args;
  assert.deepEqual(args, ['--provider', 'openrouter', '--model', 'example-cheap', '-e', extension, '--approve', '--session', session], 'the same launch a spawn gives a pi child, on its own session');
  const env = calls(rig.fake, 'tab.create')[0]?.params['env'] as Record<string, string>;
  assert.equal(env[PI_EXTENSION_ENV], extension);
  assert.equal(env['BELLWETHER_CHILD'], 'child-worker');
});

test('a target with no recorded session is refused, naming the record', async (t) => {
  isolate(t, 'bellwether-restart-');
  const rig = await herdr(t);
  const id = parent('restart-no-session');
  upsertChild(id, worker({ session: undefined }));
  liveWorker(rig.world);

  await assert.rejects(context(id, rig).tool('agent_restart', { target: 'child-worker' }), /worker \(child child-worker, pane w1:p3\) has no recorded session, so agent_restart cannot reopen it/);
  assert.equal(calls(rig.fake, 'tab.close').length, 0);
  assert.equal(harnessStarts(rig.fake).length, 0);
});

test('a closing mark a dead daemon left expires, so the watcher judges the child again', async (t) => {
  isolate(t, 'bellwether-restart-');
  const rig = await herdr(t);
  const id = parent('restart-stale-mark');
  const now = new Date();
  // A daemon that stopped mid-act left this mark. Its bound is what keeps the
  // watcher from skipping the child for good.
  upsertChild(id, worker({ closing: { pane: 'w1:p3', until: new Date(now.getTime() - 1_000).toISOString() } }));
  rig.world.add({ pane_id: 'w1:p3', tab_id: 'w1:t3', agent: 'claude', name: 'worker', agent_status: 'idle', agent_session: SESSION_1 });
  const entries: OutboxEntry[] = [];
  const watching = new Watcher({ client: rig.client, parentId: id, onEntries: (fresh) => entries.push(...fresh), tickMs: 30, screenPollMs: 0 });
  watching.start();
  t.after(() => watching.stop());
  // The pane is gone from herdr, so the child has exited, whatever the stale
  // mark said, because a mark past its bound no longer holds the watcher off.
  rig.world.panes.delete('w1:p3');
  await until('the exit to be recorded', () => (children(id)[0]?.exitedAt ? true : undefined));
  assert.ok(children(id)[0]?.exitedAt, 'the watcher records the exit once the mark has expired');
});

test('a second restart during one is refused by the lock', async (t) => {
  isolate(t, 'bellwether-restart-');
  const rig = await herdr(t);
  const id = parent('restart-lock');
  upsertChild(id, worker({ lastStatus: 'working' }));
  liveWorker(rig.world, 'working');
  const { tool } = context(id, rig);

  const first = tool('agent_restart', { target: 'worker', wait_seconds: 45 });
  await rig.fake.waitFor('events.subscribe');
  await assert.rejects(tool('agent_restart', { target: 'worker' }), /worker \(child child-worker\) is already being restarted by another call \(process \d+, restart of worker/);
  setStatus(rig, 'w1:p3', 'idle');
  const text = await first;
  assert.match(text, /Restarted worker/);
  assert.equal(harnessStarts(rig.fake).length, 1, 'one restart happened between the two calls');
  assert.equal(calls(rig.fake, 'tab.close').length, 1);
});

test('an adopted child, and a child on another machine with no relay to it, are refused', async (t) => {
  isolate(t, 'bellwether-restart-');
  const rig = await herdr(t);
  const adoptedId = parent('restart-adopted');
  upsertChild(adoptedId, worker({ origin: 'adopt' }));
  liveWorker(rig.world);
  // The pane is the person's, so Bellwether keeps it: a pane it cannot quit
  // cleanly is a refusal, never a close (issue #419).
  await assert.rejects(context(adoptedId, rig).tool('agent_restart', { target: 'worker' }), /worker \(child child-worker\) was adopted, so Bellwether keeps its pane w1:p3 and will not close it: Bellwether could not read worker's input box in pane w1:p3/);

  const remoteId = parent('restart-remote');
  upsertChild(remoteId, worker({ host: 'hawthorne' }));
  await assert.rejects(context(remoteId, rig).tool('agent_restart', { target: 'worker' }), /worker runs on machine hawthorne, and it was not restarted: this daemon holds no relay connection to that machine, which a restart there goes through\./);
  assert.equal(calls(rig.fake, 'tab.close').length, 0);
});

function piSessionFile(root: string, id: string, cwd = strayFolder()): string {
  const dir = path.join(root, '.pi', 'agent', 'sessions', '--work-stray--');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `2026-11-27T00-00-00-000Z_${id}.jsonl`);
  fs.writeFileSync(file, `${JSON.stringify({ type: 'session', version: 3, id, timestamp: '2026-11-27T00:00:00.000Z', cwd })}\n`);
  return file;
}

/** A pane no registry holds: a bare `pi` the operator started, herdr naming its session file. */
function unmanagedPi(world: FakeWorld, paneId: string, file: string, extra: Partial<FakePane> = {}): void {
  world.add({ pane_id: paneId, tab_id: `w1:t${paneId.slice(3).replace(/^p/, '')}`, agent: 'pi', name: 'stray', agent_status: 'idle', agent_session: { agent: 'pi', kind: 'path', source: 'herdr:pi', value: file }, cwd: strayFolder(), screen: CLAUDE_EMPTY, ...extra });
}

test('a pi session no registry holds restarts in its own pane, and this session gains no child', async (t) => {
  const { root } = isolate(t, 'bellwether-restart-');
  const rig = await herdr(t);
  const id = parent('restart-unmanaged-pi');
  const file = piSessionFile(root, '7f3c1d90-1111-4a2b-9c3d-000000000001');
  unmanagedPi(rig.world, 'w1:p9', file);
  const before = JSON.stringify(readParent(id));

  const text = await context(id, rig).tool('agent_restart', { target: 'w1:p9' });
  assert.match(text, /Restarted stray in pane w1:p9, keeping tab w1:t9, with `pi --session .*000000000001\.jsonl` on the same session\./);
  assert.match(text, /The pane was idle before the restart, so no turn was lost\./);
  assert.match(text, /Bellwether recorded nothing for it/);
  assert.match(text, /\nNudge: none sent, because no Bellwether registry holds this session, so Bellwether has no connection to its adapter, and it never types into a pane it did not start\./, 'the reply says why the session was not nudged');

  const starts = harnessStarts(rig.fake);
  assert.equal(starts.length, 1);
  assert.equal(starts[0]?.paneId, 'w1:p9', 'the same pane got the new harness');
  assert.equal(starts[0]?.via, 'typed');
  assert.equal(starts[0]?.kind, 'pi');
  assert.deepEqual(starts[0]?.args, ['--session', file], 'the same session file, under --session');
  assert.equal(calls(rig.fake, 'agent.start').length, 0, 'herdr started nothing');
  assert.equal(calls(rig.fake, 'tab.create').length, 0, 'no new tab');
  assert.equal(calls(rig.fake, 'pane.close').length, 0, 'nothing was closed');
  assert.equal(calls(rig.fake, 'tab.close').length, 0, 'nothing was closed');
  assert.deepEqual([...rig.world.panes.keys()], ['w1:p9'], 'the pane is the only one there was');
  const pane = rig.world.panes.get('w1:p9');
  assert.equal(pane?.tab_id, 'w1:t9', 'the tab id is unchanged');
  assert.equal(pane?.agent, 'pi', 'the same harness runs there again');
  assert.equal(pane?.agent_session?.value, file, 'herdr names the same session');
  assert.equal(JSON.stringify(readParent(id)), before, 'the child registry is unchanged by the call');

  // The harness herdr started draws its box again, as a restarted pi does.
  const restarted = rig.world.panes.get('w1:p9');
  if (restarted) restarted.screen = CLAUDE_EMPTY;
  // The session id names the same pane as the pane id does.
  const again = await context(id, rig).tool('agent_restart', { target: file });
  assert.match(again, /Restarted stray in pane w1:p9, keeping tab w1:t9/);
  assert.equal(harnessStarts(rig.fake).length, 2);
  assert.deepEqual([...rig.world.panes.keys()], ['w1:p9']);
});

test('a restart of a pane no registry holds refuses what it cannot prove, and sends nothing', async (t) => {
  const { root } = isolate(t, 'bellwether-restart-');
  const rig = await herdr(t);
  const id = parent('restart-unmanaged-refused');
  const file = piSessionFile(root, '7f3c1d90-1111-4a2b-9c3d-000000000002');

  // herdr reports no session for the pane.
  rig.world.add({ pane_id: 'w1:p10', tab_id: 'w1:t10', agent: 'pi', name: 'stray-a', agent_status: 'idle', cwd: strayFolder(), screen: CLAUDE_EMPTY });
  await assert.rejects(context(id, rig).tool('agent_restart', { target: 'w1:p10' }), /herdr reports no session for pane w1:p10, which runs pi and reads idle, so Bellwether cannot tell which session to reopen\. Nothing was sent to the pane\./);

  // A harness whose entry names no keys to quit it.
  rig.world.add({ pane_id: 'w1:p11', tab_id: 'w1:t11', agent: 'cline', name: 'stray-b', agent_status: 'idle', agent_session: { agent: 'cline', kind: 'id', source: 'herdr:cline', value: 'cline-1' }, cwd: strayFolder(), screen: CLAUDE_EMPTY });
  await assert.rejects(context(id, rig).tool('agent_restart', { target: 'w1:p11' }), /Bellwether's entry for the cline harness names no keys that quit it, so agent_restart cannot leave pane w1:p11 at its shell and will not close it\. Nothing was sent to the pane\./);

  // A session file that is not on this machine.
  const missing = path.join(root, '.pi', 'agent', 'sessions', '--gone--', '2026-11-27T00-00-00-000Z_7f3c1d90-1111-4a2b-9c3d-000000000003.jsonl');
  unmanagedPi(rig.world, 'w1:p12', missing);
  await assert.rejects(context(id, rig).tool('agent_restart', { target: 'w1:p12' }), /Bellwether cannot find a file for session .*000000000003\.jsonl on this machine/);

  // A file herdr names that carries another session.
  const swapped = path.join(path.dirname(file), '2026-11-27T00-00-00-000Z_7f3c1d90-1111-4a2b-9c3d-000000000004.jsonl');
  fs.writeFileSync(swapped, `${JSON.stringify({ type: 'session', version: 3, id: '7f3c1d90-1111-4a2b-9c3d-000000000099', timestamp: '2026-11-27T00:00:00.000Z', cwd: strayFolder() })}\n`);
  unmanagedPi(rig.world, 'w1:p13', swapped);
  await assert.rejects(context(id, rig).tool('agent_restart', { target: 'w1:p13' }), /carries session 7f3c1d90-1111-4a2b-9c3d-000000000099, not .*000000000004\.jsonl, so Bellwether cannot prove it is the session herdr reported\. Nothing was sent to the pane\./);

  // A pane whose input box holds a draft.
  unmanagedPi(rig.world, 'w1:p14', file, { draft: TYPED, screen: CLAUDE_DRAFT });
  await assert.rejects(context(id, rig).tool('agent_restart', { target: 'w1:p14' }), /stray in pane w1:p14 was not restarted, and nothing was sent to it: stray's input box in pane w1:p14 holds text nobody sent, and quitting would throw it away\. Send it or clear it, then restart\./);

  assert.equal(calls(rig.fake, 'pane.send_input').length, 0, 'no line was typed anywhere');
  assert.equal(calls(rig.fake, 'agent.send_keys').length, 0, 'no key went out');
  assert.equal(calls(rig.fake, 'agent.start').length, 0);
  assert.deepEqual([...rig.world.panes.keys()].sort(), ['w1:p10', 'w1:p11', 'w1:p12', 'w1:p13', 'w1:p14']);
  assert.equal(rig.world.panes.get('w1:p14')?.draft, TYPED, 'the draft is still in the box');

  // A pane herdr holds no agent in is still refused, as before.
  rig.world.add({ pane_id: 'w1:p30' });
  await assert.rejects(context(id, rig).tool('agent_restart', { target: 'w1:p30' }), /Pane w1:p30 holds no agent herdr recognizes, so there is nothing to restart/);
});

test('a restart of a working pane names the turn it cut, and one that ends is named as ended', async (t) => {
  const { root } = isolate(t, 'bellwether-restart-');
  const rig = await herdr(t);
  const id = parent('restart-unmanaged-working');
  const file = piSessionFile(root, '7f3c1d90-1111-4a2b-9c3d-000000000005');
  unmanagedPi(rig.world, 'w1:p9', file, { agent_status: 'working' });

  const text = await context(id, rig).tool('agent_restart', { target: 'w1:p9' });
  assert.match(text, /Restarted stray in pane w1:p9/);
  assert.match(text, /herdr reported it working, and it had not ended a turn within 300 ms, so the turn it was in is gone\./);
  assert.equal(harnessStarts(rig.fake).length, 1);
  assert.deepEqual([...rig.world.panes.keys()], ['w1:p9']);
});

test('a working pane whose turn ends before the restart loses no turn', async (t) => {
  const { root } = isolate(t, 'bellwether-restart-');
  const rig = await herdr(t);
  const id = parent('restart-unmanaged-turn-ended');
  const file = piSessionFile(root, '7f3c1d90-1111-4a2b-9c3d-000000000006');
  unmanagedPi(rig.world, 'w1:p9', file, { agent_status: 'working' });

  const run = context(id, rig).tool('agent_restart', { target: 'w1:p9', wait_seconds: 30 });
  await rig.fake.waitFor('events.subscribe');
  await new Promise((resolve) => setTimeout(resolve, 50));
  setStatus(rig, 'w1:p9', 'idle');
  const text = await run;
  assert.match(text, /Restarted stray in pane w1:p9/);
  assert.match(text, /herdr reported it working, and its turn ended before the restart, so no turn was lost\./);
  assert.equal(harnessStarts(rig.fake).length, 1);
});

test('a record that already names the session is reused, so the session shows once', async (t) => {
  const { root } = isolate(t, 'bellwether-restart-');
  const rig = await herdr(t);
  const id = parent('restart-unmanaged-held');
  const file = piSessionFile(root, '7f3c1d90-1111-4a2b-9c3d-000000000007');
  upsertChild(id, worker({ kind: 'pi', harness: 'pi', name: 'stray', paneId: '', tabId: undefined, session: { kind: 'path', value: file }, cwd: strayFolder() }));
  unmanagedPi(rig.world, 'w1:p9', file);

  const text = await context(id, rig).tool('agent_restart', { target: 'w1:p9' });
  assert.match(text, /The record of stray \(child child-worker\) already held this session; the daemon points it at pane w1:p9, so the topology shows the session once\./);
  const holding = listParents().flatMap((record) => record.children).filter((child) => child.session?.value === file);
  assert.equal(holding.length, 1, 'the session appears once');
  assert.equal(holding[0]?.paneId, 'w1:p9');
  assert.equal(holding[0]?.tabId, 'w1:t9');
  assert.equal(harnessStarts(rig.fake).length, 1);
});

test('a parent session named by its session id restarts in a new pane whose command carries that session', async (t) => {
  isolate(t, 'bellwether-restart-');
  const rig = await herdr(t);
  saveParent(emptyParent('claude-code', 'ops-session', opsFolder(), { workspaceId: 'w1', host: hostName(), paneId: 'w1:p7' }));
  rig.world.add({ pane_id: 'w1:p7', tab_id: 'w1:t7', agent: 'claude', name: 'ops', agent_status: 'idle', agent_session: { agent: 'claude', kind: 'id', source: 'herdr:claude', value: 'ops-session' }, cwd: opsFolder() });
  const callerId = parent('restart-caller');

  const text = await context(callerId, rig).tool('agent_restart', { target: 'ops-session' });
  assert.match(text, /Restarted ops: closed pane w1:p7, started claude in pane w1:p\d+/);
  assert.match(text, /--resume ops-session/);
  assert.deepEqual(calls(rig.fake, 'pane.close').map((request) => request.params['pane_id']), ['w1:p7'], 'the old pane is closed');
  assert.equal(rig.world.panes.has('w1:p7'), false);
  const started = lastStart(rig.fake);
  const args = started.args;
  assert.deepEqual(args.slice(args.indexOf('--resume'), args.indexOf('--resume') + 2), ['--resume', 'ops-session']);
  const newPane = String(started.paneId);
  assert.equal(rig.world.panes.get(newPane)?.agent_session?.value, 'ops-session');
  assert.equal(readParent(registryId('claude-code', 'ops-session'))?.paneId, newPane, 'the parent record points at the new pane');
  assert.equal(calls(rig.fake, 'tab.create')[0]?.params['cwd'], opsFolder(), 'same working directory');
});

test('a parent session whose recorded pane lives under another herdr session is refused, not started twice', async (t) => {
  // Hawthorne, 2026-12-07: the pane was in the hosttest herdr server while the
  // daemon read the default one, so the restarted session ran as a duplicate on
  // the same session file. A pane this herdr cannot list, with no end reported
  // for it, is the same ambiguity here.
  isolate(t, 'bellwether-restart-');
  const rig = await herdr(t);
  saveParent(emptyParent('claude-code', 'ops-session', opsFolder(), { workspaceId: 'w1', host: hostName(), paneId: 'w1:p9' }));
  const callerId = parent('restart-elsewhere-caller');

  await assert.rejects(
    context(callerId, rig).tool('agent_restart', { target: 'w1:p9' }),
    /names pane w1:p9, which this daemon's herdr does not list, and its record reports no end for that pane/,
  );
  assert.equal(harnessStarts(rig.fake).length, 0, 'nothing started');
  assert.equal(calls(rig.fake, 'tab.create').length, 0, 'no new tab');
});

test('a pi session restarts with its session file passed to --session', async (t) => {
  const { root } = isolate(t, 'bellwether-restart-');
  const rig = await herdr(t);
  const sessions = path.join(root, '.pi', 'agent', 'sessions', 'work');
  fs.mkdirSync(sessions, { recursive: true });
  const file = path.join(sessions, '2026-11-27T00-00-00_pi-sess.jsonl');
  fs.writeFileSync(file, '{}\n');
  saveParent(emptyParent('pi', 'pi-sess', workspaceFolder(), { workspaceId: 'w1', host: hostName(), paneId: 'w1:p8' }));
  rig.world.add({ pane_id: 'w1:p8', tab_id: 'w1:t8', agent: 'pi', name: 'scribe', agent_status: 'idle', agent_session: { agent: 'pi', kind: 'id', source: 'herdr:pi', value: 'pi-sess' } });
  const callerId = parent('restart-pi-caller');

  const text = await context(callerId, rig).tool('agent_restart', { target: 'pi-sess' });
  assert.match(text, /Restarted scribe: closed pane w1:p8/);
  const args = lastStart(rig.fake).args;
  assert.deepEqual(args.slice(args.indexOf('--session'), args.indexOf('--session') + 2), ['--session', file]);
  assert.equal(args.some((arg) => arg.includes('development-channels')), false, 'pi loads its extension without a flag');
  assert.equal(rig.world.panes.has('w1:p8'), false, 'the old pane is closed');
});

test('a claude session whose record holds a process marker instead of a session id is refused', async (t) => {
  isolate(t, 'bellwether-restart-');
  const rig = await herdr(t);
  saveParent(emptyParent('claude-code', 'pid-4242', workspaceFolder(), { workspaceId: 'w1', host: hostName(), paneId: 'w1:p2' }));
  await assert.rejects(context(parent('restart-pid'), rig).tool('agent_restart', { target: 'pid-4242' }), /session claude-code-pid-4242 holds pid-4242, a process marker, so there is no session to resume/);
  assert.equal(calls(rig.fake, 'tab.create').length, 0);
});

test('a daemon that starts with a pending restart re-arms it', async (t) => {
  const { home } = isolate(t, 'bellwether-restart-');
  const rig = await herdr(t);
  const id = parent('rearm');
  upsertChild(id, worker({ lastStatus: 'working', restartRequestedAt: new Date().toISOString() }));
  liveWorker(rig.world, 'working');

  const daemon: Daemon = await startDaemon({ socketPath: path.join(home, 'daemon.sock'), home, idleMs: 300_000 });
  const client = await DaemonClient.connect({ harness: 'claude-code', session: 'rearm', cwd: workspaceFolder(), host: hostName(), depth: 0, herdrSocket: rig.fake.socketPath }, { socketPath: daemon.socketPath, home, spawn: false });
  t.after(async () => {
    await client.close();
    await daemon.close();
  });

  await until('the restart subscription', () => (calls(rig.fake, 'events.subscribe').length >= 2 ? true : undefined));
  setStatus(rig, 'w1:p3', 'idle');
  // The restarted session's adapter says hello, which is what finishes the restart.
  await until('the harness to start', () => (harnessStarts(rig.fake).length ? true : undefined));
  const back = await DaemonClient.connect({ harness: 'claude-code', session: 'sess-1', cwd: workspaceFolder(), host: hostName(), depth: 1, childId: 'child-worker', accepts: ['message', 'tools'], herdrSocket: rig.fake.socketPath }, { socketPath: daemon.socketPath, home, spawn: false });
  t.after(() => back.close());
  await until('the restart to finish', () => {
    const child = children(id)[0];
    return child && child.paneId !== 'w1:p3' && child.restartedAt && child.restartRequestedAt === undefined ? child : undefined;
  });
  assert.ok(restartLog().some((line) => line['child'] === 'child-worker' && line['outcome'] === 'restarted'));
});

test('a restart publishes no exited event for the old pane', async (t) => {
  isolate(t, 'bellwether-restart-');
  const rig = await herdr(t);
  const id = parent('restart-quiet');
  const now = new Date().toISOString();
  upsertChild(id, worker({ startedAt: now, statusChangedAt: now, lastBusyAt: now }));
  liveWorker(rig.world);
  const { tool, watcher } = context(id, rig);
  const entries: OutboxEntry[] = [];
  watcher.stop();
  const watching = new Watcher({ client: rig.client, parentId: id, onEntries: (fresh) => entries.push(...fresh), tickMs: 60_000, screenPollMs: 0 });
  watching.start();
  t.after(() => watching.stop());
  await rig.fake.waitFor('events.subscribe');

  await tool('agent_restart', { target: 'worker' });
  // herdr sends tab_closed for the old tab; with the restart on the record it names no child.
  rig.fake.send({ event: 'tab_closed', data: { tab_id: 'w1:t3' } });
  await new Promise((resolve) => setTimeout(resolve, 150));
  assert.deepEqual(entries, [], 'the parent hears nothing about the swap');
});

test('an unknown target says what to call next', async (t) => {
  isolate(t, 'bellwether-restart-');
  const rig = await herdr(t);
  const id = parent('restart-unknown');
  await assert.rejects(context(id, rig).tool('agent_restart', { target: 'nonesuch' }), /No child, parent session or live agent matches "nonesuch"\. Call agent_list for this session's children/);
});

test('a child alone in a workspace Bellwether made for it restarts in that workspace, which never empties', async (t) => {
  isolate(t, 'bellwether-restart-');
  const rig = await closingHerdr(t, 'w1');
  rig.world.add({ pane_id: 'w1:p1', tab_id: 'w1:t1', agent: 'claude', name: 'lead', agent_status: 'idle' });
  const id = parent('restart-own-workspace');
  // The child's tab is the only one in w5: closing it first would leave herdr no w5.
  upsertChild(id, worker({ paneId: 'w5:p1', tabId: 'w5:t1', workspaceId: 'w5', workspaceLabel: 'big-job', ownsWorkspace: true }));
  rig.world.add({ pane_id: 'w5:p1', tab_id: 'w5:t1', workspace_id: 'w5', agent: 'claude', name: 'worker', agent_status: 'idle', agent_session: SESSION_1 });

  const text = await context(id, rig).tool('agent_restart', { target: 'worker' });
  assert.match(text, /Restarted worker \(child child-worker\)/);
  assert.equal(calls(rig.fake, 'workspace.create').length, 0);
  assert.equal(calls(rig.fake, 'tab.create')[0]?.params['workspace_id'], 'w5');
  assert.deepEqual(methodOrder(rig.fake, ['tab.create', 'tab.close', 'start']), ['tab.create', 'tab.close', 'start']);
  const child = children(id)[0];
  assert.equal(child?.workspaceId, 'w5');
  assert.equal(child?.ownsWorkspace, true);
  assert.ok(child?.paneId.startsWith('w5:'));
});

test('a child whose own workspace still holds another tab restarts in that same workspace', async (t) => {
  isolate(t, 'bellwether-restart-');
  const rig = await herdr(t);
  const id = parent('restart-shared-workspace');
  upsertChild(id, worker({ paneId: 'w5:p1', tabId: 'w5:t1', workspaceId: 'w5', workspaceLabel: 'big-job', ownsWorkspace: true }));
  rig.world.add({ pane_id: 'w5:p1', tab_id: 'w5:t1', workspace_id: 'w5', agent: 'claude', name: 'worker', agent_status: 'idle', agent_session: SESSION_1 });
  rig.world.add({ pane_id: 'w5:p2', tab_id: 'w5:t2', workspace_id: 'w5' });

  await context(id, rig).tool('agent_restart', { target: 'worker' });
  assert.equal(calls(rig.fake, 'workspace.create').length, 0);
  assert.equal(calls(rig.fake, 'tab.create')[0]?.params['workspace_id'], 'w5');
  assert.equal(children(id)[0]?.workspaceId, 'w5');
  assert.equal(children(id)[0]?.ownsWorkspace, true);
});

test('a restart with reads widens the read set in the child\'s launch settings, and a resume keeps it', async (t) => {
  isolate(t, 'bellwether-restart-');
  const rig = await herdr(t);
  const id = parent('restart-reads');
  upsertChild(id, worker());
  liveWorker(rig.world);
  const other = path.join(os.tmpdir(), 'example-other-checkout', 'lint');

  await context(id, rig).tool('agent_restart', { target: 'worker', reads: [other] });
  assert.deepEqual(children(id)[0]?.reads, [other], 'the record keeps the paths');
  const settingsFile = lastStart(rig.fake).args.find((arg) => arg.startsWith('--settings='))?.slice('--settings='.length) ?? '';
  const settings = JSON.parse(fs.readFileSync(settingsFile, 'utf8')) as { permissions: { additionalDirectories: string[] }; sandbox: { filesystem: { allowRead: string[] } } };
  assert.deepEqual(settings.permissions.additionalDirectories, [path.resolve(bellwetherHome()), other]);
  assert.deepEqual(settings.sandbox.filesystem.allowRead, [path.resolve(bellwetherHome()), other]);

  // The operator's home is refused before anything closes.
  const before = calls(rig.fake, 'tab.close').length;
  await assert.rejects(context(id, rig).tool('agent_restart', { target: 'worker', reads: [os.homedir()] }), /holds the operator's home/);
  assert.equal(calls(rig.fake, 'tab.close').length, before, 'nothing was closed');
  assert.deepEqual(children(id)[0]?.reads, [other]);
});

// Issue #185: a session alone in its herdr workspace. herdr closes a workspace
// with its last pane, so a restart that closed the old pane first had no
// workspace left to open the new tab in.
async function closingHerdr(t: test.TestContext, workspace: string): Promise<Rig> {
  const world = fakeWorld(workspace, { closeEmptyWorkspaces: true });
  const fake = await startFakeHerdr({ respond: (request) => world.respond(request) });
  world.emit = (frame) => fake.send(frame);
  t.after(() => fake.stop());
  return { fake, world, client: new HerdrClient({ socketPath: fake.socketPath }) };
}

/** Refuse every harness start in a new pane, as a harness that never comes up. */
function refuseStarts(rig: Rig, except: string[] = []): void {
  const answer = rig.world.answer.bind(rig.world);
  rig.world.answer = (request) => {
    const pane = String(request.params['pane_id'] ?? '');
    if ((request.method === 'agent.start' || (request.method === 'pane.send_input' && Array.isArray(request.params['keys']) && (request.params['keys'] as string[]).includes('Enter'))) && !except.includes(pane)) {
      return { error: { code: 'pane_not_found', message: `herdr pane ${pane} refused the start` } };
    }
    return answer(request);
  };
}

function methodOrder(fake: FakeHerdr, wanted: string[]): string[] {
  return fake.requests.map((request) => harnessStart(request) ? 'start' : request.method).filter((method) => wanted.includes(method));
}

/** A codex somebody opens beside the root pane of whatever tab or workspace the restart makes next. */
function besideTheNewPane(rig: Rig, method: 'tab.create' | 'workspace.create', tab: 'same tab' | 'another tab'): () => string {
  let beside = '';
  const answer = rig.world.answer.bind(rig.world);
  rig.world.answer = (request) => {
    const result = answer(request);
    const made = request.method === method ? (result as { root_pane?: { pane_id: string } }).root_pane?.pane_id : undefined;
    const root = made ? rig.world.panes.get(made) : undefined;
    if (root) {
      beside = `${root.workspace_id}:p90`;
      rig.world.add({ pane_id: beside, tab_id: tab === 'same tab' ? root.tab_id : `${root.workspace_id}:t90`, workspace_id: root.workspace_id, agent: 'codex', name: 'beside', agent_status: 'working' });
    }
    return result;
  };
  return () => beside;
}

test('a restart whose new tab comes with no pane named closes nothing, and its error names the tab that stays open', async (t) => {
  isolate(t, 'bellwether-restart-');
  const rig = await herdr(t);
  const id = parent('restart-paneless');
  upsertChild(id, worker());
  liveWorkerAt(rig.world, { screen: PERMISSION_DIMMED });
  const answer = rig.world.answer.bind(rig.world);
  let tab = '';
  rig.world.answer = (request) => {
    const reply = answer(request) as { tab?: { tab_id: string }; root_pane?: unknown };
    if (request.method === 'tab.create') {
      tab = reply.tab?.tab_id ?? '';
      delete reply.root_pane;
    }
    return reply;
  };
  const error = await context(id, rig).tool('agent_restart', { target: 'worker' }).then(() => '', (fault: Error) => fault.message);
  assert.ok(tab, 'the restart opened a tab');
  assert.ok(error.includes(`herdr created no pane for the restarted tab. Tab ${tab} stays open`), error);
  assert.doesNotMatch(error, /did not open|nothing changed/, 'a tab did open');
  assert.deepEqual(rig.fake.requests.filter((request) => request.method.endsWith('.close')).map((request) => [request.method, request.params]), []);
});

/** herdr refuses every pane.close, and what the restart opened is in the answer. */
function refusePaneClose(rig: Rig): () => string {
  const answer = rig.world.answer.bind(rig.world);
  let opened = '';
  rig.world.answer = (request) => {
    if (request.method === 'pane.close') return { error: { code: 'busy', message: 'refused the close' } };
    const reply = answer(request);
    if (request.method === 'tab.create') opened = (reply as { root_pane?: { pane_id: string } }).root_pane?.pane_id ?? '';
    return reply;
  };
  return () => opened;
}

/** What happened to the pane a restart opened before its start failed, and what the error must say about it. */
const LEFT_BY_UNDO: { what: string; answer: (rig: Rig, request: RecordedRequest, next: () => unknown, seen: { opened: string; now: string }) => unknown; says: (seen: { opened: string; now: string }) => string }[] = [
  {
    what: 'somebody moved to another tab',
    answer: (rig, request, next, seen) => {
      const reply = next();
      const pane = request.method === 'tab.create' ? rig.world.panes.get(seen.opened) : undefined;
      if (pane) pane.tab_id = 'w1:t90';
      return reply;
    },
    says: ({ opened }) => `Pane ${opened} is no longer in tab w1:t10, which this start opened. Bellwether left it open, now pane ${opened} in tab w1:t90, and something may still run in it`,
  },
  {
    what: 'somebody moved to another workspace, under a new id',
    answer: (rig, request, next, seen) => {
      // herdr still resolves the id the pane had before the move, to read it and to close it.
      if (seen.now !== seen.opened && request.params['pane_id'] === seen.opened) request.params['pane_id'] = seen.now;
      const reply = next();
      const pane = request.method === 'tab.create' ? rig.world.panes.get(seen.opened) : undefined;
      if (pane) {
        rig.world.panes.delete(seen.opened);
        seen.now = 'w2:p1';
        rig.world.add({ ...pane, pane_id: seen.now, tab_id: 'w2:t1', workspace_id: 'w2' });
      }
      return reply;
    },
    says: ({ opened }) => `Pane ${opened} is no longer in tab w1:t10, which this start opened. Bellwether left it open, now pane w2:p1 in tab w2:t1, and something may still run in it`,
  },
  {
    what: 'herdr named with no tab',
    answer: (_rig, request, next) => {
      const reply = next() as { tab?: unknown };
      if (request.method === 'tab.create') delete reply.tab;
      return reply;
    },
    says: ({ opened }) => `herdr named no tab for pane ${opened}, so Bellwether left it open, and something may still run in it`,
  },
  {
    what: 'herdr cannot look up',
    answer: (_rig, request, next, seen) => (request.method === 'pane.get' && request.params['pane_id'] === seen.opened ? { error: { code: 'busy', message: 'refused the look' } } : next()),
    says: ({ opened }) => `herdr did not say where pane ${opened} is, so Bellwether left it open, and something may still run in it: herdr refused the look`,
  },
];

/** Restart a worker whose new pane ran into one of LEFT_BY_UNDO and whose harness then refused to start. */
async function failedRestart(t: test.TestContext, left: (typeof LEFT_BY_UNDO)[number]): Promise<{ rig: Rig; error: string; seen: { opened: string; now: string } }> {
  isolate(t, 'bellwether-restart-');
  const rig = await herdr(t);
  const id = parent('restart-left-pane');
  upsertChild(id, worker());
  liveWorkerAt(rig.world, { screen: PERMISSION_DIMMED });
  refuseStarts(rig);
  const seen = { opened: '', now: '' };
  const answer = rig.world.answer.bind(rig.world);
  rig.world.answer = (request) =>
    left.answer(
      rig,
      request,
      () => {
        const reply = answer(request);
        if (request.method === 'tab.create') seen.opened = seen.now = (reply as { root_pane?: { pane_id: string } }).root_pane?.pane_id ?? '';
        return reply;
      },
      seen,
    );
  const error = await context(id, rig).tool('agent_restart', { target: 'worker' }).then(() => '', (fault: Error) => fault.message);
  assert.ok(seen.opened, 'the restart opened a tab');
  assert.match(error, /worker did not come back: .*refused the start/);
  return { rig, error, seen };
}

for (const left of LEFT_BY_UNDO) {
  test(`a restart whose start fails leaves open a pane that ${left.what}`, async (t) => {
    const { rig, seen } = await failedRestart(t, left);
    assert.ok(rig.world.panes.has(seen.now), `the undo closed pane ${seen.now}: ${JSON.stringify(rig.fake.requests.filter((request) => request.method.endsWith('.close')).map((request) => [request.method, request.params]))}`);
  });

  test(`a restart whose start fails says that it left open a pane that ${left.what}`, async (t) => {
    const { error, seen } = await failedRestart(t, left);
    assert.ok(error.includes(left.says(seen)), error);
  });
}

test('a restart whose start fails looks for its new pane once more when the first look fails, and closes it', async (t) => {
  let looks = 0;
  const { rig, error, seen } = await failedRestart(t, {
    what: 'herdr could not look up the first time',
    answer: (_rig, request, next, { opened }) => (request.method === 'pane.get' && request.params['pane_id'] === opened && (looks += 1) === 1 ? { error: { code: 'busy', message: 'refused the look' } } : next()),
    says: () => '',
  });
  assert.equal(looks, 2);
  assert.equal(rig.world.panes.has(seen.opened), false, 'the undo closed the pane it opened');
  assert.doesNotMatch(error, /left it open/);
});

test('a restart whose undo cannot look up its new pane asks twice and no more, and asks once for a pane that is gone', async (t) => {
  for (const [code, message, looks] of [['busy', 'refused the look', 2], ['pane_not_found', 'no such pane', 1]] as const) {
    let asked = 0;
    const { rig, error } = await failedRestart(t, {
      what: message,
      answer: (_rig, request, next, { opened }) => {
        if (request.method !== 'pane.get' || request.params['pane_id'] !== opened) return next();
        asked += 1;
        return { error: { code, message } };
      },
      says: () => '',
    });
    assert.equal(asked, looks, message);
    assert.equal(error.includes('left it open'), code === 'busy', error);
    assert.deepEqual(rig.fake.requests.filter((request) => request.method === 'pane.close'), []);
  }
});

test('a restart whose undo cannot close its new pane names it, in the error and on the record', async (t) => {
  isolate(t, 'bellwether-restart-');
  const rig = await herdr(t);
  const id = parent('restart-stuck-undo');
  upsertChild(id, worker());
  liveWorkerAt(rig.world, { screen: PERMISSION_DIMMED });
  refuseStarts(rig);
  const opened = refusePaneClose(rig);
  const error = await context(id, rig).tool('agent_restart', { target: 'worker' }).then(() => '', (fault: Error) => fault.message);
  const left = `Closing pane ${opened()} failed, so it may still be open and something may still run in it: `;
  assert.ok(opened() && error.includes(left), error);
  assert.ok(children(id)[0]?.restartFailed?.error.includes(left), children(id)[0]?.restartFailed?.error);
});

test('a restart that keeps the old tab names a new pane its undo could not close', async (t) => {
  isolate(t, 'bellwether-restart-');
  const rig = await herdr(t);
  const id = parent('restart-stuck-close');
  upsertChild(id, worker());
  liveWorkerAt(rig.world, { screen: PERMISSION_DIMMED });
  const opened = refusePaneClose(rig);
  const answer = rig.world.answer.bind(rig.world);
  rig.world.answer = (request) => (request.method === 'tab.close' ? { error: { code: 'busy', message: 'refused the tab' } } : answer(request));
  const error = await context(id, rig).tool('agent_restart', { target: 'worker' }).then(() => '', (fault: Error) => fault.message);
  assert.ok(opened() && error.includes(`Closing pane ${opened()} failed, so it may still be open and something may still run in it: `), error);
  assert.doesNotMatch(error, /nothing else changed/, 'the new pane may still be open');
});

test('a session restart that cannot close the old pane, nor then the new one, names the new one', async (t) => {
  isolate(t, 'bellwether-restart-');
  const rig = await closingHerdr(t, 'w74');
  const id = parent('two-panes-session', { paneId: 'w74:p1', workspaceId: 'w74' });
  rig.world.add({ pane_id: 'w74:p1', tab_id: 'w74:t1', workspace_id: 'w74', agent: 'claude', name: 'lead', label: 'lead', agent_status: 'working', agent_session: { agent: 'claude', kind: 'id', source: 'herdr:claude', value: 'two-panes-session' } });
  const opened = refusePaneClose(rig);
  const { tool, jobs } = context(id, rig);
  await tool('agent_restart', {}, { paneId: 'w74:p1' });
  await rig.fake.waitFor('events.subscribe');
  setStatus(rig, 'w74:p1', 'idle');
  await jobs.get(`parent:${id}`);
  const told = JSON.stringify([readParent(id), restartLog()]);
  assert.ok(opened() && told.includes(`Closing pane ${opened()} failed, so it may still be open and something may still run in it: `), told);
  assert.doesNotMatch(told, /nothing else changed/);
});

test('a session restart whose undo cannot close its new pane names it on the record', async (t) => {
  isolate(t, 'bellwether-restart-');
  const rig = await closingHerdr(t, 'w74');
  const id = parent('stuck-session', { paneId: 'w74:p1', workspaceId: 'w74' });
  rig.world.add({ pane_id: 'w74:p1', tab_id: 'w74:t1', workspace_id: 'w74', agent: 'claude', name: 'lead', label: 'lead', agent_status: 'working', agent_session: { agent: 'claude', kind: 'id', source: 'herdr:claude', value: 'stuck-session' } });
  refuseStarts(rig);
  const answer = rig.world.answer.bind(rig.world);
  let opened = '';
  rig.world.answer = (request) => {
    if (request.method === 'pane.close' && request.params['pane_id'] === opened) return { error: { code: 'busy', message: 'refused the close' } };
    const reply = answer(request);
    if (request.method === 'tab.create') opened = (reply as { root_pane?: { pane_id: string } }).root_pane?.pane_id ?? '';
    return reply;
  };
  const { tool, jobs } = context(id, rig);
  await tool('agent_restart', {}, { paneId: 'w74:p1' });
  await rig.fake.waitFor('events.subscribe');
  setStatus(rig, 'w74:p1', 'idle');
  await jobs.get(`parent:${id}`);
  const error = readParent(id)?.restartFailed?.error ?? '';
  assert.ok(opened && error.includes(`Closing pane ${opened} failed, so it may still be open and something may still run in it: `), error);
});

test('a restart whose start fails leaves an agent somebody opened in its new tab', async (t) => {
  isolate(t, 'bellwether-restart-');
  const rig = await herdr(t);
  const id = parent('restart-undo-tab');
  upsertChild(id, worker());
  // The dialog keeps the harness from quitting, so the restart opens a tab.
  liveWorkerAt(rig.world, { screen: PERMISSION_DIMMED });
  refuseStarts(rig);
  const beside = besideTheNewPane(rig, 'tab.create', 'same tab');
  await assert.rejects(context(id, rig).tool('agent_restart', { target: 'worker' }), /worker did not come back: .*refused the start/);
  assert.ok(beside(), 'the restart opened a tab');
  assert.equal(rig.world.panes.get(beside())?.agent, 'codex', 'the undo ended the agent beside the pane it opened');
});

test('a restart whose start fails leaves an agent somebody opened in the workspace it made', async (t) => {
  isolate(t, 'bellwether-restart-');
  const rig = await closingHerdr(t, 'w1');
  rig.world.add({ pane_id: 'w1:p1', tab_id: 'w1:t1', agent: 'claude', name: 'lead', agent_status: 'idle' });
  const id = parent('restart-undo-workspace');
  // herdr closed w5 with the child's pane, so the restart makes a workspace.
  upsertChild(id, worker({ paneId: 'w5:p1', tabId: 'w5:t1', workspaceId: 'w5', workspaceLabel: 'big-job', ownsWorkspace: true }));
  refuseStarts(rig);
  const beside = besideTheNewPane(rig, 'workspace.create', 'another tab');
  await assert.rejects(context(id, rig).tool('agent_restart', { target: 'worker' }), /worker did not come back: .*refused the start/);
  assert.ok(beside(), 'the restart made a workspace');
  assert.equal(rig.world.panes.get(beside())?.agent, 'codex', 'the undo ended the agent in another tab of the workspace');
});

test('a session alone in its workspace restarts itself, and the new tab opens in that workspace before the old pane closes', async (t) => {
  isolate(t, 'bellwether-restart-');
  const rig = await closingHerdr(t, 'w74');
  const id = parent('alone-session', { paneId: 'w74:p1', workspaceId: 'w74' });
  rig.world.add({ pane_id: 'w74:p1', tab_id: 'w74:t1', workspace_id: 'w74', agent: 'claude', name: 'lead', label: 'lead', agent_status: 'working', agent_session: { agent: 'claude', kind: 'id', source: 'herdr:claude', value: 'alone-session' } });
  const { tool, jobs, service } = context(id, rig);
  byeOnClose(rig, service, { method: 'pane.close', id: 'w74:p1' });

  await tool('agent_restart', {}, { paneId: 'w74:p1' });
  await rig.fake.waitFor('events.subscribe');
  setStatus(rig, 'w74:p1', 'idle');
  await jobs.get(`parent:${id}`);

  assert.deepEqual(methodOrder(rig.fake, ['tab.create', 'workspace.create', 'pane.close', 'start']), ['tab.create', 'pane.close', 'start'], 'the new tab opens first, and the harness starts only once the old pane is closed');
  assert.equal(calls(rig.fake, 'tab.create')[0]?.params['workspace_id'], 'w74');
  const record = readParent(id);
  assert.ok(record?.paneId?.startsWith('w74:'), `the session came back in its workspace: ${record?.paneId}`);
  assert.equal(record?.restartFailed, undefined);
  assert.equal(rig.world.panes.get(record?.paneId ?? '')?.agent_session?.value, 'alone-session');
  assert.equal(restartLog().at(-1)?.['outcome'], 'restarted');
});

test('a restart whose workspace disappears under it opens a new workspace carrying the old label', async (t) => {
  isolate(t, 'bellwether-restart-');
  const rig = await closingHerdr(t, 'w74');
  saveParent(emptyParent('claude-code', 'ops-session', opsFolder(), { workspaceId: 'w74', host: hostName(), paneId: 'w74:p1' }));
  rig.world.add({ pane_id: 'w74:p1', tab_id: 'w74:t1', workspace_id: 'w74', agent: 'claude', name: 'ops', label: 'ops', agent_status: 'idle', agent_session: { agent: 'claude', kind: 'id', source: 'herdr:claude', value: 'ops-session' } });
  // herdr lists w74 as "ops", then the workspace goes before the tab opens in it.
  const answer = rig.world.answer.bind(rig.world);
  rig.world.answer = (request) => {
    if (request.method === 'workspace.list') return { type: 'workspace_list', workspaces: [{ workspace_id: 'w74', label: 'ops', tab_count: 1 }] };
    if (request.method === 'tab.create' && request.params['workspace_id'] === 'w74') return { error: { code: 'workspace_not_found', message: 'herdr workspace w74 not found' } };
    return answer(request);
  };

  const text = await context(parent('restart-caller'), rig).tool('agent_restart', { target: 'ops-session' });
  assert.match(text, /Restarted ops/);
  assert.equal(calls(rig.fake, 'workspace.create')[0]?.params['label'], 'ops', 'the new workspace carries the old label');
  const record = listParentsBySession('ops-session');
  assert.ok(record?.paneId && !record.paneId.startsWith('w74:'), `the session came back somewhere: ${record?.paneId}`);
  assert.equal(record?.workspaceId, record?.paneId?.split(':')[0]);
  assert.equal(rig.world.panes.get(record?.paneId ?? '')?.agent_session?.value, 'ops-session');
});

test('a child restart that fails to start leaves an event for its parent, a line on its record and a doctor line', async (t) => {
  isolate(t, 'bellwether-restart-');
  const rig = await herdr(t);
  const id = parent('restart-fails');
  const now = new Date().toISOString();
  upsertChild(id, worker({ startedAt: now, statusChangedAt: now, lastBusyAt: now }));
  liveWorker(rig.world);
  refuseStarts(rig);
  const entries: OutboxEntry[] = [];
  const watching = new Watcher({ client: rig.client, parentId: id, onEntries: (fresh) => entries.push(...fresh), tickMs: 50, screenPollMs: 0 });
  watching.start();
  t.after(() => watching.stop());

  await assert.rejects(context(id, rig).tool('agent_restart', { target: 'worker' }), /worker did not come back: .*Pane w1:p3 is open as it was, so bring it back/);
  const child = children(id)[0];
  assert.equal(child?.restartFailed?.oldPane, 'w1:p3');
  assert.match(child?.restartFailed?.error ?? '', /refused the start/);
  assert.match(child?.restartFailed?.reopen ?? '', /agent_spawn and resume sess-1/);

  const event = await until('the parent\'s event', () => entries.find((entry) => entry.childId === 'child-worker' && entry.event === 'exited'));
  assert.equal(event.event, 'exited');
  assert.match(event.text, /worker \(child child-worker\) did not come back from a restart/);
  assert.match(event.text, /Pane w1:p3 is open with no harness in it/);
  assert.equal(children(id)[0]?.restartFailed?.told, true, 'the parent hears of it once');

  const lines = restartFailureLines(listParents());
  assert.equal(lines.length, 1);
  assert.match(lines[0] ?? '', /^fail +restart: worker \(child child-worker of /);
  assert.match(lines[0] ?? '', /last pane w1:p3/);
  assert.match(lines[0] ?? '', /refused the start/);
});

test('the event about a failed restart whose new pane may still be open names that pane, and never says that the child is gone', async (t) => {
  isolate(t, 'bellwether-restart-');
  const rig = await herdr(t);
  const id = parent('restart-event-open');
  const now = new Date().toISOString();
  upsertChild(id, worker({ startedAt: now, statusChangedAt: now, lastBusyAt: now }));
  // The old pane closes with its harness, so the event speaks of a closed pane while the new one may still run the session.
  liveWorkerAt(rig.world, { screen: CLAUDE_EMPTY, quitLeaves: 'close' });
  refuseStarts(rig);
  const opened = refusePaneClose(rig);
  // Nor does a close of the whole tab go through, so the pane stays whichever close the undo asks for.
  const answer = rig.world.answer.bind(rig.world);
  rig.world.answer = (request) => (request.method === 'tab.close' ? { error: { code: 'busy', message: 'refused the tab close' } } : answer(request));
  const entries: OutboxEntry[] = [];
  const watching = new Watcher({ client: rig.client, parentId: id, onEntries: (fresh) => entries.push(...fresh), tickMs: 50, screenPollMs: 0 });
  watching.start();
  t.after(() => watching.stop());

  await assert.rejects(context(id, rig).tool('agent_restart', { target: 'worker' }), /worker did not come back/);
  const { text } = await until('the parent\'s event', () => entries.find((entry) => entry.childId === 'child-worker' && entry.event === 'exited'));
  assert.ok(opened() && rig.world.panes.has(opened()), 'the new pane is still open');
  assert.doesNotMatch(text, /is gone/, 'the session may still run in the new pane');
  assert.ok(text.includes(`Closing pane ${opened()} failed, so it may still be open and something may still run in it: `), text);
  assert.match(text, /\. Look at that pane before you start the session again\. Its old pane w1:p3 is closed; bring it back with agent_spawn and resume sess-1\.$/);
});

// A restart whose harness left its pane and that then got no new tab. The event says what the record's `pane` field says, and the field says what became of the pane.
for (const row of [
  { left: 'program', pane: 'open', says: /refused the tab\. Pane w1:p3 is open with no harness in it; bring it back/ },
  { left: 'close', pane: 'closed', says: /refused the tab\. Its \w+ pane w1:p3 is closed/ },
] as const) {
  test(`the event about a restart that got no new tab says that the old pane is ${row.pane} when it is`, async (t) => {
    isolate(t, 'bellwether-restart-');
    const rig = await herdr(t);
    const id = parent(`restart-no-tab-${row.pane}`);
    const now = new Date().toISOString();
    upsertChild(id, worker({ startedAt: now, statusChangedAt: now, lastBusyAt: now }));
    liveWorkerAt(rig.world, { screen: CLAUDE_EMPTY, quitLeaves: row.left });
    const answer = rig.world.answer.bind(rig.world);
    rig.world.answer = (request) => (request.method === 'tab.create' ? { error: { code: 'busy', message: 'refused the tab' } } : answer(request));
    const entries: OutboxEntry[] = [];
    const watching = new Watcher({ client: rig.client, parentId: id, onEntries: (fresh) => entries.push(...fresh), tickMs: 50, screenPollMs: 0 });
    watching.start();
    t.after(() => watching.stop());

    await assert.rejects(context(id, rig).tool('agent_restart', { target: 'worker' }), /worker left pane w1:p3 and /);
    const { text } = await until('the parent\'s event', () => entries.find((entry) => entry.childId === 'child-worker' && entry.event === 'exited'));
    assert.equal(rig.world.panes.has('w1:p3'), row.pane === 'open', 'what herdr shows');
    assert.match(text, row.says);
    assert.equal(children(id)[0]?.restartFailed?.pane, row.pane, 'the record says the same');
  });
}

test('the event about a failed restart leaves the old pane out when nobody saw what became of it', () => {
  // The daemon on another machine stopped in the middle of the restart, so the record has no `pane` value.
  const text = restartFailureText({ id: 'child-worker', name: 'worker' }, { at: '2026-12-24T00:00:00.000Z', oldPane: 'w1:p3', session: 'sess-1', error: 'the daemon there stopped', reopen: 'agent_spawn and resume sess-1' });
  assert.doesNotMatch(text, /is closed/, 'nobody saw the old pane close');
  assert.ok(text.endsWith(': the daemon there stopped. Bring it back with agent_spawn and resume sess-1.'), text);
});

test('a failed start after a pane that went to another program says the pane still stands', async (t) => {
  isolate(t, 'bellwether-restart-');
  const rig = await herdr(t);
  const id = parent('restart-fails-standing');
  const now = new Date().toISOString();
  upsertChild(id, worker({ startedAt: now, statusChangedAt: now, lastBusyAt: now }));
  // The harness leaves, and its shell hands the pane to another program, so
  // Bellwether opens a new tab and leaves that pane as it found it.
  liveWorkerAt(rig.world, { screen: CLAUDE_EMPTY, quitLeaves: 'program' });
  refuseStarts(rig);

  await assert.rejects(
    context(id, rig).tool('agent_restart', { target: 'worker' }),
    /worker did not come back: .*Pane w1:p3 is open with another program in the foreground and no harness in it, so bring it back/,
  );
  assert.equal(rig.world.panes.has('w1:p3'), true, 'the pane the person can see is still there');
  assert.equal(children(id)[0]?.restartFailed?.oldPane, 'w1:p3');
  // A failed act releases the mark too, so the watcher goes on watching the child.
  assert.equal(children(id)[0]?.closing, undefined, 'a failed start clears the closing mark');
});

test('a session restart that fails to start leaves a line on its record and a doctor line naming its last pane', async (t) => {
  isolate(t, 'bellwether-restart-');
  const rig = await closingHerdr(t, 'w74');
  const id = parent('lost-session', { paneId: 'w74:p1', workspaceId: 'w74' });
  rig.world.add({ pane_id: 'w74:p1', tab_id: 'w74:t1', workspace_id: 'w74', agent: 'claude', name: 'lead', label: 'lead', agent_status: 'working', agent_session: { agent: 'claude', kind: 'id', source: 'herdr:claude', value: 'lost-session' } });
  refuseStarts(rig);
  const { tool, jobs } = context(id, rig);

  await tool('agent_restart', {}, { paneId: 'w74:p1' });
  await rig.fake.waitFor('events.subscribe');
  setStatus(rig, 'w74:p1', 'idle');
  await jobs.get(`parent:${id}`);

  const failed = readParent(id)?.restartFailed;
  assert.equal(failed?.oldPane, 'w74:p1');
  assert.equal(failed?.workspaceId, 'w74');
  assert.match(failed?.reopen ?? '', /claude .*--resume lost-session/);
  const lines = restartFailureLines(listParents());
  assert.equal(lines.length, 1);
  assert.match(lines[0] ?? '', new RegExp(`^fail +restart: session ${id} \\(claude-code, last pane w74:p1 in workspace w74\\) did not come back`));
  assert.ok((lines[0] ?? '').includes(`Bring it back with \x60bellwether resume ${id}\x60, or by hand with \x60claude`), lines[0]);
  assert.ok((lines[0] ?? '').includes(`--resume lost-session\x60 in ${workspaceFolder()}.`), lines[0]);
  assert.equal(restartLog().at(-1)?.['outcome'], 'failed');
});

test('a child in a workspace Bellwether made for it, whose workspace herdr has already closed, restarts in a new one under the same label', async (t) => {
  isolate(t, 'bellwether-restart-');
  const rig = await closingHerdr(t, 'w1');
  rig.world.add({ pane_id: 'w1:p1', tab_id: 'w1:t1', agent: 'claude', name: 'lead', agent_status: 'idle' });
  const id = parent('restart-gone-workspace');
  // The child's pane is gone, and herdr closed w5 with it.
  upsertChild(id, worker({ paneId: 'w5:p1', tabId: 'w5:t1', workspaceId: 'w5', workspaceLabel: 'big-job', ownsWorkspace: true }));

  await context(id, rig).tool('agent_restart', { target: 'worker' });
  assert.equal(calls(rig.fake, 'workspace.create')[0]?.params['label'], 'big-job');
  const child = children(id)[0];
  assert.ok(child?.workspaceId && child.workspaceId !== 'w5');
  assert.equal(child.ownsWorkspace, true);
});

// Issue #211, item 3: herdr closed the old tab and then answered an error. The
// restart reads herdr's pane list to learn what the close did, and goes on.
test('a restart whose tab.close answers an error after herdr closed the tab goes on, and leaves the child running', async (t) => {
  isolate(t, 'bellwether-restart-');
  const rig = await herdr(t);
  const id = parent('close-answers-error');
  upsertChild(id, worker());
  liveWorker(rig.world);
  const answer = rig.world.answer.bind(rig.world);
  rig.world.answer = (request) => {
    if (request.method === 'tab.close' && request.params['tab_id'] === 'w1:t3') {
      answer(request);
      return { error: { code: 'timeout', message: 'tab.close timed out after 5000ms' } };
    }
    return answer(request);
  };

  const reply = await context(id, rig).tool('agent_restart', { target: 'worker' });
  const child = children(id)[0];
  assert.ok(child?.paneId && child.paneId !== 'w1:p3', `the record names the new pane, not ${child?.paneId}`);
  assert.equal(rig.world.panes.get(child.paneId)?.agent_session?.value, 'sess-1', `the session runs in ${child.paneId}; reply: ${reply}`);
  assert.equal(child.restartFailed, undefined);
  assert.equal(child.closing, undefined);
  assert.equal(restartLog().at(-1)?.['outcome'], 'restarted');
  assert.equal(restartLog().at(-1)?.['closeError'], 'herdr tab.close timed out after 5000ms');
});

// The guard on the same path: a close that answers an error and left the tab
// open changed nothing, and the reply may say so.
test('a restart whose tab.close answers an error with the tab still open closes the new tab and leaves the child where it was', async (t) => {
  isolate(t, 'bellwether-restart-');
  const rig = await herdr(t);
  const id = parent('close-refused');
  upsertChild(id, worker());
  liveWorker(rig.world);
  const answer = rig.world.answer.bind(rig.world);
  rig.world.answer = (request) => (request.method === 'tab.close' && request.params['tab_id'] === 'w1:t3' ? { error: { code: 'busy', message: 'refused the close' } } : answer(request));

  await assert.rejects(context(id, rig).tool('agent_restart', { target: 'worker' }), /closing worker's tab w1:t3 failed, and herdr still lists pane w1:p3, so the restart stopped and nothing else changed: herdr refused the close/);
  const child = children(id)[0];
  assert.equal(child?.paneId, 'w1:p3');
  assert.equal(child?.tabId, 'w1:t3');
  assert.equal(child?.closing, undefined);
  assert.deepEqual([...rig.world.panes.keys()], ['w1:p3']);
});

// Issue #211, item 4, first shape: a daemon that stops while tab.close is in
// flight leaves the record on disk as it stood. It must name a pane.
test('while tab.close is in flight the record names the old pane, marked as closing', async (t) => {
  isolate(t, 'bellwether-restart-');
  const rig = await herdr(t);
  const id = parent('close-window');
  upsertChild(id, worker());
  liveWorker(rig.world);
  let during: ChildRecord | undefined;
  const answer = rig.world.answer.bind(rig.world);
  rig.world.answer = (request) => {
    if (request.method === 'tab.close' && request.params['tab_id'] === 'w1:t3') during = children(id)[0];
    return answer(request);
  };

  await context(id, rig).tool('agent_restart', { target: 'worker' });
  assert.ok(during, 'tab.close reached herdr');
  assert.equal(during.paneId, 'w1:p3', `while tab.close was in flight the record named ${JSON.stringify(during.paneId)}`);
  assert.equal(during.tabId, 'w1:t3');
  assert.equal(during.closing?.pane, 'w1:p3');
  assert.equal(children(id)[0]?.closing, undefined);
});

// The same close on a parent session's pane: herdr closed it and answered an error.
test('a session restart whose pane.close answers an error after herdr closed the pane goes on in the new pane', async (t) => {
  isolate(t, 'bellwether-restart-');
  const rig = await herdr(t);
  saveParent(emptyParent('claude-code', 'ops-session', opsFolder(), { workspaceId: 'w1', host: hostName(), paneId: 'w1:p7' }));
  rig.world.add({ pane_id: 'w1:p7', tab_id: 'w1:t7', agent: 'claude', name: 'ops', agent_status: 'idle', agent_session: { agent: 'claude', kind: 'id', source: 'herdr:claude', value: 'ops-session' }, cwd: opsFolder() });
  const answer = rig.world.answer.bind(rig.world);
  rig.world.answer = (request) => {
    if (request.method === 'pane.close' && request.params['pane_id'] === 'w1:p7') {
      answer(request);
      return { error: { code: 'timeout', message: 'pane.close timed out after 5000ms' } };
    }
    return answer(request);
  };

  const text = await context(parent('restart-caller'), rig).tool('agent_restart', { target: 'ops-session' });
  assert.match(text, /Restarted ops: closed pane w1:p7, started claude in pane w1:p\d+/);
  const newPane = readParent(registryId('claude-code', 'ops-session'))?.paneId;
  assert.ok(newPane && newPane !== 'w1:p7');
  assert.equal(rig.world.panes.get(newPane)?.agent_session?.value, 'ops-session');
  assert.equal(restartLog().at(-1)?.['closeError'], 'herdr pane.close timed out after 5000ms');
});

/**
 * A transcript line that starts a background task, as Claude Code writes it
 * into the session's own file: the tool result names the task id.
 */
function backgroundStarted(id: string): string {
  return JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', content: `Command running in background with ID: ${id}. Output is being written to: /tmp/claude-1000/example/tasks/${id}.output.` }] } });
}

/** A transcript line that starts a background agent, which runs inside the harness and leaves no process. */
function backgroundAgentStarted(id: string): string {
  return JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', content: `Async agent launched successfully.\nagentId: ${id} (internal ID - do not mention to user.)` }] } });
}

/** The transcript of a session that started each agent in the background, and heard the ones named as done. */
function transcriptWithAgents(running: string[], finished: string[] = []): string {
  const file = path.join(bellwetherHome(), `transcript-agents-${running.join('-') || 'none'}.jsonl`);
  fs.writeFileSync(file, [...finished.map(backgroundFinished), ...running.map(backgroundAgentStarted)].join('\n'));
  return file;
}

/** A transcript line that reports a background task finished, which is the notification Claude Code queues. */
function backgroundFinished(id: string): string {
  return JSON.stringify({ type: 'user', message: { role: 'user', content: `<task-notification>\n<task-id>${id}</task-id>\n<tool-use-id>toolu_example</tool-use-id>\n<status>completed</status>\n<summary>Background command "example" completed (exit code 0)</summary>\n</task-notification>` } });
}

/** The transcript of a session that started each id in the background, and finished the ones named as done. */
function transcriptWith(running: string[], finished: string[] = []): string {
  const file = path.join(bellwetherHome(), `transcript-${running.join('-') || 'none'}.jsonl`);
  fs.writeFileSync(file, [...finished.map(backgroundFinished), ...running.map(backgroundStarted)].join('\n'));
  return file;
}

test('a restart whose session reports background work is refused before any key goes out (issue #573)', async (t) => {
  isolate(t, 'bellwether-restart-');
  const rig = await herdr(t);
  const id = parent('restart-background-reported');
  // One task finished and two still running, so the count comes from what the
  // session reports rather than from anything the restart assumes. They are
  // background agents, which run inside the harness: a shell task is checked
  // against the process tree first, and a fake pane has no process to find.
  upsertChild(id, worker({ origin: 'adopt', transcript: transcriptWithAgents(['agent_x2', 'agent_x3'], ['agent_x1']) }));
  liveWorkerAt(rig.world, { screen: CLAUDE_EMPTY, quitAsks: { tasks: 2 } });
  const { tool } = context(id, rig);

  await assert.rejects(tool('agent_restart', { target: 'worker' }), /worker has 2 background tasks still running, and quitting it would stop that work\. Stop them in the session first, then restart it\./);

  assert.equal(calls(rig.fake, 'agent.send_keys').length, 0, 'no quit key went out');
  const pane = rig.world.panes.get('w1:p3');
  assert.equal(pane?.agent, 'claude', 'the harness still runs where it was');
  assert.equal(pane?.screen, CLAUDE_EMPTY, 'and its screen is unchanged');
  assert.equal(pane?.detached, undefined, 'nothing was detached');
  assert.deepEqual(calls(rig.fake, 'tab.create'), [], 'no tab was opened');
  assert.deepEqual(calls(rig.fake, 'tab.close'), [], 'nothing was closed');
  assert.equal(children(id)[0]?.paneId, 'w1:p3', 'the record still names the pane');
  assert.equal(children(id)[0]?.restartRequestedAt, undefined, 'nothing was taken as a restart');
});

test('a shell task whose process is gone no longer refuses the restart it left behind (issue #573)', async (t) => {
  isolate(t, 'bellwether-restart-');
  const rig = await herdr(t);
  const id = parent('restart-stale-markers');
  // Two shell tasks started and never reported finished, as a killed task
  // leaves them: no process in the pane's tree carries either. The transcript
  // alone used to refuse this restart forever.
  upsertChild(id, worker({ origin: 'adopt', transcript: transcriptWith(['bash_x1', 'bash_x2']) }));
  liveWorkerAt(rig.world, { screen: CLAUDE_EMPTY });

  const text = await context(id, rig).tool('agent_restart', { target: 'worker' });
  assert.match(text, /Restarted worker/, text);
  assert.ok(calls(rig.fake, 'agent.send_keys').length > 0, 'the quit keys went out');
  assert.equal(rig.world.panes.get('w1:p3')?.agent_session?.value, 'sess-1', 'the session came back in its pane');
});

test("a status line running at the restart doesn't keep a dead shell task alive, and a live task still refuses", async (t) => {
  isolate(t, 'bellwether-restart-');
  const rig = await herdr(t);
  const id = parent('restart-status-line');
  const record = worker({ origin: 'adopt', transcript: transcriptWith(['bash_x1']) });
  upsertChild(id, record);
  liveWorkerAt(rig.world, { screen: CLAUDE_EMPTY });
  let pane: { shell_pid: number; foreground_process_group_id: number } | undefined;
  const answer = rig.world.answer.bind(rig.world);
  rig.world.answer = (request) => (request.method === 'pane.process_info' && pane ? { type: 'pane_process_info', process_info: pane } : answer(request));
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-tree-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  pane = (await claudeTree(t, root, record.id, [{ name: 'job', as: 'background-task', command: 'sleep 300' }])).pane;
  await assert.rejects(context(id, rig).tool('agent_restart', { target: 'worker' }), /worker has 1 background task still running/);
  process.kill(-pane.shell_pid, 'SIGKILL');

  const footer = await claudeTree(t, fs.mkdtempSync(path.join(root, 'second-')), record.id, [{ name: 'footer', as: 'status-line', command: 'sleep 302' }]);
  pane = footer.pane;
  // The quit keys end the harness, so its shell has the foreground from then on.
  const keys = rig.world.answer;
  rig.world.answer = (request) => {
    if (request.method === 'agent.send_keys') pane = undefined;
    return keys(request);
  };
  assert.match(await context(id, rig).tool('agent_restart', { target: 'worker' }), /Restarted worker/);
});

test('a background-work question that arrives anyway is answered Stay, and the restart refuses with the count (issue #573)', async (t) => {
  isolate(t, 'bellwether-restart-');
  const rig = await herdr(t);
  const id = parent('restart-background-question');
  // Nothing in the session's report named the work, so only the question itself says.
  // The call names a channel, as the one that met this in the field did.
  upsertChild(id, worker({ origin: 'adopt' }));
  liveWorkerAt(rig.world, { screen: CLAUDE_EMPTY, quitAsks: { tasks: 3 } });
  const { tool } = context(id, rig);

  const started = Date.now();
  await assert.rejects(tool('agent_restart', { target: 'worker', add_channels: ['plugin:example-inbox@example-plugins'] }), /worker has 3 background tasks still running, and quitting it would stop that work\. Stop them in the session first, then restart it\./);
  const waited = Date.now() - started;
  assert.ok(waited < 10_000, `the refusal came before the quit timeout, not after it (${waited} ms)`);

  const keys = calls(rig.fake, 'agent.send_keys').flatMap((request) => (request.params['keys'] as string[] | undefined) ?? []);
  assert.deepEqual(keys, ['ctrl+d', 'ctrl+d', '3'], 'the quit keys, then the digit that keeps the work');
  const pane = rig.world.panes.get('w1:p3');
  assert.equal(pane?.agent, 'claude', 'the harness still runs where it was');
  assert.equal(pane?.detached, undefined, 'the work was neither stopped nor detached');
  assert.doesNotMatch(String(pane?.screen), /Background work is running/, 'the question is answered and off the screen');
  assert.deepEqual(calls(rig.fake, 'tab.create'), [], 'no tab was opened');
  assert.deepEqual(calls(rig.fake, 'tab.close'), [], 'nothing was closed');
  assert.equal(children(id)[0]?.paneId, 'w1:p3', 'the record still names the pane');
});

test('a question that lists the detaching option first is still answered with Stay (issue #573)', async (t) => {
  isolate(t, 'bellwether-restart-');
  const rig = await herdr(t);
  const id = parent('restart-background-order');
  upsertChild(id, worker());
  // The selection starts on "Move to background and exit", so a reader that
  // answers by position, or presses Enter, detaches the work.
  liveWorkerAt(rig.world, { screen: CLAUDE_EMPTY, quitAsks: { tasks: 2, detachFirst: true } });
  const pane = rig.world.panes.get('w1:p3');
  assert.ok(pane);

  await assert.rejects(context(id, rig).tool('agent_restart', { target: 'worker' }), /2 background tasks still running/);

  const keys = calls(rig.fake, 'agent.send_keys').flatMap((request) => (request.params['keys'] as string[] | undefined) ?? []);
  assert.deepEqual(keys, ['ctrl+d', 'ctrl+d', '3'], 'the digit of the option that keeps the work, never the marked first one');
  assert.equal(pane.detached, undefined, 'no work was detached or stopped');
  assert.equal(pane.agent, 'claude', 'the harness still runs where it was');
});

test('a restart that takes a child off its route leaves the route off its knowledge card (issue #799)', async (t) => {
  isolate(t, 'bellwether-restart-');
  const rig = await herdr(t);
  const id = parent('restart-card-follows');
  upsertChild(id, worker({ route: { name: 'example-router', tier: 'example-front' } }));
  liveWorkerAt(rig.world, { screen: CLAUDE_EMPTY });
  learnChild(readParent(id) as ParentRecord, children(id)[0] as ChildRecord);
  assert.equal(store().knowledge('claude:sess-1')?.card.route, 'example-router', 'the card starts on the route the child ran on');

  await context(id, rig).tool('agent_restart', { target: 'worker', via: 'none' });

  assert.equal(children(id)[0]?.route, undefined, 'the child starts bare');
  assert.equal(store().knowledge('claude:sess-1')?.card.route, undefined, 'and its card follows, so a resume replays the account the child has');
});

test('a restart that would move a child onto a route nobody asked for refuses and names the switch (issue #799)', async (t) => {
  const { root } = isolate(t, 'bellwether-restart-');
  writeRoutes(root);
  const rig = await herdr(t);
  const id = parent('restart-tier-model');
  // The record kept the model a route start named, and no route to resolve it.
  upsertChild(id, worker({ origin: 'adopt', bareModel: 'example-front' }));
  liveWorkerAt(rig.world, { screen: CLAUDE_EMPTY });

  await assert.rejects(context(id, rig).tool('agent_restart', { target: 'worker' }), /example-front is a tier of route example-router.*via example-router.*another model/s);

  assert.equal(calls(rig.fake, 'tab.close').length, 0, 'nothing was closed');
  assert.equal(calls(rig.fake, 'pane.close').length, 0, 'and nothing quit the pane');
  assert.equal(children(id)[0]?.route, undefined, 'the record keeps no route, since none was asked for');
});

test('a restart that changes a freed peer\'s launch names the adopt-then-free path (issue #801)', async (t) => {
  isolate(t, 'bellwether-restart-');
  const rig = await herdr(t);
  const id = parent('restart-freed-peer');
  upsertChild(id, worker());
  liveWorkerAt(rig.world, { screen: CLAUDE_EMPTY });
  const at = new Date().toISOString();
  mutateParent(id, (record) => {
    record.freed = [{ id: 'child-worker', name: 'worker', kind: 'claude', harness: 'claude-code', host: LOCAL_HOST, cwd: repoFolder(), startedAt: at, session: { kind: 'id', value: 'sess-1' }, paneId: 'w1:p3', freedAt: at, freedBy: id }];
    record.children = [];
  });

  await assert.rejects(context(id, rig).tool('agent_restart', { target: 'worker', via: 'none' }), /worker is your peer, not your child, because this session freed it at .*Adopt it back with agent_adopt.*A launch is yours to change while it is your child again/s);
});

test('a restart of a peer on another machine names the peer, its machine and its own restart (issue #799)', async (t) => {
  isolate(t, 'bellwether-restart-');
  const rig = await herdr(t);
  const id = parent('restart-far-peer');
  addPeer({ address: id, name: 'caller' }, { address: 'child-peer', name: 'peerling', token: 'token-peer', since: new Date().toISOString(), relation: 'peer', host: 'example-linux' });

  await assert.rejects(context(id, rig).tool('agent_restart', { target: 'peerling', via: 'none' }), /peer peerling on machine example-linux at address child-peer.*agent_restart there, with via none.*peer_send to child-peer/s);
});

// Issue #816: a child argument was dropped, and the empty target that was left
// meant "restart me", so the caller lost its own session.
test('a restart that names an adopted child restarts that child and leaves the caller as it was', async (t) => {
  isolate(t, 'bellwether-restart-');
  const rig = await herdr(t);
  const id = parent('restart-child-argument', { paneId: 'w1:p1' });
  upsertChild(id, worker({ origin: 'adopt' }));
  liveWorkerAt(rig.world, { screen: CLAUDE_EMPTY });
  rig.world.add({ pane_id: 'w1:p1', tab_id: 'w1:t1', agent: 'claude', name: 'caller', agent_status: 'working', agent_session: { ...SESSION_1, value: 'restart-child-argument' } });
  const ctx = context(id, rig);
  const before = structuredClone(readParent(id));

  const text = await ctx.tool('agent_restart', { child: 'worker' }, { paneId: 'w1:p1' });

  assert.match(text, /^Restarted worker \(child child-worker\)/);
  assert.equal(ctx.jobs.size, 0, 'nothing is deferred for the caller');
  assert.equal(readParent(id)?.restartRequestedAt, before?.restartRequestedAt);
  assert.equal(readParent(id)?.paneId, 'w1:p1');
  assert.equal(harnessStarts(rig.fake).every((start) => start.paneId === 'w1:p3'), true);
});

test('a restart that names a child this session does not hold is refused by that name, and nothing restarts', async (t) => {
  isolate(t, 'bellwether-restart-');
  const rig = await herdr(t);
  const id = parent('restart-missing-child', { paneId: 'w1:p1' });
  upsertChild(id, worker());
  liveWorkerAt(rig.world, { screen: CLAUDE_EMPTY });
  const ctx = context(id, rig);

  for (const args of [{ child: 'ghost' }, { child: '' }, { target: '' }, { name: 'worker' }, { child: 'worker', target: 'other' }]) {
    await assert.rejects(ctx.tool('agent_restart', args, { paneId: 'w1:p1' }), (error: Error) => /nothing was restarted/.test(error.message), JSON.stringify(args));
  }
  await assert.rejects(ctx.tool('agent_restart', { child: 'ghost' }, { paneId: 'w1:p1' }), /"ghost"/);
  assert.equal(harnessStarts(rig.fake).length, 0);
  assert.equal(ctx.jobs.size, 0);
  assert.equal(readParent(id)?.restartRequestedAt, undefined);
});

test('a restart is done only once the new session says hello, and the record and the reply say when it has not', async (t) => {
  for (const said of [true, false]) {
    await t.test(said ? 'it says hello' : 'it never does', async (sub) => {
      isolate(sub, 'bellwether-restart-');
      const rig = await herdr(sub);
      const id = parent(`restart-hello-${said}`);
      upsertChild(id, worker());
      liveWorker(rig.world);

      const text = await context(id, rig, { childHello: async () => said, sessionWaitMs: 1_000 }).tool('agent_restart', { target: 'worker' });
      const child = children(id)[0];
      assert.ok(child);
      assert.equal(child.restartedAt !== undefined, said);
      assert.equal(child.restartStalled?.unconnected, said ? undefined : true);
      assert.equal(/Not done: the new session in pane .* did not say hello/.test(text), !said);
      assert.equal(restartWaitLines([readParent(id) as ParentRecord]).length, said ? 0 : 1);
      if (!said) {
        updateChild(id, child.id, (entry) => void restartConnected(entry));
        const later = children(id)[0];
        assert.ok(later?.restartedAt, 'a hello that comes later finishes the restart');
        assert.equal(later.restartStalled, undefined);
      }
    });
  }
});

test('an act this daemon still runs is not recorded as lost, and one a stopped daemon left is (false restartStalled)', async (t) => {
  for (const live of [true, false]) {
    await t.test(live ? 'still running' : 'left behind', async (sub) => {
      isolate(sub, 'bellwether-restart-');
      const rig = await herdr(sub);
      const id = parent(`live-act-${live}`);
      upsertChild(id, worker({ restartWait: { paneId: 'w1:p3', until: new Date(Date.now() + 60_000).toISOString(), acting: new Date().toISOString() } }));
      armPendingRestarts(rig.client, readParent(id) as ParentRecord, { defer: () => {}, liveActs: new Set(live ? ['child:child-worker'] : []) });
      const child = children(id)[0];
      assert.equal(child?.restartStalled === undefined, live);
      assert.equal(child?.restartWait !== undefined, live);
    });
  }
});

test('a parent that restarts its child with --add-dir walks to Yes, and the reply says which directory Bellwether added', async (t) => {
  isolate(t, 'bellwether-restart-');
  const rig = await herdr(t);
  const added = '/srv/example-added';
  const id = parent('restart-add-dir');
  upsertChild(id, worker());
  liveWorkerAt(rig.world, { screen: CLAUDE_EMPTY });
  const answer = rig.world.answer.bind(rig.world);
  const keys: string[] = [];
  let selected = false;
  rig.world.answer = (request) => {
    const pane = rig.world.panes.get('w1:p3');
    const asking = pane?.screen?.includes('Adding a new directory:');
    if (request.method === 'agent.send_keys' && pane && asking) {
      const key = (request.params['keys'] as string[])[0] ?? '';
      keys.push(key);
      if (key === 'Enter') {
        pane.screen = CLAUDE_EMPTY;
        setTimeout(() => setStatus(rig, 'w1:p3', 'idle'), 5);
      }
      else {
        selected = key === 'Down';
        pane.screen = addedDirScreen(added, selected);
      }
      return { result: {} };
    }
    const reply = answer(request);
    const started = rig.world.panes.get('w1:p3');
    if ((request.method === 'agent.start' || (request.method === 'pane.send_input' && String(JSON.stringify(request.params)).includes('--add-dir'))) && started) started.screen = addedDirScreen(added);
    return reply;
  };

  const text = await context(id, rig).tool('agent_restart', { child: 'child-worker', add_args: ['--add-dir', added] });
  assert.deepEqual(keys, ['Down', 'Enter']);
  assert.equal(selected, true);
  assert.match(text, /Bellwether answered the question about an added directory for worker, .* about \/srv\/example-added, with "Yes, add it"/);
  assert.equal(children(id)[0]?.decisions?.at(-1)?.outcome, 'accepted');
});
