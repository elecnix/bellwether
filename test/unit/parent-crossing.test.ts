// Tier 1: the order a parent session's crossing runs in, and the state each
// interruption leaves, as model/ParentCrossing.tla states them (issues #235,
// #383). The destination is a stand-in here: it records the calls the source
// makes and writes what the real one would, so the case reads the source's
// half without a second daemon, herdr or SSH.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { crossingFar, type CrossingFar } from '../../src/core/parent-crossing-far.ts';
import { piPairRefusal } from '../../src/core/parent-crossing-plan.ts';
import { abandonParentCrossing, crossParent, crossingDir, finishParentCrossing, movedNotice, movedSessionLines, readCrossList, type ParentCrossDeps } from '../../src/core/parent-crossing.ts';
import type { ImportRequest, ImportResult } from '../../src/core/session-state.ts';
import { mutateParent, readParent, saveParent, emptyParent, upsertChild } from '../../src/core/registry.ts';
import { readRelayRecord } from '../../src/core/relay-records.ts';
import { claudeProjectDir } from '../../src/core/transcript.ts';
import { LOCAL_HOST } from '../../src/core/machine.ts';
import type { ChildRecord, CrossFile, CrossList, ParentRecord } from '../../src/core/types.ts';
import { archiveChild } from '../../src/core/exited.ts';
import { HerdrClient } from '../../src/core/herdr-client.ts';
import { resumeSession } from '../../src/core/session-resume.ts';
import { hostName } from '../../src/core/spawn.ts';
import { stopDaemonsUnder } from '../fixtures/daemons.ts';
import { startFakeHerdr } from '../fixtures/fake-herdr.ts';
import { fakeWorld } from '../fixtures/fake-world.ts';
import { places, processFile } from '../fixtures/session-room.ts';
import { processStartTime } from '../../src/core/process-start.ts';

process.env['BELLWETHER_HOME'] = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-cross-'));
const home = process.env['BELLWETHER_HOME'] as string;
const claude = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-cross-claude-'));
process.env['CLAUDE_CONFIG_DIR'] = claude;
process.env['BELLWETHER_HARNESS_DIRS'] = '';
process.env['PATH'] = ['/usr/bin', '/bin'].join(path.delimiter);

const CWD = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-cross-work-'));
const SESSION = 'sess-cross';

function sha(data: Buffer): string {
  return crypto.createHash('sha256').update(data).digest('hex');
}

function writeSession(): void {
  const project = path.join(claude, 'projects', claudeProjectDir(fs.realpathSync(CWD)));
  fs.mkdirSync(project, { recursive: true });
  fs.writeFileSync(path.join(project, `${SESSION}.jsonl`), `${JSON.stringify({ type: 'user', message: { role: 'user', content: 'start' } })}\n`);
}

function child(extra: Partial<ChildRecord>): ChildRecord {
  const at = new Date(Date.now() - 60_000).toISOString();
  return { id: 'child-here', name: 'worker', kind: 'claude', harness: 'claude-code', paneId: 'w1:p3', host: LOCAL_HOST, startedAt: at, lastStatus: 'idle', statusChangedAt: at, lastBusyAt: at, depth: 1, ...extra };
}

interface Calls {
  order: string[];
  taken: string[];
  abandoned: string[];
  told: { host: string; ids: string[] }[];
  lists: CrossList[];
}

interface FarOptions {
  unreachable?: string[];
  /** A pane at the destination that already holds the session, as its herdr reports it. */
  running?: string;
  fail?: 'copy' | 'take' | 'tell';
}

function fakeFar(options: FarOptions = {}): CrossingFar & { calls: Calls } {
  const calls: Calls = { order: [], taken: [], abandoned: [], told: [], lists: [] };
  return {
    calls,
    tree: async () => ({}),
    reach: async (_target, hosts) => {
      calls.order.push('reach');
      return { unreachable: options.unreachable ?? hosts.filter(() => false), ...(options.running ? { running: options.running } : {}) };
    },
    copy: async (_target, list: CrossList) => {
      calls.order.push('copy');
      if (options.fail === 'copy') throw new Error('the list did not arrive');
      calls.lists.push(list);
      const sent = list.files.reduce((sum, file) => sum + file.sha256, '');
      return { digest: sha(Buffer.from(`${list.parentId}\n${list.record.session}\n${sent}`)), bytes: 0 };
    },
    take: async (_target, parentId) => {
      calls.order.push('take');
      if (options.fail === 'take') throw new Error('the destination could not start the session');
      calls.taken.push(parentId);
      return { paneId: 'w9:p2', told: ['box'], untold: [] };
    },
    tell: async (host, _parentId, _servedFrom, ids) => {
      calls.order.push(`tell:${host}`);
      if (options.fail === 'tell') throw new Error('ssh to the machine timed out');
      calls.told.push({ host, ids });
    },
    state: async () => ({ state: 'live' }),
    abandon: async (_target, parentId) => {
      calls.order.push('abandon');
      calls.abandoned.push(parentId);
    },
  };
}

/** A destination endpoint that keeps its files in a directory of the test's own. */
function fakeTarget(): { deps: ParentCrossDeps['endpointFor']; written: Map<string, Buffer>; discarded: number } {
  const written = new Map<string, Buffer>();
  let discarded = 0;
  const endpoint = {
    host: 'box',
    probe: async () => ({ harnesses: { 'claude-code': '2.1.300' }, cwd: { exists: true } }) as never,
    exportSession: async () => {
      throw new Error('the destination never exports');
    },
    importSession: async (request: ImportRequest): Promise<ImportResult> => {
      for (const file of request.files) written.set(file.rel, Buffer.from(file.data, 'base64'));
      const bytes = [...written.entries()].map(([rel, data]) => ({ path: path.join('/tmp/fake-dst', rel), rel, bytes: data.length, sha256: sha(data), created: true }));
      return { sessionFile: path.join('/tmp/fake-dst', request.fileName), files: bytes } as never;
    },
    discard: async () => {
      discarded += 1;
      written.clear();
    },
    commit: async () => undefined,
  };
  return { deps: () => endpoint as never, written, get discarded() { return discarded; } };
}

/** What the source's own probe answers, so a case can say what a move would leave behind or which pi pair the session uses. */
const sourceFacts: { leftBehind?: { jobs: { pid: number; command: string }[]; worktrees: never[] }; piModel?: { provider: string; model: string } } = {};
function resetSourceFacts(): void {
  delete sourceFacts.leftBehind;
  delete sourceFacts.piModel;
}

function fakeClient(options: { closeFails?: boolean } = {}): ParentCrossDeps['clientFor'] {
  return async () => ({ paneClose: async () => { if (options.closeFails) throw new Error('herdr refused the close'); } }) as never;
}

function parentRecord(extra: Partial<ParentRecord> = {}): ParentRecord {
  const record = emptyParent('claude-code', SESSION, CWD, { host: 'here', paneId: 'w1:p1', depth: 0, ...extra });
  saveParent(record);
  upsertChild(record.id, child({ id: 'child-here', host: LOCAL_HOST }));
  upsertChild(record.id, child({ id: 'child-far', host: 'box' }));
  return record;
}

const deps = (far: CrossingFar, target: ReturnType<typeof fakeTarget>): ParentCrossDeps => ({
  clientFor: fakeClient(),
  endpointFor: (host) => (host === LOCAL_HOST ? { host: LOCAL_HOST, probe: async () => ({ harnesses: { 'claude-code': '2.1.300' }, cwd: { exists: true }, leftBehind: sourceFacts.leftBehind ?? { jobs: [], worktrees: [] } }) as never, exportSession: async () => {
    const project = path.join(claude, 'projects', claudeProjectDir(fs.realpathSync(CWD)));
    const file = fs.readFileSync(path.join(project, `${SESSION}.jsonl`));
    return { harness: 'claude-code', fileName: `${SESSION}.jsonl`, sourceFile: path.join(project, `${SESSION}.jsonl`), files: [{ rel: `${SESSION}.jsonl`, data: file.toString('base64') }], recordedVersions: ['2.1.300'], ...(sourceFacts.piModel ? { piModel: sourceFacts.piModel } : {}) } as never;
  }, importSession: async () => { throw new Error('the source never imports'); }, discard: async () => undefined, commit: async () => undefined } : target.deps('box')),
  knownHosts: async () => [LOCAL_HOST, 'box'],
  far,
});

// model/ParentCrossing.tla: CStart, CCopy, HRelay, HRelease, DTake.
test('the crossing runs the model order: reach, copy, relay, stop, release, take', async () => {
  delete process.env['BELLWETHER_HOME'];
  process.env['BELLWETHER_HOME'] = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-cross-run-'));
  writeSession();
  const record = parentRecord();
  const far = fakeFar();
  const target = fakeTarget();
  const result = await crossParent(deps(far, target), record.id, { machine: 'box', cwd: CWD });
  assert.deepEqual(far.calls.order, ['reach', 'copy', 'take'], 'the reach check runs before the copy, and the take after both');
  assert.equal(result.to, 'box');
  const left = readParent(record.id) as ParentRecord;
  assert.ok(left.releasedAt, 'the source record is released');
  assert.equal(left.releasedTo, 'box');
  assert.equal(left.crossing, undefined, 'no mark is left on a finished crossing');
  assert.ok(readRelayRecord('child-here'), 'the child on this machine keeps a relay record');
  assert.equal(readRelayRecord('child-far'), undefined, 'a child on another machine needs no relay record here: its own machine holds it');
  const list = far.calls.lists[0] as CrossList;
  assert.deepEqual(list.machines.map((machine) => machine.host).sort(), [os.hostname(), 'box'].sort(), 'the list names both machines that run a child, with this machine by name');
  const here = list.record.children.find((entry) => entry.id === 'child-here');
  assert.equal(here?.host, os.hostname(), 'a child that runs here crosses named as this machine, not as local');
});

// model: CStart's reach guard, and the refusal it makes before CCopy.
test('a machine the destination cannot contact refuses the whole move, naming it, before anything is copied', async () => {
  process.env['BELLWETHER_HOME'] = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-cross-reach-'));
  writeSession();
  const record = parentRecord();
  const far = fakeFar({ unreachable: ['faraway'] });
  const target = fakeTarget();
  await assert.rejects(crossParent(deps(far, target), record.id, { machine: 'box', cwd: CWD }), (error: Error) => {
    assert.ok(error.message.includes('machine faraway'), error.message);
    return true;
  });
  assert.deepEqual(far.calls.order, ['reach'], 'nothing was copied');
  const after = readParent(record.id) as ParentRecord;
  assert.equal(after.releasedAt, undefined);
  assert.equal(after.crossing, undefined, 'no mark was left');
});

// model: CCopy fails, so the crossing never reaches HRelease, and Abandon clears the mark.
test('a destination that cannot take the list leaves this session serving, with no mark', async () => {
  process.env['BELLWETHER_HOME'] = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-cross-copyfail-'));
  writeSession();
  const record = parentRecord();
  const far = fakeFar({ fail: 'copy' });
  const target = fakeTarget();
  await assert.rejects(crossParent(deps(far, target), record.id, { machine: 'box', cwd: CWD }), /could not give machine box the list/);
  const after = readParent(record.id) as ParentRecord;
  assert.equal(after.releasedAt, undefined);
  assert.equal(after.crossing, undefined);
  assert.deepEqual(far.calls.abandoned, [record.id], 'the staged list is dropped');
});

// model: the step before HRelease fails, so ParentUnmoved holds without an undo.
test('a pane that will not close stops before the release, and this machine keeps serving', async () => {
  process.env['BELLWETHER_HOME'] = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-cross-close-'));
  writeSession();
  const record = parentRecord();
  const far = fakeFar();
  const target = fakeTarget();
  const broken = { ...deps(far, target), clientFor: fakeClient({ closeFails: true }) };
  await assert.rejects(crossParent(broken, record.id, { machine: 'box', cwd: CWD }), /could not be closed/);
  const after = readParent(record.id) as ParentRecord;
  assert.equal(after.releasedAt, undefined, 'nothing was released');
  assert.equal(after.crossing, undefined, 'the mark went with the undo');
  assert.deepEqual(far.calls.taken, [], 'the destination never took the tree');
});

// model: the export after the stop fails, so Abandon starts the session here again.
test('a crossing that fails after the stop starts the session here again, and its notice says when its model came from the record', async (t) => {
  process.env['BELLWETHER_HOME'] = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-cross-back-'));
  writeSession();
  const world = fakeWorld('w1');
  const fake = await startFakeHerdr({ respond: (request) => world.respond(request) });
  world.emit = (frame) => fake.send(frame);
  t.after(() => fake.stop());
  world.add({ pane_id: 'w1:p1', tab_id: 'w1:t1', agent: 'claude', name: 'lead', agent_status: 'idle', agent_session: { agent: 'claude', kind: 'id', source: 'herdr:claude', value: SESSION }, cwd: CWD });
  const record = parentRecord({ host: hostName(), workspaceId: 'w1', bareModel: 'example-model-a' });
  const far = fakeFar();
  const base = deps(far, fakeTarget());
  let exports = 0;
  const broken: ParentCrossDeps = {
    ...base,
    clientFor: async () => new HerdrClient({ socketPath: fake.socketPath }),
    endpointFor: (host) => {
      const end = base.endpointFor(host);
      if (host !== LOCAL_HOST) return end;
      return { ...end, exportSession: async (ask) => {
        exports += 1;
        if (exports > 1) throw new Error('the session could not be read again');
        return end.exportSession(ask);
      } };
    },
  };
  await assert.rejects(crossParent(broken, record.id, { machine: 'box', cwd: CWD }), /could not be read again.*Nothing was released/);
  const after = readParent(record.id) as ParentRecord;
  assert.notEqual(after.paneId, 'w1:p1', 'the session runs in a new pane here');
  assert.ok(world.panes.get(after.paneId ?? '')?.agent);
  assert.match(after.restartNotice?.text ?? '', /^This session started on model example-model-a\. That model came from its Bellwether record/);
});

test('a crossing that fails after the stop waits for a harness that is slow to leave, 7 s here, before it starts the session again', async (t) => {
  process.env['BELLWETHER_HOME'] = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-cross-slow-'));
  writeSession();
  const { harness: pid } = await places(t);
  processFile(pid, SESSION, { procStart: processStartTime(pid) as string, startedAt: Date.now() });
  const world = fakeWorld('w1');
  const fake = await startFakeHerdr({ respond: (request) => world.respond(request) });
  world.emit = (frame) => fake.send(frame);
  t.after(() => fake.stop());
  world.add({ pane_id: 'w1:p1', tab_id: 'w1:t1', agent: 'claude', name: 'lead', agent_status: 'idle', agent_session: { agent: 'claude', kind: 'id', source: 'herdr:claude', value: SESSION }, cwd: CWD });
  const record = parentRecord({ host: hostName(), workspaceId: 'w1' });
  const base = deps(fakeFar(), fakeTarget());
  let exports = 0;
  const broken: ParentCrossDeps = {
    ...base,
    clientFor: async () => new HerdrClient({ socketPath: fake.socketPath }),
    endpointFor: (host) => {
      const end = base.endpointFor(host);
      if (host !== LOCAL_HOST) return end;
      return { ...end, exportSession: async (ask) => {
        exports += 1;
        if (exports === 1) return end.exportSession(ask);
        setTimeout(() => process.kill(pid, 'SIGKILL'), 7_000);
        throw new Error('the session could not be read again');
      } };
    },
  };
  await assert.rejects(crossParent(broken, record.id, { machine: 'box', cwd: CWD }), /Nothing was released: this session keeps its record here\.$/);
  assert.throws(() => process.kill(pid, 0), 'the session came back only once its old harness had left');
  assert.ok(world.panes.get(readParent(record.id)?.paneId ?? '')?.agent);
});

test('a crossing that fails after the stop, and cannot start the session here again, says that its pane is closed and how to start it', async (t) => {
  process.env['BELLWETHER_HOME'] = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-cross-stopped-'));
  let opensNone = true;
  writeSession();
  const world = fakeWorld('w1');
  const fake = await startFakeHerdr({ respond: (request) => (request.method === 'tab.create' && opensNone ? { error: { code: 'internal', message: 'this herdr opens no tab' } } : world.respond(request)) });
  world.emit = (frame) => fake.send(frame);
  t.after(() => fake.stop());
  world.add({ pane_id: 'w1:p1', tab_id: 'w1:t1', agent: 'claude', name: 'lead', agent_status: 'idle', agent_session: { agent: 'claude', kind: 'id', source: 'herdr:claude', value: SESSION }, cwd: CWD });
  const record = parentRecord({ host: hostName(), workspaceId: 'w1' });
  const base = deps(fakeFar(), fakeTarget());
  let exports = 0;
  const broken: ParentCrossDeps = {
    ...base,
    clientFor: async () => new HerdrClient({ socketPath: fake.socketPath }),
    endpointFor: (host) => {
      const end = base.endpointFor(host);
      return host === LOCAL_HOST ? { ...end, exportSession: async (ask) => ((exports += 1) > 1 ? Promise.reject(new Error('the session could not be read again')) : end.exportSession(ask)) } : end;
    },
  };
  await assert.rejects(crossParent(broken, record.id, { machine: 'box', cwd: CWD }), new RegExp(`Bellwether closed the session's pane, and starting the session again here failed: .*opens no tab\\. Once the cause is gone, .bellwether resume ${record.id}. starts it here`));
  // The command the refusal gives brings the session back from that state, once herdr opens a tab again.
  opensNone = false;
  assert.match(await resumeSession(new HerdrClient({ socketPath: fake.socketPath }), record.id), new RegExp(`^Resumed session ${record.id} `));
  assert.ok(world.panes.get(readParent(record.id)?.paneId ?? '')?.agent);
});

// The crossing closed the pane itself, so the undo has nothing to ask about it.
test('a crossing that fails after the stop starts the session here again though herdr says nothing about the pane it closed', async (t) => {
  process.env['BELLWETHER_HOME'] = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-cross-silent-'));
  writeSession();
  const world = fakeWorld('w1');
  const fake = await startFakeHerdr({ respond: (request) => (request.method === 'pane.get' && request.params['pane_id'] === 'w1:p1' ? { error: { code: 'internal', message: 'herdr is starting' } } : world.respond(request)) });
  world.emit = (frame) => fake.send(frame);
  t.after(() => fake.stop());
  world.add({ pane_id: 'w1:p1', tab_id: 'w1:t1', agent: 'claude', name: 'lead', agent_status: 'idle', agent_session: { agent: 'claude', kind: 'id', source: 'herdr:claude', value: SESSION }, cwd: CWD });
  const record = parentRecord({ host: hostName(), workspaceId: 'w1' });
  const base = deps(fakeFar(), fakeTarget());
  let exports = 0;
  const broken: ParentCrossDeps = {
    ...base,
    clientFor: async () => new HerdrClient({ socketPath: fake.socketPath }),
    endpointFor: (host) => {
      const end = base.endpointFor(host);
      if (host !== LOCAL_HOST) return end;
      return { ...end, exportSession: async (ask) => {
        exports += 1;
        if (exports > 1) throw new Error('the session could not be read again');
        return end.exportSession(ask);
      } };
    },
  };
  await assert.rejects(crossParent(broken, record.id, { machine: 'box', cwd: CWD }), /could not be read again.*Nothing was released/);
  assert.equal(world.panes.has('w1:p1'), false, 'the crossing closed the pane');
  const after = readParent(record.id) as ParentRecord;
  assert.ok(world.panes.get(after.paneId ?? '')?.agent, `the session runs here again: ${JSON.stringify(after.paneId)}`);
});

// model: HRelease ran, so the source cannot undo; the mark and the failure line are what stays.
test('a destination that fails after the release leaves a readable tombstone that names it', async () => {
  process.env['BELLWETHER_HOME'] = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-cross-takefail-'));
  writeSession();
  const record = parentRecord();
  const far = fakeFar({ fail: 'take' });
  const target = fakeTarget();
  await assert.rejects(crossParent(deps(far, target), record.id, { machine: 'box', cwd: CWD }), /bellwether resume/);
  const after = readParent(record.id) as ParentRecord;
  assert.ok(after.releasedAt, 'the record stays released: the destination owns the tree');
  assert.equal(after.parentCrossingFailed?.to, 'box', 'doctor on this machine names the machine the session went to');
  assert.ok(after.parentCrossingFailed?.reopen.includes('bellwether resume'), 'and says how to bring it back');
});

// model: Abandon, the undo for a source that still serves.
test('a crossing a stopped daemon left before the release is undone by the next one', async () => {
  process.env['BELLWETHER_HOME'] = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-cross-abandon-'));
  writeSession();
  const record = parentRecord({ crossing: { stage: 'copied', from: 'here', to: 'box', at: new Date().toISOString() } });
  const far = fakeFar();
  const target = fakeTarget();
  await abandonParentCrossing(deps(far, target), readParent(record.id) as ParentRecord);
  assert.deepEqual(far.calls.abandoned, [record.id], 'the destination drops its staged list');
  assert.equal((readParent(record.id) as ParentRecord).crossing, undefined, 'the mark goes, so this machine serves again');
});

// model: DTell and DCommit, run by the next daemon.
test('a crossing interrupted after the take is finished by telling each machine, and only then is the mark cleared', async () => {
  process.env['BELLWETHER_HOME'] = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-cross-finish-'));
  writeSession();
  const machines = [{ host: 'box', ids: ['child-far'] }];
  const record = parentRecord({ machineId: 'machine-here', crossing: { stage: 'taken', from: 'elsewhere', to: 'here', at: new Date().toISOString(), machines } });
  const far = fakeFar();
  const target = fakeTarget();
  await finishParentCrossing(deps(far, target), readParent(record.id) as ParentRecord);
  assert.deepEqual(far.calls.told, [{ host: 'box', ids: ['child-far'] }], 'the machine that runs a child was told');
  assert.equal((readParent(record.id) as ParentRecord).crossing, undefined, 'with every machine told, the mark goes');

  const record2 = parentRecord({ crossing: { stage: 'taken', from: 'elsewhere', to: 'here', at: new Date().toISOString(), machines } });
  const failing = fakeFar({ fail: 'tell' });
  await finishParentCrossing(deps(failing, target), readParent(record2.id) as ParentRecord);
  const after = readParent(record2.id) as ParentRecord;
  assert.ok(after.crossing, 'a machine that could not be told keeps the mark');
  assert.ok(after.parentCrossingFailed?.error.includes('box'), 'and doctor names it');
});

test('the machine side answers whether it still serves a tree, and drops a staged list on request', async (t) => {
  const { serveCrossingVerb } = await import('../../src/cli.ts');
  // The verbs start this machine's daemon, as a far machine's do. Its home and
  // its socket come from one directory, and the case stops the daemon it
  // started, so nothing it started keeps running after it (issue #583).
  const verbsHome = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-cross-verbs-'));
  const savedSocket = process.env['BELLWETHER_DAEMON_SOCKET'];
  process.env['BELLWETHER_HOME'] = verbsHome;
  process.env['BELLWETHER_DAEMON_SOCKET'] = path.join(verbsHome, 'daemon.sock');
  t.after(async () => {
    await stopDaemonsUnder(verbsHome, verbsHome);
    if (savedSocket === undefined) delete process.env['BELLWETHER_DAEMON_SOCKET'];
    else process.env['BELLWETHER_DAEMON_SOCKET'] = savedSocket;
    fs.rmSync(verbsHome, { recursive: true, force: true });
  });
  writeSession();
  const record = parentRecord();
  const list = readCrossList(readParent(record.id) as ParentRecord, os.hostname());
  const copy = (await serveCrossingVerb('crossing-copy', { list })) as { digest: string };
  assert.match(copy.digest, /^[0-9a-f]{64}$/, 'the destination answers with the digest it read back');
  const staged = crossingDir(record.id);
  assert.ok(fs.existsSync(path.join(staged, 'list.json')), 'the staged list is on disk');
  assert.deepEqual(await serveCrossingVerb('crossing-state', { parentId: record.id }), { state: 'live' });
  await serveCrossingVerb('crossing-abandon', { parentId: record.id });
  assert.equal(fs.existsSync(staged), false, 'the staged list is gone');
  assert.deepEqual(await serveCrossingVerb('crossing-state', { parentId: 'no-such-parent' }), { state: 'none' });
});

// model: CStart's guards run before CCopy, so each refusal leaves the crossing at that point.
test('a session that leaves work behind is refused unless the caller accepts the loss', async () => {
  process.env['BELLWETHER_HOME'] = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-cross-left-'));
  writeSession();
  const record = parentRecord();
  const far = fakeFar();
  const target = fakeTarget();
  sourceFacts.leftBehind = { jobs: [{ pid: 4242, command: 'gh monitor 7' }], worktrees: [] };
  try {
    await assert.rejects(crossParent(deps(far, target), record.id, { machine: 'box', cwd: CWD }), /runs a background job/);
    assert.deepEqual(far.calls.order, ['reach'], 'the refusal comes before the copy');
    assert.equal((readParent(record.id) as ParentRecord).releasedAt, undefined);
    const accepted = await crossParent(deps(far, target), record.id, { machine: 'box', cwd: CWD, acceptLoss: true });
    assert.equal(accepted.to, 'box', 'accept_loss carries it anyway');
  } finally {
    resetSourceFacts();
  }
});

test('a session that already runs at the destination is refused before anything is copied', async () => {
  process.env['BELLWETHER_HOME'] = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-cross-running-'));
  writeSession();
  const record = parentRecord();
  const far = fakeFar({ running: 'w9:p7' });
  const target = fakeTarget();
  await assert.rejects(crossParent(deps(far, target), record.id, { machine: 'box', cwd: CWD }), (error: Error) => {
    assert.ok(error.message.includes('w9:p7'), error.message);
    return true;
  });
  assert.deepEqual(far.calls.order, ['reach'], 'nothing was copied');
  assert.equal((readParent(record.id) as ParentRecord).crossing, undefined);
});

test('a pi pair the destination does not offer is refused, naming the pair and the file it belongs in', () => {
  const refusal = piPairRefusal({ provider: 'example-provider', model: 'example-model' }, { models: [], file: '/home/someone/.pi/agent/models.json', where: 'machine box' });
  assert.ok(refusal?.includes('example-provider/example-model'));
  assert.ok(refusal?.includes('/home/someone/.pi/agent/models.json'));
  assert.equal(piPairRefusal({ provider: 'example-provider', model: 'example-model' }, { models: [{ provider: 'example-provider', model: 'example-model' }], where: 'machine box' }), undefined);
  assert.equal(piPairRefusal(undefined, { models: [], where: 'machine box' }), undefined, 'a session with no recorded pair is never refused on one');
});

// The edges: what doctor says about a tombstone, and the notice a session reads where it lands (issue #383).
test('doctor tells a moved session as info, and an unfinished crossing as a fail', () => {
  process.env['BELLWETHER_HOME'] = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-cross-doctor-'));
  writeSession();
  const done = parentRecord({ releasedAt: '2026-11-29T01:00:00.000Z', releasedTo: 'box' });
  const finished = movedSessionLines([readParent(done.id) as ParentRecord]);
  assert.equal(finished.length, 1);
  assert.equal(finished[0]?.failed, false);
  assert.match(finished[0]?.line ?? '', /info {2}moved: session .* runs on machine box/);
  const stoppedId = saveParent(emptyParent('claude-code', 'sess-stopped', CWD, { releasedAt: '2026-11-29T01:00:00.000Z', releasedTo: 'box', parentCrossingFailed: { at: '2026-11-29T01:01:00.000Z', from: 'here', to: 'box', stage: 'released', error: 'the destination could not start the session', reopen: 'bellwether resume x' } })).id;
  const stopped = movedSessionLines([readParent(stoppedId) as ParentRecord]);
  assert.equal(stopped[0]?.failed, true);
  assert.match(stopped[0]?.line ?? '', /fail {2}moved: .*could not finish: the destination could not start the session.*bellwether resume/);
  assert.deepEqual(movedSessionLines([parentRecord({ releasedAt: undefined })]).filter((line) => !line.failed), [], 'a live record is not a tombstone and doctor already lists it');
});

test('the notice a moved session reads comes once, and names both machines', () => {
  const record = parentRecord({ movedFrom: { host: 'elsewhere', at: '2026-11-29T01:00:00.000Z' } });
  const notice = movedNotice(readParent(record.id) as ParentRecord);
  assert.ok(notice?.includes('machine elsewhere'));
  assert.ok(notice?.includes(record.host), 'and the machine it now runs on');
  mutateParent(record.id, (current) => {
    current.movedNoticeAt = '2026-11-29T01:05:00.000Z';
  });
  assert.equal(movedNotice(readParent(record.id) as ParentRecord), undefined, 'a second start says nothing');
});

test('the crossing carries the archive, so a resume by name still finds an exited child on the destination (issue #447)', async () => {
  process.env['BELLWETHER_HOME'] = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-cross-archive-'));
  writeSession();
  const record = parentRecord();
  const exited = child({ id: 'child-gone', name: 'gone', exitedAt: new Date(Date.now() - 2 * 60 * 60_000).toISOString() });
  archiveChild(record.id, exited, { unreadBrief: false });
  const far = fakeFar();
  const target = fakeTarget();
  await crossParent(deps(far, target), record.id, { machine: 'box', cwd: CWD });
  const list = far.calls.lists[0] as CrossList;
  const archived = list.files.filter((file) => file.role === 'archive').map((file) => path.basename(file.rel)).sort();
  assert.deepEqual(archived, ['child-gone.json', 'index.json'], 'the entry and its index cross with the record');
  const kept = list.files.find((file) => path.basename(file.rel) === 'child-gone.json') as CrossFile;
  const data = Buffer.from(kept.data, 'base64');
  assert.equal(kept.sha256, sha(data), 'the checksum covers the bytes that were rewritten');
  const entry = JSON.parse(data.toString('utf8')) as { child: { host: string } };
  assert.equal(entry.child.host, os.hostname(), "the archived record names this machine where it said local, as the record's children do");
});
