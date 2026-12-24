// Tier 2: agent_teleport between two fake machines (issue #226). A teleport
// starts the agent at the destination, in a directory that exists there,
// resuming its session; proves it alive; and tells it, as a message in its
// session before its first turn, where it came from and where it is now.
//
// The session here is a fake inbox that records each push. A model that takes
// the push sends its read receipt and begins a turn, which herdr on the
// destination reports, as a real adapter and herdr do. herdr records every
// agent.prompt, so a case knows nothing was typed.
import { briefAdded } from '../../src/core/delivery.ts';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { promptPath } from '../../src/core/paths.ts';
import { LOCAL_HOST } from '../../src/core/machine.ts';
import { readParent, updateChild, upsertChild } from '../../src/core/registry.ts';
import type { Inbox } from '../../src/core/send.ts';
import { TeleportFailedError, TeleportRefusedError, teleportChild, teleportLogPath, teleportReply, type TeleportDeps } from '../../src/core/teleport.ts';
import { remoteOps } from '../../src/core/remote.ts';
import { claudeProjectDir } from '../../src/core/transcript.ts';
import { Watcher } from '../../src/core/watcher.ts';
import { runBellwetherTool } from '../../src/integrations/tools.ts';
import type { ChildRecord } from '../../src/core/types.ts';
import { harnessStart, harnessStarts } from '../fixtures/fake-herdr.ts';
import { brokenPi, childRecord, claudeHere, dir, harness, TRANSCRIPT, twoMachines, type Machine, type TwoMachines } from '../fixtures/two-machines.ts';
import { CLAUDE_DRAFT, CLAUDE_EMPTY, TYPED } from '../fixtures/ghost-screens.ts';
import { claudeTree } from '../fixtures/claude-process-tree.ts';
import { piSessionDirName } from '../../src/core/move-plan.ts';

interface Push {
  id: string;
  host: string;
  paneId: string;
  text: string;
  /** How many harness starts the destination's herdr had seen when the push came. */
  startsBefore: number;
}

/** A session that records each push and, when `take` says so, reads it and begins a turn on it. */
function fakeSession(w: TwoMachines, take: boolean): { inbox: Inbox; pushes: Push[] } {
  const pushes: Push[] = [];
  const reads = new Map<string, string>();
  const inbox: Inbox = async (_parentId, child, message) => {
    const m = child.host === 'box' ? w.box : w.here;
    pushes.push({ id: message.id, host: child.host ?? LOCAL_HOST, paneId: child.paneId, text: message.text, startsBefore: harnessStarts(m.herdr).length });
    if (take) {
      setTimeout(() => {
        reads.set(message.id, new Date().toISOString());
        const pane = m.world.panes.get(child.paneId);
        if (pane) pane.agent_status = 'working';
        m.world.emit({ event: 'pane_agent_status_changed', data: { pane_id: child.paneId, agent_status: 'working' } });
      }, 10).unref();
    }
    return { delivered: true, via: 'claude-channel' };
  };
  inbox.read = (_parentId, _childId, messageId, signal) =>
    new Promise<string>((resolve, reject) => {
      const timer = setInterval(() => {
        const at = reads.get(messageId);
        if (at) {
          clearInterval(timer);
          resolve(at);
        }
      }, 5);
      signal.addEventListener('abort', () => {
        clearInterval(timer);
        reject(new Error('aborted'));
      }, { once: true });
    });
  inbox.turnWaitMs = 300;
  return { inbox, pushes };
}

function deps(w: TwoMachines, inbox: Inbox | undefined, inbound?: TeleportDeps['inbound']): TeleportDeps {
  return { ...w.deps, inbox, by: w.parentId, from: 'your parent', ...(inbound ? { inbound } : {}) };
}

function record(w: TwoMachines): ChildRecord | undefined {
  return readParent(w.parentId)?.children.find((entry) => entry.id === 'child-worker');
}

function teleportLog(): Record<string, unknown>[] {
  if (!fs.existsSync(teleportLogPath())) return [];
  return fs.readFileSync(teleportLogPath(), 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line) as Record<string, unknown>);
}

function typed(w: TwoMachines): number {
  return [...w.here.herdr.requests, ...w.box.herdr.requests].filter((request) => request.method === 'agent.prompt').length;
}

test('a live child crosses to the other machine, resumes its session there, and takes the notice as its first input, with nothing typed', async (t) => {
  const w = await twoMachines(t);
  harness(w.here, { claude: '2.1.300' });
  harness(w.box, { claude: '2.1.332' });
  const hereCwd = dir(w.here.user, 'src', 'repo');
  const boxCwd = dir(w.box.user, 'Source', 'repo', 'main');
  claudeHere(w, hereCwd);
  const session = fakeSession(w, true);

  const result = await teleportChild(deps(w, session.inbox), w.parentId, { child: 'worker', machine: 'box', cwd: boxCwd, reason: 'it needs more memory' });

  assert.equal(result.state, 'live');
  assert.deepEqual(result.from, { host: LOCAL_HOST, cwd: hereCwd });
  assert.deepEqual(result.to, { host: 'box', cwd: boxCwd });
  const moved = record(w);
  assert.equal(moved?.id, 'child-worker');
  assert.equal(moved?.host, 'box');
  assert.equal(moved?.cwd, boxCwd);
  assert.match(moved?.paneId ?? '', /^w9:/);
  assert.equal(moved?.exitedAt, undefined);
  assert.equal(moved?.moving, undefined);
  assert.equal(moved?.movedFrom?.host, LOCAL_HOST, 'the relay drains the machine it left once more');
  assert.equal(w.here.world.panes.has('w1:p3'), false, 'the source tab is closed');
  const copied = path.join(w.box.claude, 'projects', claudeProjectDir(fs.realpathSync(boxCwd)), 'sess-1.jsonl');
  assert.equal(result.sessionFile, copied);

  // One push, into the new pane on the destination, after the harness started there.
  assert.equal(session.pushes.length, 1, session.pushes.map((push) => push.text).join('\n---\n'));
  const [notice] = session.pushes;
  assert.equal(notice?.host, 'box');
  assert.equal(notice?.paneId, moved?.paneId);
  assert.ok((notice?.startsBefore ?? 0) >= 1, 'the notice went to a harness already started');
  assert.ok(notice?.text.includes(`teleported from machine ${os.hostname()}, directory ${hereCwd}, to machine box, directory ${boxCwd}`), notice?.text);
  assert.match(notice?.text ?? '', /because it needs more memory/);
  assert.equal(typed(w), 0, 'nothing was typed into a pane');

  // The record says where it went, what it was told, and how Bellwether knows it runs.
  const entry = moved?.teleports?.at(-1);
  assert.equal(entry?.state, 'live');
  assert.equal(entry?.by, w.parentId, 'the record keeps who asked by id, not the phrase the child reads');
  assert.match(notice?.text ?? '', /at your parent's request, because it needs more memory/);
  assert.doesNotMatch(notice?.text ?? '', /claude-code-|pi session/);
  assert.equal(entry?.reason, 'it needs more memory');
  assert.deepEqual(entry?.from, { host: LOCAL_HOST, cwd: hereCwd, paneId: 'w1:p3' });
  assert.deepEqual(entry?.to, { host: 'box', cwd: boxCwd, paneId: moved?.paneId });
  assert.equal(entry?.notice.message, notice?.id);
  assert.ok(entry?.notice.takenAt, JSON.stringify(entry?.notice));
  assert.equal(entry?.notice.undelivered, undefined);
  assert.equal(entry?.alive.proof, 'took-notice');
  assert.equal(result.notice.takenAt, entry?.notice.takenAt);
  const [line] = teleportLog();
  assert.equal(line?.['outcome'], 'teleported');
  assert.equal(line?.['state'], 'live');
  assert.equal(line?.['to'], 'box');
});

test('a stopped child crosses without a stop, starts at the destination at once, and its notice says it was stopped', async (t) => {
  const w = await twoMachines(t);
  harness(w.here, { claude: '2.1.300' });
  harness(w.box, { claude: '2.1.300' });
  const hereCwd = dir(w.here.user, 'src', 'repo');
  const boxCwd = dir(w.box.user, 'repo');
  claudeHere(w, hereCwd, { stopped: true });
  const session = fakeSession(w, true);

  const result = await teleportChild(deps(w, session.inbox), w.parentId, { child: 'worker', machine: 'box', cwd: boxCwd });

  assert.equal(result.state, 'stopped');
  assert.equal(w.here.herdr.requests.filter((request) => request.method === 'tab.close' || request.method === 'pane.close').length, 0, 'a stopped child has nothing to stop');
  const moved = record(w);
  assert.equal(moved?.host, 'box');
  assert.equal(moved?.exitedAt, undefined, 'it runs at the destination now');
  assert.equal(harnessStarts(w.box.herdr).length, 1);
  assert.equal(session.pushes.length, 1);
  assert.match(session.pushes[0]?.text ?? '', /You were stopped/);
  assert.equal(moved?.teleports?.at(-1)?.state, 'stopped');
  assert.equal(typed(w), 0);
});

test('an unread brief rides behind the notice in the same message, so the notice is still the first thing the session reads', async (t) => {
  const w = await twoMachines(t);
  harness(w.here, { claude: '2.1.300' });
  harness(w.box, { claude: '2.1.300' });
  const hereCwd = dir(w.here.user, 'src', 'repo');
  const boxCwd = dir(w.box.user, 'repo');
  claudeHere(w, hereCwd);
  const file = promptPath('child-worker', 1);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, 'Rebase the branch on main.', { mode: 0o600 });
  updateChild(w.parentId, 'child-worker', (entry) => {
    briefAdded(entry, [], { n: 1, file, at: new Date().toISOString() });
  });
  const session = fakeSession(w, true);

  await teleportChild(deps(w, session.inbox), w.parentId, { child: 'worker', machine: 'box', cwd: boxCwd });

  assert.equal(session.pushes.length, 1, 'one message, not two');
  const text = session.pushes[0]?.text ?? '';
  const notice = text.indexOf('teleported from');
  const brief = text.indexOf('Rebase the branch on main.');
  assert.ok(notice >= 0 && brief > notice, text);
});

test('a start that succeeds with a notice the session never takes keeps the agent running at the destination, types nothing, and records the notice as undelivered', async (t) => {
  const w = await twoMachines(t);
  harness(w.here, { claude: '2.1.300' });
  harness(w.box, { claude: '2.1.300' });
  const hereCwd = dir(w.here.user, 'src', 'repo');
  const boxCwd = dir(w.box.user, 'repo');
  claudeHere(w, hereCwd);
  const session = fakeSession(w, false);

  const result = await teleportChild(deps(w, session.inbox), w.parentId, { child: 'worker', machine: 'box', cwd: boxCwd });

  const moved = record(w);
  assert.equal(moved?.host, 'box', 'no rollback: the session is intact and live at the destination');
  assert.equal(moved?.exitedAt, undefined);
  assert.ok(w.box.world.panes.get(moved?.paneId ?? '')?.agent, 'its pane on the destination still runs it');
  assert.equal(typed(w), 0, 'the notice is never typed');
  assert.equal(result.notice.takenAt, undefined);
  assert.match(result.notice.undelivered ?? '', /did not read it and begin a turn on it/);
  const entry = moved?.teleports?.at(-1);
  assert.match(entry?.notice.undelivered ?? '', /did not read it and begin a turn on it/);
  assert.equal(entry?.alive.proof, 'detected', 'herdr saw the session start, which is the weaker proof');
  assert.equal(teleportLog()[0]?.['outcome'], 'teleported-untold');
});

test('a destination start that fails puts a live child back on its source, from its own session, and tells it nothing', async (t) => {
  const refuse = (_world: unknown, request: Parameters<typeof harnessStart>[0]) => (harnessStart(request) !== undefined ? { error: { code: 'agent_start_failed', message: 'claude would not start' } } : undefined);
  const w = await twoMachines(t, { box: refuse });
  harness(w.here, { claude: '2.1.300' });
  harness(w.box, { claude: '2.1.300' });
  const hereCwd = dir(w.here.user, 'src', 'repo');
  claudeHere(w, hereCwd);
  const session = fakeSession(w, true);

  const failure = await teleportChild(deps(w, session.inbox), w.parentId, { child: 'worker', machine: 'box', cwd: dir(w.box.user, 'repo') }).catch((error: unknown) => error);
  assert.ok(failure instanceof TeleportFailedError, String(failure));
  assert.match(failure.message, /rolled it back: worker runs again on this machine in pane w1:p\d+/);
  const back = record(w);
  assert.equal(back?.host, LOCAL_HOST);
  assert.equal(back?.cwd, hereCwd);
  assert.equal(back?.exitedAt, undefined);
  assert.equal(back?.moving, undefined);
  assert.equal(back?.teleports, undefined, 'a teleport that did not happen is not on the record');
  assert.ok(w.here.world.panes.get(back?.paneId ?? '')?.agent, 'the child runs in a new pane on the source');
  assert.equal(session.pushes.length, 0, 'an agent that never left is not told it was teleported');
  assert.equal(teleportLog()[0]?.['outcome'], 'rolled-back');
});

test('a destination start that fails leaves a stopped child stopped, with its record unchanged', async (t) => {
  const refuse = (_world: unknown, request: Parameters<typeof harnessStart>[0]) => (harnessStart(request) !== undefined ? { error: { code: 'agent_start_failed', message: 'claude would not start' } } : undefined);
  const w = await twoMachines(t, { box: refuse });
  harness(w.here, { claude: '2.1.300' });
  harness(w.box, { claude: '2.1.300' });
  const hereCwd = dir(w.here.user, 'src', 'repo');
  const boxCwd = dir(w.box.user, 'repo');
  claudeHere(w, hereCwd, { stopped: true });
  const before = record(w);
  const session = fakeSession(w, true);

  const failure = await teleportChild(deps(w, session.inbox), w.parentId, { child: 'worker', machine: 'box', cwd: boxCwd }).catch((error: unknown) => error);
  assert.ok(failure instanceof TeleportFailedError, String(failure));
  assert.match(failure.message, /claude would not start/);
  assert.match(failure.message, /worker stays stopped on this machine/);
  const after = record(w);
  assert.equal(after?.host, LOCAL_HOST);
  assert.equal(after?.exitedAt, before?.exitedAt);
  assert.equal(after?.cwd, hereCwd);
  assert.equal(after?.moving, undefined);
  assert.equal(harnessStarts(w.here.herdr).length, 0, 'a stopped child is not started on its source');
  assert.equal(fs.existsSync(path.join(w.box.claude, 'projects', claudeProjectDir(fs.realpathSync(boxCwd)), 'sess-1.jsonl')), false, 'the copy at the destination is removed');
  assert.equal(session.pushes.length, 0);
  assert.equal(teleportLog()[0]?.['outcome'], 'abandoned');
});

/** A refused teleport touches nothing: the child still runs where it was, and nothing was copied. */
function untouched(w: TwoMachines): void {
  assert.ok(w.here.world.panes.has('w1:p3'), 'the child still runs');
  assert.equal(w.here.herdr.requests.filter((request) => request.method === 'tab.close').length, 0);
  assert.equal(harnessStarts(w.box.herdr).length, 0);
  assert.equal(fs.existsSync(path.join(w.box.claude, 'projects')), false, 'nothing was copied');
  assert.equal(record(w)?.host, LOCAL_HOST);
  assert.equal(record(w)?.teleports, undefined);
}

test('contract 1: a destination directory that does not exist is refused, and Bellwether does not create it', async (t) => {
  const w = await twoMachines(t);
  harness(w.here, { claude: '2.1.300' });
  harness(w.box, { claude: '2.1.332' });
  claudeHere(w, dir(w.here.user, 'src', 'repo'));
  const missing = path.join(w.box.user, 'nowhere');
  const failure = await teleportChild(deps(w, fakeSession(w, true).inbox), w.parentId, { child: 'worker', machine: 'box', cwd: missing }).catch((error: unknown) => error);
  assert.ok(failure instanceof TeleportRefusedError, String(failure));
  assert.match(failure.message, /nowhere does not exist on machine box/);
  assert.match(failure.message, /Bellwether does not create it/);
  assert.equal(fs.existsSync(missing), false);
  untouched(w);
});

test('contract 2: a destination harness older than the one that wrote the session is refused', async (t) => {
  const w = await twoMachines(t);
  harness(w.here, { claude: '2.1.300' });
  harness(w.box, { claude: '2.1.290' });
  claudeHere(w, dir(w.here.user, 'src', 'repo'));
  const failure = await teleportChild(deps(w, fakeSession(w, true).inbox), w.parentId, { child: 'worker', machine: 'box', cwd: dir(w.box.user, 'repo') }).catch((error: unknown) => error);
  assert.ok(failure instanceof TeleportRefusedError, String(failure));
  assert.match(failure.message, /claude 2\.1\.290 on machine box is older than claude 2\.1\.300/);
  untouched(w);
});

test('contract 3: a destination with no inbound path for the notice is refused before anything moves', async (t) => {
  const w = await twoMachines(t);
  harness(w.here, { claude: '2.1.300' });
  harness(w.box, { claude: '2.1.332' });
  claudeHere(w, dir(w.here.user, 'src', 'repo'));
  const inbound: TeleportDeps['inbound'] = async (host) => (host === 'box' ? 'the Bellwether on machine box runs 0.1.7, which predates relay-message, brought by 0.1.8' : undefined);
  const failure = await teleportChild(deps(w, fakeSession(w, true).inbox, inbound), w.parentId, { child: 'worker', machine: 'box', cwd: dir(w.box.user, 'repo') }).catch((error: unknown) => error);
  assert.ok(failure instanceof TeleportRefusedError, String(failure));
  assert.match(failure.message, /no inbound path into worker's claude-code session on machine box/);
  assert.match(failure.message, /predates relay-message/);
  untouched(w);

  // A caller with no way into any session at all is refused the same way.
  const bare = await teleportChild(deps(w, undefined), w.parentId, { child: 'worker', machine: 'box', cwd: dir(w.box.user, 'repo') }).catch((error: unknown) => error);
  assert.ok(bare instanceof TeleportRefusedError, String(bare));
  assert.match(bare.message, /no inbound path/);
  untouched(w);
});

/** This case's carry deps, with the source's left-behind probe reporting the background jobs given, as a pane tree with another process yields (issue #858). */
function withJobs(d: TeleportDeps, jobs: { pid: number; command: string }[]): TeleportDeps {
  const inner = d.endpointFor;
  return {
    ...d,
    endpointFor: (host) => {
      const end = inner(host);
      if (host !== LOCAL_HOST) return end;
      return {
        ...end,
        probe: async (request) => {
          const result = await end.probe(request);
          return result.leftBehind ? { ...result, leftBehind: { ...result.leftBehind, jobs } } : result;
        },
      };
    },
  };
}

/** Give an adopted child's fake pane a clear input box, which the draft check reads (issue #858). */
function clearBox(w: TwoMachines, paneId = 'w1:p3'): void {
  w.here.world.panes.get(paneId)!.screen = CLAUDE_EMPTY;
}

/** An extra pane of the person's in the tab the adopted child runs in. */
function siblingPane(w: TwoMachines, paneId = 'w1:p5', tabId = 'w1:t3'): void {
  w.here.world.add({ pane_id: paneId, tab_id: tabId, foreground: 'shell' });
}

/** The source pane was never closed: no pane.close or tab.close reached herdr, and the pane still runs. */
function paneUntouched(w: TwoMachines, paneId = 'w1:p3'): void {
  assert.ok(w.here.world.panes.has(paneId), 'the source pane still runs');
  assert.equal(w.here.herdr.requests.filter((request) => request.method === 'pane.close' || request.method === 'tab.close').length, 0, 'nothing was closed');
  assert.equal(record(w)?.host, LOCAL_HOST);
  assert.equal(record(w)?.teleports, undefined);
}

/** A Claude Code child of the parent that runs on box with its transcript there, adopted on that machine (issue #858). */
function claudeOnBox(w: TwoMachines, cwd: string, session = 'sess-1', screen = CLAUDE_EMPTY): string {
  const file = path.join(w.box.claude, 'projects', claudeProjectDir(fs.realpathSync(cwd)), `${session}.jsonl`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, TRANSCRIPT);
  w.box.world.add({ pane_id: 'w9:p3', tab_id: 'w9:t3', agent: 'claude', name: 'worker', agent_status: 'idle', agent_session: { agent: 'claude', kind: 'id', source: 'herdr:claude', value: session }, screen });
  upsertChild(w.parentId, childRecord({ paneId: 'w9:p3', tabId: 'w9:t3', host: 'box', cwd, session: { kind: 'id', value: session }, transcript: file, origin: 'adopt' }));
  return file;
}

test('contract 4: an adopted child alone in its pane teleports without the flag, its pane closes alone, and a second pane in the same tab stays (issue #858)', async (t) => {
  const w = await twoMachines(t);
  harness(w.here, { claude: '2.1.300' });
  harness(w.box, { claude: '2.1.332' });
  const hereCwd = dir(w.here.user, 'src', 'repo');
  const boxCwd = dir(w.box.user, 'repo');
  claudeHere(w, hereCwd, { extra: { origin: 'adopt' } });
  clearBox(w);
  siblingPane(w);
  const session = fakeSession(w, true);

  const result = await teleportChild(deps(w, session.inbox), w.parentId, { child: 'worker', machine: 'box', cwd: boxCwd });

  assert.equal(result.state, 'live');
  assert.deepEqual(result.closedPane, { paneId: 'w1:p3', stayed: 1 });
  const moved = record(w);
  assert.equal(moved?.origin, 'adopt', 'the record keeps how the child came');
  assert.equal(moved?.host, 'box');
  assert.equal(moved?.exitedAt, undefined);
  assert.equal(w.here.world.panes.has('w1:p3'), false, 'the pane it was adopted in is closed');
  assert.ok(w.here.world.panes.has('w1:p5'), 'the other pane of its tab stays open');
  assert.equal(w.here.herdr.requests.filter((request) => request.method === 'tab.close').length, 0, 'the tab its adoption recorded is never closed');
  assert.deepEqual(w.here.herdr.requests.filter((request) => request.method === 'pane.close').map((request) => request.params['pane_id']), ['w1:p3']);
  assert.equal(harnessStarts(w.box.herdr).length, 1, 'the session starts at the destination');
  assert.equal(session.pushes.length, 1, 'and the notice reaches it there');
  assert.match(teleportReply(result).join('\n'), /Pane w1:p3, which Bellwether did not open, was closed on the machine worker left, and 1 other pane of its tab stayed open\./);
});

test('an adopted child alone in its tab closes that tab with its last pane, and the reply says so (issue #858)', async (t) => {
  const w = await twoMachines(t);
  harness(w.here, { claude: '2.1.300' });
  harness(w.box, { claude: '2.1.332' });
  claudeHere(w, dir(w.here.user, 'src', 'repo'), { extra: { origin: 'adopt' } });
  clearBox(w);
  const session = fakeSession(w, true);

  const result = await teleportChild(deps(w, session.inbox), w.parentId, { child: 'worker', machine: 'box', cwd: dir(w.box.user, 'repo') });

  assert.deepEqual(result.closedPane, { paneId: 'w1:p3', stayed: 0 });
  assert.match(teleportReply(result).join('\n'), /Pane w1:p3, which Bellwether did not open, was closed on the machine worker left, and no other pane of its tab stayed open\./);
});

test('an adopted child with no transcript is refused by name, and so is a missing destination directory, with its pane open (issue #858)', async (t) => {
  const w = await twoMachines(t);
  harness(w.here, { claude: '2.1.300' });
  harness(w.box, { claude: '2.1.332' });
  const hereCwd = dir(w.here.user, 'src', 'repo');
  claudeHere(w, hereCwd, { extra: { origin: 'adopt', session: undefined, transcript: undefined } });
  const session = fakeSession(w, true);

  const noSession = await teleportChild(deps(w, session.inbox), w.parentId, { child: 'worker', machine: 'box', cwd: dir(w.box.user, 'repo') }).catch((error: unknown) => error);
  assert.ok(noSession instanceof TeleportRefusedError, String(noSession));
  assert.match(noSession.message, /worker has no recorded session, so there is no conversation to carry across/);
  paneUntouched(w);
  assert.equal(fs.existsSync(path.join(w.box.claude, 'projects')), false, 'nothing was copied');

  // With its transcript, the same child meets the missing destination directory and is refused the same way.
  claudeHere(w, hereCwd, { extra: { origin: 'adopt' } });
  clearBox(w);
  const missing = path.join(w.box.user, 'nowhere');
  const noDir = await teleportChild(deps(w, session.inbox), w.parentId, { child: 'worker', machine: 'box', cwd: missing }).catch((error: unknown) => error);
  assert.ok(noDir instanceof TeleportRefusedError, String(noDir));
  assert.match(noDir.message, /nowhere does not exist on machine box, and Bellwether does not create it/);
  paneUntouched(w);
  assert.equal(fs.existsSync(missing), false);
});

test('an adopted child whose pane reports another session, or runs a foreground that is not the harness, is refused with its pane open (issue #858)', async (t) => {
  const w = await twoMachines(t);
  harness(w.here, { claude: '2.1.300' });
  harness(w.box, { claude: '2.1.332' });
  claudeHere(w, dir(w.here.user, 'src', 'repo'), { extra: { origin: 'adopt' } });
  clearBox(w);
  const boxCwd = dir(w.box.user, 'repo');
  const session = fakeSession(w, true);
  const pane = w.here.world.panes.get('w1:p3')!;

  pane.agent_session = { agent: 'claude', kind: 'id', source: 'herdr:claude', value: 'sess-other' };
  const otherSession = await teleportChild(deps(w, session.inbox), w.parentId, { child: 'worker', machine: 'box', cwd: boxCwd }).catch((error: unknown) => error);
  assert.ok(otherSession instanceof TeleportRefusedError, String(otherSession));
  assert.match(otherSession.message, /herdr on this machine reports session sess-other in pane w1:p3, where worker's record names session sess-1\./);
  assert.match(otherSession.message, /A teleport closes pane w1:p3, which Bellwether did not open, and not the tab its adoption recorded; that tab holds no other pane, so it closes with its last pane\./);
  paneUntouched(w);
  assert.equal(fs.existsSync(path.join(w.box.claude, 'projects')), false, 'nothing was copied');
  pane.agent_session = { agent: 'claude', kind: 'id', source: 'herdr:claude', value: 'sess-1' };

  pane.foreground = 'shell';
  const atPrompt = await teleportChild(deps(w, session.inbox), w.parentId, { child: 'worker', machine: 'box', cwd: boxCwd }).catch((error: unknown) => error);
  assert.ok(atPrompt instanceof TeleportRefusedError, String(atPrompt));
  assert.match(atPrompt.message, /worker's pane w1:p3 on this machine shows a shell in the foreground at its prompt, not the harness/);
  assert.match(atPrompt.message, /Closing that pane would end the other program and could leave the harness alive, while the copy starts on the destination beside a live original\./);
  paneUntouched(w);

  pane.foreground = 'program';
  pane.processArgv = ['tmux', 'attach-session', '-t', 'work'];
  const inside = await teleportChild(deps(w, session.inbox), w.parentId, { child: 'worker', machine: 'box', cwd: boxCwd }).catch((error: unknown) => error);
  assert.ok(inside instanceof TeleportRefusedError, String(inside));
  assert.match(inside.message, /runs `tmux attach-session -t work` in its foreground, which is neither the claude harness binary nor a launcher from the routes file/);
  pane.processArgv = undefined;

  // close_adopted does not lift any of these: they belong to the teleport itself.
  const forced = await teleportChild(deps(w, session.inbox), w.parentId, { child: 'worker', machine: 'box', cwd: boxCwd, closeAdopted: true });
  assert.equal(forced.child.host, 'box', 'the harness in the foreground teleports as before once it is the harness again');
});

test('a loose process in an adopted pane refuses with the pane open, and accept_loss closes the pane and names the process in the reply (issue #858)', async (t) => {
  const w = await twoMachines(t);
  harness(w.here, { claude: '2.1.300' });
  harness(w.box, { claude: '2.1.332' });
  const hereCwd = dir(w.here.user, 'src', 'repo');
  claudeHere(w, hereCwd, { extra: { origin: 'adopt' } });
  clearBox(w);
  siblingPane(w);
  const boxCwd = dir(w.box.user, 'repo');
  const session = fakeSession(w, true);
  const carry = withJobs(deps(w, session.inbox), [{ pid: 230, command: 'npm test' }]);

  const refused = await teleportChild(carry, w.parentId, { child: 'worker', machine: 'box', cwd: boxCwd }).catch((error: unknown) => error);
  assert.ok(refused instanceof TeleportRefusedError, String(refused));
  assert.match(refused.message, /worker runs a background job on this machine: process 230 \(`npm test`\)\./);
  assert.match(refused.message, /Or pass accept_loss to move anyway\. Closing pane w1:p3, which Bellwether did not open, ends that process with it too\. A teleport closes pane w1:p3, which Bellwether did not open, and not the tab its adoption recorded: the other 1 pane of that tab stays open\./);
  paneUntouched(w);

  const result = await teleportChild(carry, w.parentId, { child: 'worker', machine: 'box', cwd: boxCwd, acceptLoss: true });
  assert.equal(result.child.host, 'box');
  assert.deepEqual(result.closedPane, { paneId: 'w1:p3', stayed: 1, processes: ['process 230 (`npm test`)'] });
  assert.equal(w.here.world.panes.has('w1:p3'), false);
  assert.ok(w.here.world.panes.has('w1:p5'), 'the other pane of its tab stays open');
  assert.match(teleportReply(result).join('\n'), /Pane w1:p3, which Bellwether did not open, was closed on the machine worker left as accept_loss asked, which ended process 230 \(`npm test`\) in the pane's tree, and 1 other pane of its tab stayed open\./);
});

test("a teleport goes ahead beside the harness's own status line, and still refuses a background task the session started", async (t) => {
  let pane: { shell_pid: number; foreground_process_group_id: number } | undefined;
  const w = await twoMachines(t, { here: (_world, request) => (request.method === 'pane.process_info' && pane ? { result: { type: 'process_info', process_info: pane } } : undefined) });
  harness(w.here, { claude: '2.1.300' });
  harness(w.box, { claude: '2.1.332' });
  claudeHere(w, dir(w.here.user, 'src', 'repo'));
  const boxCwd = dir(w.box.user, 'repo');
  const session = fakeSession(w, true);

  const busy = await claudeTree(t, w.root, 'child-worker', [
    { name: 'footer', as: 'status-line', command: 'sleep 302' },
    { name: 'job', as: 'background-task', command: 'sleep 300' },
  ]);
  pane = busy.pane;
  const refused = await teleportChild(deps(w, session.inbox), w.parentId, { child: 'worker', machine: 'box', cwd: boxCwd }).catch((error: unknown) => error);
  assert.ok(refused instanceof TeleportRefusedError, String(refused));
  assert.ok(refused.message.includes(`worker runs a background job on this machine: process ${busy.pids['job']} (\`sleep 300\`).`), refused.message);
  assert.doesNotMatch(refused.message, /sleep 302/, 'the status line is the harness\'s own');
  untouched(w);

  // The task ended, and the status line alone still runs.
  process.kill(-busy.pane.shell_pid, 'SIGKILL');
  pane = (await claudeTree(t, dir(w.root, 'second'), 'child-worker', [{ name: 'footer', as: 'status-line', command: 'sleep 302' }])).pane;
  const result = await teleportChild(deps(w, session.inbox), w.parentId, { child: 'worker', machine: 'box', cwd: boxCwd });
  assert.equal(result.child.host, 'box');
  assert.deepEqual(result.leftBehind, []);
});

test('unsent text in an adopted pane refuses, and close_adopted: true closes the pane and quotes the draft it discarded (issue #858)', async (t) => {
  const w = await twoMachines(t);
  harness(w.here, { claude: '2.1.300' });
  harness(w.box, { claude: '2.1.332' });
  const hereCwd = dir(w.here.user, 'src', 'repo');
  claudeHere(w, hereCwd, { extra: { origin: 'adopt' } });
  const pane = w.here.world.panes.get('w1:p3')!;
  pane.screen = CLAUDE_DRAFT;
  pane.draft = TYPED;
  const boxCwd = dir(w.box.user, 'repo');
  const session = fakeSession(w, true);

  const refused = await teleportChild(deps(w, session.inbox), w.parentId, { child: 'worker', machine: 'box', cwd: boxCwd }).catch((error: unknown) => error);
  assert.ok(refused instanceof TeleportRefusedError, String(refused));
  assert.match(refused.message, /worker's input box in pane w1:p3 on this machine holds text nobody sent, and closing the pane would throw it away\./);
  assert.match(refused.message, /Bellwether never types into a box that shows text: its owner sends or clears that text in the pane on that machine, or you pass close_adopted: true to close the pane anyway\./);
  assert.match(refused.message, /that tab holds no other pane, so it closes with its last pane\.$/);
  paneUntouched(w);
  assert.equal(pane.screen, CLAUDE_DRAFT, 'the text is still in the box');

  const result = await teleportChild(deps(w, session.inbox), w.parentId, { child: 'worker', machine: 'box', cwd: boxCwd, closeAdopted: true });
  assert.equal(result.child.host, 'box');
  assert.deepEqual(result.closedPane, { paneId: 'w1:p3', stayed: 0, draft: TYPED });
  assert.equal(w.here.world.panes.has('w1:p3'), false);
  assert.match(teleportReply(result).join('\n'), new RegExp(`Pane w1:p3, which Bellwether did not open, was closed on the machine worker left as close_adopted asked, which discarded the unsent draft in its input box \\("${TYPED}"\\), and no other pane of its tab stayed open\\.`));
});

test('a destination start that fails puts an adopted child back on the source, in a new tab under the same child id (issue #858)', async (t) => {
  const refuse = (_world: unknown, request: Parameters<typeof harnessStart>[0]) => (harnessStart(request) !== undefined ? { error: { code: 'agent_start_failed', message: 'claude would not start' } } : undefined);
  const w = await twoMachines(t, { box: refuse });
  harness(w.here, { claude: '2.1.300' });
  harness(w.box, { claude: '2.1.332' });
  const hereCwd = dir(w.here.user, 'src', 'repo');
  claudeHere(w, hereCwd, { extra: { origin: 'adopt' } });
  clearBox(w);
  const session = fakeSession(w, true);

  const failure = await teleportChild(deps(w, session.inbox), w.parentId, { child: 'worker', machine: 'box', cwd: dir(w.box.user, 'repo') }).catch((error: unknown) => error);
  assert.ok(failure instanceof TeleportFailedError, String(failure));
  assert.match(failure.message, /rolled it back: worker runs again on this machine in pane w1:p\d+/);
  const back = record(w);
  assert.equal(back?.id, 'child-worker', 'the child keeps its id');
  assert.equal(back?.host, LOCAL_HOST);
  assert.equal(back?.cwd, hereCwd);
  assert.equal(back?.exitedAt, undefined);
  assert.equal(back?.session?.value, 'sess-1', 'it resumes from its session on the source');
  assert.ok(back?.launchedAt, 'it runs in a tab Bellwether opened now, so it is held as started');
  assert.ok(w.here.world.panes.get(back?.paneId ?? '')?.agent, 'the child runs in a new pane on the source');
  assert.equal(back?.teleports, undefined, 'a teleport that did not happen is not on the record');
  assert.equal(session.pushes.length, 0, 'an agent that never left is not told it was teleported');
  assert.equal(teleportLog()[0]?.['outcome'], 'rolled-back');
});

test('a claimed child on another machine teleports by default, and meets the same pane checks there (issue #858)', async (t) => {
  const w = await twoMachines(t);
  harness(w.here, { claude: '2.1.300' });
  harness(w.box, { claude: '2.1.300' });
  const boxCwd = dir(w.box.user, 'src', 'repo');
  const hereDest = dir(w.here.user, 'src', 'moved');
  claudeOnBox(w, boxCwd, 'sess-1', CLAUDE_DRAFT);
  const session = fakeSession(w, true);

  // Unsent text on the far pane refuses, read on that machine.
  const refused = await teleportChild(deps(w, session.inbox), w.parentId, { child: 'worker', machine: 'local', cwd: hereDest }).catch((error: unknown) => error);
  assert.ok(refused instanceof TeleportRefusedError, String(refused));
  assert.match(refused.message, /worker's input box in pane w9:p3 on machine box holds text nobody sent/);
  assert.ok(w.box.world.panes.has('w9:p3'), 'the far pane stays open');
  assert.equal(w.box.herdr.requests.filter((request) => request.method === 'pane.close' || request.method === 'tab.close').length, 0, 'nothing was closed on box');

  // With the flag the checks pass and the far pane closes alone, while the tab stays.
  w.box.world.add({ pane_id: 'w9:p5', tab_id: 'w9:t3', foreground: 'shell' });
  w.box.world.panes.get('w9:p3')!.screen = CLAUDE_EMPTY;
  const result = await teleportChild(deps(w, session.inbox), w.parentId, { child: 'worker', machine: 'local', cwd: hereDest });
  const moved = record(w);
  assert.equal(moved?.host, LOCAL_HOST);
  assert.equal(moved?.origin, 'adopt', 'the record keeps how the child came');
  assert.equal(moved?.cwd, hereDest);
  assert.deepEqual(result.closedPane, { paneId: 'w9:p3', stayed: 1 });
  assert.equal(w.box.world.panes.has('w9:p3'), false, 'the far pane is closed');
  assert.ok(w.box.world.panes.has('w9:p5'), 'the other pane of its tab stays open');
  assert.equal(w.box.herdr.requests.filter((request) => request.method === 'tab.close').length, 0);
  assert.equal(session.pushes.length, 1);
  assert.match(teleportReply(result).join('\n'), /Pane w9:p3, which Bellwether did not open, was closed on the machine worker left, and 1 other pane of its tab stayed open\./);
});

test('agent_teleport through the tool list replies first with whether the child was told, then with what crossed and what stayed', async (t) => {
  const w = await twoMachines(t);
  harness(w.here, { claude: '2.1.300' });
  harness(w.box, { claude: '2.1.300' });
  claudeHere(w, dir(w.here.user, 'src', 'repo'), { stopped: true });
  updateChild(w.parentId, 'child-worker', (entry) => {
    entry.bareModel = 'example-model-a';
  });
  const boxCwd = dir(w.box.user, 'repo');
  const session = fakeSession(w, true);
  const watcher = new Watcher({ client: w.here.client, clientFor: w.deps.clientFor, parentId: w.parentId, onEntries: () => {} });
  const resolve = async (label: string) => ({ id: label, label, target: label, session: 'default', enabled: true });
  const reply = await runBellwetherTool(
    { client: w.here.client, clientFor: w.deps.clientFor, parentId: w.parentId, watcher, remote: remoteOps(resolve), endpointFor: w.deps.endpointFor, knownHosts: w.deps.knownHosts, inbox: session.inbox },
    'agent_teleport',
    { child: 'worker', cwd: boxCwd, reason: 'the old machine is going down' },
  );
  const [first, ...rest] = reply.split('\n');
  assert.match(first ?? '', /^worker teleported from this machine to machine box, as the same child child-worker, .* its model read the notice and began a turn on it/);
  assert.match(rest.join('\n'), /worker was stopped on this machine, which agent_move refuses, and it runs now/);
  assert.match(rest.join('\n'), /The worktree, the shell jobs and any file outside the session stayed on this machine/);
  assert.match(session.pushes[0]?.text ?? '', /because the old machine is going down/);
  assert.match(rest.join('\n'), /^worker started on model example-model-a\. That model came from its Bellwether record/m);
  assert.equal(record(w)?.host, 'box');
});

test('a first notice copy that never enters the session is sent again, and the copy the session takes is its first input, with nothing before it', async (t) => {
  const w = await twoMachines(t);
  harness(w.here, { claude: '2.1.300' });
  harness(w.box, { claude: '2.1.300' });
  claudeHere(w, dir(w.here.user, 'src', 'repo'));
  const boxCwd = dir(w.box.user, 'repo');
  // The adapter receives every push, but the first never reaches the model,
  // as the real crossing saw: no read receipt and no turn for it.
  const pushes: Push[] = [];
  const entered: string[] = [];
  const reads = new Map<string, string>();
  const inbox: Inbox = async (_parentId, child, message) => {
    pushes.push({ id: message.id, host: child.host ?? LOCAL_HOST, paneId: child.paneId, text: message.text, startsBefore: harnessStarts(w.box.herdr).length });
    if (pushes.length > 1) {
      setTimeout(() => {
        entered.push(message.id);
        reads.set(message.id, new Date().toISOString());
        w.box.world.emit({ event: 'pane_agent_status_changed', data: { pane_id: child.paneId, agent_status: 'working' } });
      }, 10).unref();
    }
    return { delivered: true, via: 'claude-channel' };
  };
  inbox.read = (_parentId, _childId, messageId, signal) =>
    new Promise<string>((resolve, reject) => {
      const timer = setInterval(() => {
        const at = reads.get(messageId);
        if (at) {
          clearInterval(timer);
          resolve(at);
        }
      }, 5);
      signal.addEventListener('abort', () => {
        clearInterval(timer);
        reject(new Error('aborted'));
      }, { once: true });
    });
  inbox.turnWaitMs = 300;

  const result = await teleportChild(deps(w, inbox), w.parentId, { child: 'worker', machine: 'box', cwd: boxCwd });

  assert.equal(pushes.length, 2, 'the notice went once more after the first copy was not taken');
  assert.ok(pushes.every((push) => /teleported from/.test(push.text)), 'both copies are the notice');
  // The property: the first input the session takes is the notice, and nothing entered before it.
  assert.deepEqual(entered, [pushes[1]?.id]);
  assert.equal(result.notice.message, pushes[1]?.id, 'the record names the copy the session took');
  assert.ok(result.notice.takenAt);
  assert.equal(record(w)?.teleports?.at(-1)?.alive.proof, 'took-notice');
  assert.equal(typed(w), 0, 'neither copy was typed');
});

// The model a teleport runs a pi child on at the destination. A pair the
// destination does not offer used to be a wall: the refusal named the pair the
// session used and told the person to add it there, and a machine whose pi has
// no CLI to add one cannot. The requester knows the nearest equivalent, so the
// requester names it, and Bellwether never picks one on its own.
const FRONTIER = 'example-hosted/deepseek-v4.1-frontier';
const FLASH = 'example-hosted/deepseek-v4.1-flash';
const SMALL = 'example-other/small';

/** A pi child on this machine, idle in pane w1:p4, whose session last used `pair`. */
function piHere(w: TwoMachines, cwd: string, pair: string, options: { stopped?: boolean; extra?: Partial<ChildRecord> } = {}): string {
  const name = '2026-11-16T01-38-19-939Z_01a1e201.jsonl';
  const file = path.join(dir(w.here.pi, 'sessions', piSessionDirName(cwd)), name);
  const slash = pair.indexOf('/');
  const provider = pair.slice(0, slash);
  const model = pair.slice(slash + 1);
  fs.writeFileSync(file, [JSON.stringify({ type: 'session', version: 3, id: '01a1e201', cwd }), JSON.stringify({ type: 'model_change', provider, modelId: model }), '{"type":"message","message":{"role":"assistant","content":"done so far"}}', ''].join('\n'));
  if (!options.stopped) w.here.world.add({ pane_id: 'w1:p4', tab_id: 'w1:t4', agent: 'pi', name: 'worker', agent_status: 'idle', agent_session: { agent: 'pi', kind: 'path', source: 'herdr:pi', value: file } });
  const stopped = options.stopped ? { exitedAt: new Date(Date.now() - 60_000).toISOString(), lastStatus: 'done' as const } : {};
  upsertChild(w.parentId, childRecord({ kind: 'pi', harness: 'pi', paneId: 'w1:p4', tabId: 'w1:t4', cwd, session: { kind: 'path', value: file }, model: { provider, id: model, source: 'session' }, ...stopped, ...options.extra }));
  return file;
}

/** The provider and model a harness was started with on a machine. */
function startPair(m: Machine): [string | undefined, string | undefined] {
  const [start] = harnessStarts(m.herdr);
  const args = start?.args ?? [];
  return [args[args.indexOf('--provider') + 1], args[args.indexOf('--model') + 1]];
}

test('a pi pair the destination does not offer is refused with the pairs it does offer, and a model_map runs the child on the pair the caller names', async (t) => {
  const w = await twoMachines(t);
  harness(w.here, { pi: '1.6.1', models: [FRONTIER] });
  // The destination offers this provider's cheaper tier and another provider, but not the pair the session used.
  harness(w.box, { pi: '1.6.1', models: [FLASH, SMALL] });
  const hereCwd = dir(w.here.user, 'Source', 'repo', 'main');
  const boxCwd = dir(w.box.user, 'Source', 'repo', 'main');
  piHere(w, hereCwd, FRONTIER);
  const session = fakeSession(w, true);

  const refused = await teleportChild(deps(w, session.inbox), w.parentId, { child: 'worker', machine: 'box', cwd: boxCwd }).catch((error: unknown) => error);
  assert.ok(refused instanceof TeleportRefusedError, String(refused));
  assert.match(refused.message, /worker uses the pi provider and model example-hosted\/deepseek-v4\.1-frontier, which machine box does not offer/);
  assert.match(refused.message, /Bellwether does not pick another/);
  assert.match(refused.message, /Machine box offers example-hosted\/deepseek-v4\.1-flash, example-other\/small/);
  assert.match(refused.message, /Pass model_map/);
  // Refused is untouched: nothing copied, nothing started, nothing stopped.
  assert.ok(w.here.world.panes.has('w1:p4'), 'the child still runs where it was');
  assert.equal(harnessStarts(w.box.herdr).length, 0);
  assert.equal(fs.existsSync(path.join(w.box.pi, 'sessions')), false, 'nothing was copied');
  assert.equal(record(w)?.host, LOCAL_HOST);

  // With the map, the child starts on the pair the caller named, and the
  // substitution is on its record, in its notice, in the reply and in the log.
  const result = await teleportChild(deps(w, session.inbox), w.parentId, { child: 'worker', machine: 'box', cwd: boxCwd, modelMap: { [FRONTIER]: FLASH } });
  assert.deepEqual(result.model, { from: FRONTIER, to: FLASH });
  const moved = record(w);
  assert.equal(moved?.host, 'box');
  assert.equal(moved?.model?.provider, 'example-hosted');
  assert.equal(moved?.model?.id, 'deepseek-v4.1-flash');
  assert.deepEqual(moved?.modelChanges?.map((change) => [change.from, change.to, change.by]), [[FRONTIER, FLASH, w.parentId]]);
  assert.deepEqual(moved?.teleports?.at(-1)?.model, { from: FRONTIER, to: FLASH });
  assert.deepEqual(startPair(w.box), ['example-hosted', 'deepseek-v4.1-flash'], 'the resumed session started on the mapped pair');
  const [line] = teleportLog();
  assert.deepEqual(line?.['model'], { from: FRONTIER, to: FLASH });
  const notice = session.pushes[0]?.text ?? '';
  assert.match(notice, /Your session ran on example-hosted\/deepseek-v4\.1-frontier before, and it runs here on example-hosted\/deepseek-v4\.1-flash/);
  assert.match(notice, /chose example-hosted\/deepseek-v4\.1-flash in its place/);
});

test('a child that now runs on another model says so in agent_list and in the teleport reply, so a person reads the substitution afterwards', async (t) => {
  const w = await twoMachines(t);
  harness(w.here, { pi: '1.6.1', models: [FRONTIER] });
  harness(w.box, { pi: '1.6.1', models: [FLASH, SMALL] });
  piHere(w, dir(w.here.user, 'Source', 'repo', 'main'), FRONTIER);
  const boxCwd = dir(w.box.user, 'Source', 'repo', 'main');
  const session = fakeSession(w, true);
  const watcher = new Watcher({ client: w.here.client, clientFor: w.deps.clientFor, parentId: w.parentId, onEntries: () => {} });
  const resolve = async (label: string) => ({ id: label, label, target: label, session: 'default', enabled: true });
  const ctx = { client: w.here.client, clientFor: w.deps.clientFor, parentId: w.parentId, watcher, remote: remoteOps(resolve), endpointFor: w.deps.endpointFor, knownHosts: w.deps.knownHosts, inbox: session.inbox };

  const reply = await runBellwetherTool(ctx, 'agent_teleport', { child: 'worker', cwd: boxCwd, model_map: { [FRONTIER]: FLASH } });
  assert.match(reply, new RegExp(`worker left its session running on ${FRONTIER.replace(/[./]/g, '\\$&')}, and it runs there on ${FLASH.replace(/[./]/g, '\\$&')}`));
  assert.match(reply, /The change is on the child's record and in teleport\.log/);

  const list = await runBellwetherTool(ctx, 'agent_list', {});
  assert.match(list, new RegExp(`pi \\(example-hosted/deepseek-v4\\.1-flash\\), mapped from ${FRONTIER.replace(/[./]/g, '\\$&')}`), list);
  assert.match(list, /Model changes a teleport made:/);
  assert.match(list, new RegExp(`worker ran on ${FRONTIER.replace(/[./]/g, '\\$&')} and a teleport put it on ${FLASH.replace(/[./]/g, '\\$&')} at `));
});

test('every preflight refusal arrives in one answer, in a fixed order, so a person fixes the list once instead of meeting the next refusal on the next try', async (t) => {
  const w = await twoMachines(t);
  harness(w.here, { pi: '1.6.1', models: [FRONTIER] });
  harness(w.box, { pi: '1.6.1', models: [FLASH] });
  // Unsent text in the source pane of an adopted child (pane), a directory that
  // does not exist at the destination (cwd), and a pair it does not offer
  // (model): three different repairs, once.
  piHere(w, dir(w.here.user, 'Source', 'repo', 'main'), FRONTIER, { extra: { origin: 'adopt' } });
  w.here.world.panes.get('w1:p4')!.screen = CLAUDE_DRAFT;
  const session = fakeSession(w, true);
  const missing = path.join(w.box.user, 'nowhere');

  const refused = await teleportChild(deps(w, session.inbox), w.parentId, { child: 'worker', machine: 'box', cwd: missing }).catch((error: unknown) => error);
  assert.ok(refused instanceof TeleportRefusedError, String(refused));
  assert.deepEqual(refused.reasons.length, 3, refused.message);
  assert.match(refused.reasons[0] ?? '', /input box in pane w1:p4 on this machine holds text nobody sent/);
  assert.match(refused.reasons[1] ?? '', /nowhere does not exist on machine box/);
  assert.match(refused.reasons[2] ?? '', /does not offer/);
  // The message keeps that order, so a reader fixes them top to bottom.
  const lines = refused.message.split('\n').filter((line) => line.startsWith('- '));
  assert.deepEqual(lines.map((line) => (/input box/.test(line) ? 'pane' : /nowhere/.test(line) ? 'cwd' : 'model')), ['pane', 'cwd', 'model']);
  assert.equal(fs.existsSync(missing), false);
  assert.equal(harnessStarts(w.box.herdr).length, 0);
});

test('a harness probe that could not run its own program is refused as a probe failure, and says nothing about the session', async (t) => {
  const w = await twoMachines(t);
  harness(w.here, { pi: '1.6.1', models: [FRONTIER] });
  harness(w.box, { pi: '1.6.1', models: [FRONTIER] });
  // The destination's `pi` starts a program that is not there, as an install
  // whose first line is `env node` does where node is not on PATH.
  brokenPi(w.box);
  piHere(w, dir(w.here.user, 'Source', 'repo', 'main'), FRONTIER, { stopped: true });
  const session = fakeSession(w, true);

  const refused = await teleportChild(deps(w, session.inbox), w.parentId, { child: 'worker', machine: 'box', cwd: dir(w.box.user, 'Source', 'repo', 'main') }).catch((error: unknown) => error);
  assert.ok(refused instanceof TeleportRefusedError, String(refused));
  assert.match(refused.message, /The probe of pi on machine box failed/);
  assert.match(refused.message, /is there, but the program it starts, example-missing-runner, did not run/);
  assert.match(refused.message, /Put example-missing-runner on PATH in the environment that runs Bellwether on machine box/);
  assert.match(refused.message, /This says nothing about the session/);
  // It is a probe failure, not an old harness and not a model the destination lacks.
  assert.doesNotMatch(refused.message, /did not report a version/);
  assert.doesNotMatch(refused.message, /older than/);
  assert.doesNotMatch(refused.message, /could not list pi's models/);
  assert.equal(harnessStarts(w.box.herdr).length, 0);
});
