// Tier 1: one tick of a scheduled job (docs/design/scheduled-spawns.md, "Each
// tick", "Liveness, made exact", "Delivering a tick" and "Spawning", issue
// #629). Each case hands the decision its own registry records, connections,
// herdr and spawn, so every row of the liveness table meets the code at the
// moment the design names, including a daemon that stopped between a spawn and
// the record that names its child.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type { HerdrClient, HerdrPane } from '../../src/core/herdr-client.ts';
import { addJob, endJob, recordTick, markPending, HOLD_NOTICE_MS } from '../../src/core/schedules.ts';
import { messagePushed, messageSending } from '../../src/core/delivery.ts';
import { emptyParent, readParent, saveParent, updateChild, upsertChild } from '../../src/core/registry.ts';
import { runJobTick, tickMessageId, tickText, jobBrief, stillUnread, childName, MESSAGE_ANSWER_MS, type TickDeps } from '../../src/core/schedule-tick.ts';
import { scheduleLines } from '../../src/core/schedule-report.ts';
import { openStore } from '../../src/core/store/index.ts';
import type { Store } from '../../src/core/store/interface.ts';
import type { JobDraft, JobRecord, TickWindow } from '../../src/core/schedule-types.ts';
import type { ChildRecord, ChildMessage, ParentRecord } from '../../src/core/types.ts';
import type { Liveness } from '../../src/core/ancestry.ts';
import { Watcher } from '../../src/core/watcher.ts';
import { writeReport } from '../../src/core/report.ts';
import { parseScreen } from '../../src/core/screen.ts';
import { scheduleDeps } from '../../src/daemon/schedule-act.ts';
import { typedLaunchStub } from '../fixtures/typed-launch.ts';
import { promptsDir } from '../../src/core/paths.ts';
import { messageRead } from '../../src/core/delivery.ts';
import { cronRemove } from '../../src/integrations/cron-tools.ts';
import { endOwnedJobs, settleEnd } from '../../src/core/schedule-end.ts';

/** Mark a message read the way an adapter's receipt does. */
function deliveryRead(message: ChildMessage, at: string): void {
  messageRead({ messages: [message] } as ChildRecord, message.id, at);
}

const AT = Date.parse('2026-12-04T15:00:00.000Z');
const HOUR = 3_600_000;

function scratch(): string {
  return fs.mkdtempSync(path.join(process.env['TMPDIR'] ?? '/tmp', 'bellwether-tick-'));
}

let owners = 0;
/** A parent record of its own for one case, so no case reads another's registry. */
function newOwner(): ParentRecord {
  owners += 1;
  return saveParent(emptyParent('pi', `tick-owner-${owners}`, '/work', { host: 'local', herdrSocket: '/scratch/owner-herdr.sock' }));
}

function draft(owner: string, extra: Partial<JobDraft> = {}): JobDraft {
  return {
    name: 'nightly-triage',
    owner,
    schedule: { every: '1h' },
    until: '2026-12-31T23:59:00.000Z',
    spawn: { kind: 'pi', cwd: '/work/main' },
    brief: 'Triage the issues opened since your last tick.',
    retireWhen: 'the issue list holds no untriaged issue',
    tickText: 'Triage what arrived since the last tick.',
    ...extra,
  };
}

/** A child record as a spawn writes it, before herdr has reported anything. */
function child(id: string, extra: Partial<ChildRecord> = {}): ChildRecord {
  return {
    id,
    name: id,
    kind: 'pi',
    harness: 'pi',
    paneId: `w1:${id}`,
    host: 'local',
    origin: 'spawn',
    startedAt: new Date(AT).toISOString(),
    lastStatus: 'idle',
    statusChangedAt: new Date(AT).toISOString(),
    lastBusyAt: new Date(AT).toISOString(),
    depth: 1,
    session: { kind: 'path', value: `/sessions/${id}.jsonl` },
    ...extra,
  };
}

function pane(session: string): HerdrPane {
  return { paneId: 'w1:holder', workspaceId: 'w1', agent: 'pi', agentSessionId: session } as HerdrPane;
}

type HerdrAnswer = 'running' | 'empty' | 'silent';

/** What herdr's `pane.process_info` says runs in the foreground of a pane, or `silent` for no answer. */
type Foreground = 'shell' | 'program' | 'silent';

interface Space {
  store: Store;
  owner: ParentRecord;
  connected: { parentId: string; childId?: string; connectedAt: string }[];
  watched: string[];
  answer: HerdrAnswer;
  /** The panes herdr lists, in place of the ones `answer` gives. */
  panes?: HerdrPane[];
  /** What runs in the foreground of a pane herdr lists with no agent. */
  foreground?: Foreground;
  spawns: { name: string; tick: number; brief: string }[];
  sends: { id: string; text: string }[];
  notices: { kind: string; receipt: string; text: string }[];
  /** Whether the child a spawn starts sends a report before it ends. */
  reports?: boolean;
  /** The clock the daemon reads, which a tick moves to the moment it runs. */
  at: number;
  deps: TickDeps;
}

function depsFor(space: Omit<Space, 'deps'>): TickDeps {
  return {
    store: space.store,
    now: () => space.at,
    parents: () => [readParent(space.owner.id) ?? space.owner],
    liveness: (): Liveness => ({ connected: space.connected, watched: space.watched }),
    clientFor: async () => {
      if (space.answer === 'silent') throw new Error('herdr on this machine did not answer');
      const panes = space.panes ?? (space.answer === 'running' ? [pane('pi-holder-session')] : []);
      return {
        paneList: async () => panes,
        agentList: async () => panes.filter((entry) => entry.agent),
        workspaceList: async () => [],
        request: async (method: string, params: Record<string, unknown>) => {
          if (method !== 'pane.process_info') throw new Error(`the tick asked herdr for ${method}`);
          if (space.foreground === 'silent' || space.foreground === undefined) throw new Error('herdr did not answer pane.process_info');
          return { type: 'pane_process_info', process_info: { pane_id: params['pane_id'], shell_pid: 900_000, foreground_process_group_id: space.foreground === 'shell' ? 900_000 : 900_001 } };
        },
      } as unknown as HerdrClient;
    },
    archived: (ownerId, childId) => {
      const record = readParent(ownerId);
      return record?.children.some((entry) => entry.id === childId) ? undefined : undefined;
    },
    spawn: async (request) => {
      space.spawns.push({ name: request.name, tick: request.tick, brief: jobBrief(request.job, request.tick) });
      const started = child(`c-new-${space.spawns.length}`, { name: request.name, startedAt: new Date(AT).toISOString() });
      upsertChild(space.owner.id, started);
      return { childId: started.id, session: started.session?.value };
    },
    send: async (request) => {
      space.sends.push({ id: request.id, text: request.text });
      updateChild(space.owner.id, request.child!.id, (entry) => {
        messageSending(entry, { id: request.id, at: new Date(AT).toISOString(), text: request.text, from: 'Bellwether, at the scheduled job nightly-triage' });
        messagePushed(entry, request.id, 'pi-message');
      });
      return 'pushed';
    },
    notify: (notice) => space.notices.push({ kind: notice.kind, receipt: notice.receipt, text: notice.text }),
  };
}

function space(options: { answer?: HerdrAnswer; child?: Partial<ChildRecord>; panes?: HerdrPane[]; foreground?: Foreground } = {}): Space {
  const store = openStore(scratch());
  const owner = newOwner();
  const base: Omit<Space, 'deps'> = {
    store, owner, connected: [], watched: [], answer: options.answer ?? 'empty', spawns: [], sends: [], notices: [], at: AT,
    ...(options.panes ? { panes: options.panes } : {}),
    ...(options.foreground ? { foreground: options.foreground } : {}),
  };
  const built = { ...base, deps: undefined as unknown as TickDeps };
  built.deps = depsFor(built);
  return built as Space;
}

function window(job: JobRecord, at = AT): TickWindow {
  return { dueAt: Date.parse(job.nextDueAt), covers: 1 };
}

/** Run one tick as the clock does, at its due time: the decision, then the record it leaves. */
async function tick(space: Space, job: JobRecord, at?: number): Promise<JobRecord> {
  const due = space.store.job(job.id) ?? job;
  const when = at ?? Date.parse(due.nextDueAt);
  space.at = when;
  const outcome = await runJobTick(space.deps, due, window(due, when));
  return recordTick(space.store, job.id, { ...outcome, now: when });
}

test('each row of the liveness table decides what the design says', async () => {
  // connected: the child's adapter holds a connection.
  {
    const run = space();
    const job = addJob(run.store, draft(run.owner.id), AT);
    upsertChild(run.owner.id, child('c-1'));
    run.store.updateJob(job.id, (record) => ({ ...record, current: { childId: 'c-1', spawnedAt: new Date(AT).toISOString(), tick: 1 }, pending: null }));
    run.connected.push({ parentId: run.owner.id, childId: 'c-1', connectedAt: new Date(AT).toISOString() });
    const after = await tick(run, job);
    assert.equal(after.history.at(-1)?.action, 'delivered', 'connected delivers');
    assert.equal(after.history.at(-1)?.evidence, 'connected, and the message went as pushed');
    assert.equal(run.spawns.length, 0);
  }
  // watched: the parent's service watches the pane.
  {
    const run = space();
    const job = addJob(run.store, draft(run.owner.id), AT);
    upsertChild(run.owner.id, child('c-1'));
    run.store.updateJob(job.id, (record) => ({ ...record, current: { childId: 'c-1', spawnedAt: new Date(AT).toISOString(), tick: 1 } }));
    run.watched.push(run.owner.id);
    assert.equal((await tick(run, job)).history.at(-1)?.action, 'delivered', 'watched delivers');
  }
  // exited: the record holds an exit, so the tick starts the next agent.
  {
    const run = space();
    const job = addJob(run.store, draft(run.owner.id), AT);
    upsertChild(run.owner.id, child('c-1', { exitedAt: new Date(AT - 1000).toISOString() }));
    run.store.updateJob(job.id, (record) => ({ ...record, current: { childId: 'c-1', spawnedAt: new Date(AT - HOUR).toISOString(), tick: 1 } }));
    const after = await tick(run, job);
    assert.equal(after.history.at(-1)?.action, 'spawned', 'an exit spawns');
    assert.match(after.history.at(-1)?.evidence ?? '', /^exited at /);
    assert.equal(run.spawns[0]?.name, 'nightly-triage-2', 'the child takes the job name and the tick');
    assert.match(run.spawns[0]?.brief ?? '', /You were started by the scheduled job nightly-triage, tick 2\./, 'the brief carries the job section');
    const children = readParent(run.owner.id)?.children ?? [];
    assert.equal(after.current?.childId, children.at(-1)?.id, 'the record names the child the spawn started');
    assert.equal(children.length, 2, 'the exited child stays, and no second agent ran beside it');
  }
  // retireRequestedAt: the child asked to retire, which is proof it is done.
  {
    const run = space();
    const job = addJob(run.store, draft(run.owner.id), AT);
    upsertChild(run.owner.id, child('c-1', { retireRequestedAt: new Date(AT - 60_000).toISOString() }));
    run.store.updateJob(job.id, (record) => ({ ...record, current: { childId: 'c-1', spawnedAt: new Date(AT - HOUR).toISOString(), tick: 1 } }));
    assert.equal((await tick(run, job)).history.at(-1)?.action, 'spawned', 'a retirement request spawns');
  }
  // retiredAt: something stopped it.
  {
    const run = space();
    const job = addJob(run.store, draft(run.owner.id), AT);
    upsertChild(run.owner.id, child('c-1', { retiredAt: new Date(AT - 60_000).toISOString() }));
    run.store.updateJob(job.id, (record) => ({ ...record, current: { childId: 'c-1', spawnedAt: new Date(AT - HOUR).toISOString(), tick: 1 } }));
    assert.equal((await tick(run, job)).history.at(-1)?.action, 'spawned', 'a retired child spawns');
  }
  // unwatched: herdr answers with a pane holding the session.
  {
    const run = space({ answer: 'running' });
    const job = addJob(run.store, draft(run.owner.id), AT);
    upsertChild(run.owner.id, child('c-1', { session: { kind: 'id', value: 'pi-holder-session' } }));
    run.store.updateJob(job.id, (record) => ({ ...record, current: { childId: 'c-1', spawnedAt: new Date(AT).toISOString(), tick: 1 } }));
    const after = await tick(run, job);
    assert.equal(after.history.at(-1)?.action, 'delivered', 'a pane holding the session delivers');
    assert.match(after.history.at(-1)?.evidence ?? '', /herdr shows the session in pane w1:holder/);
  }
  // unwatched: herdr answers with no such pane and no adapter connects.
  {
    const run = space({ answer: 'empty' });
    const job = addJob(run.store, draft(run.owner.id), AT);
    upsertChild(run.owner.id, child('c-1'));
    run.store.updateJob(job.id, (record) => ({ ...record, current: { childId: 'c-1', spawnedAt: new Date(AT - HOUR).toISOString(), tick: 1 } }));
    const after = await tick(run, job);
    assert.equal(after.history.at(-1)?.action, 'spawned', 'no pane and no connection spawns');
    assert.match(after.history.at(-1)?.evidence ?? '', /herdr lists no pane w1:c-1 and holds session .* in no pane, and no adapter of it is connected/);
  }
  // unwatched: herdr does not answer.
  {
    const run = space({ answer: 'silent' });
    const job = addJob(run.store, draft(run.owner.id), AT);
    upsertChild(run.owner.id, child('c-1'));
    run.store.updateJob(job.id, (record) => ({ ...record, current: { childId: 'c-1', spawnedAt: new Date(AT).toISOString(), tick: 1 } }));
    const after = await tick(run, job);
    assert.equal(after.history.at(-1)?.action, 'held', 'a herdr that does not answer holds');
    assert.equal(run.spawns.length, 0, 'and starts nothing');
    assert.equal(after.current?.childId, 'c-1', 'and leaves current where it was');
  }
  // a child id under no record: moved, adopted elsewhere, or pruned past its archive.
  {
    const run = space();
    const job = addJob(run.store, draft(run.owner.id), AT);
    run.store.updateJob(job.id, (record) => ({ ...record, current: { childId: 'c-gone', spawnedAt: new Date(AT).toISOString(), tick: 1 } }));
    run.deps.archived = () => undefined;
    const after = await tick(run, job);
    assert.equal(after.history.at(-1)?.action, 'held', 'a child id under no record holds');
    assert.match(after.history.at(-1)?.evidence ?? '', /may have moved/);
  }
  // a child id under no record but in the archive: it ended.
  {
    const run = space();
    const job = addJob(run.store, draft(run.owner.id), AT);
    run.store.updateJob(job.id, (record) => ({ ...record, current: { childId: 'c-archived', spawnedAt: new Date(AT - HOUR).toISOString(), tick: 1 } }));
    run.deps.archived = () => child('c-archived', { exitedAt: new Date(AT - 1000).toISOString() });
    assert.equal((await tick(run, job)).history.at(-1)?.action, 'spawned', 'an archived child counts as exited');
  }
});

test('liveness row, unwatched: the child\'s pane holds an agent and herdr reports no session for it, as for Codex, OpenCode, Kilo or Cline', async () => {
    const run = space({ panes: [{ paneId: 'w1:c-1', workspaceId: 'w1', agent: 'codex', agentStatus: 'idle' } as HerdrPane] });
    const job = addJob(run.store, draft(run.owner.id), AT);
    upsertChild(run.owner.id, child('c-1', { kind: 'codex', harness: 'codex', session: { kind: 'id', value: 'codex-thread-1' } }));
    run.store.updateJob(job.id, (record) => ({ ...record, current: { childId: 'c-1', spawnedAt: new Date(AT - HOUR).toISOString(), tick: 1 } }));
    const after = await tick(run, job);
    assert.equal(after.history.at(-1)?.action, 'delivered', 'an agent in the pane delivers, though herdr names no session');
    assert.match(after.history.at(-1)?.evidence ?? '', /herdr shows codex in pane w1:c-1/);
    assert.equal(run.spawns.length, 0, 'and starts no second agent');
  });

test('liveness row, unwatched: the same, for a child whose record names no session either', async () => {
    const run = space({ panes: [{ paneId: 'w1:c-1', workspaceId: 'w1', agent: 'codex', agentStatus: 'working' } as HerdrPane] });
    const job = addJob(run.store, draft(run.owner.id), AT);
    upsertChild(run.owner.id, child('c-1', { kind: 'codex', harness: 'codex', session: undefined }));
    run.store.updateJob(job.id, (record) => ({ ...record, current: { childId: 'c-1', spawnedAt: new Date(AT - HOUR).toISOString(), tick: 1 } }));
    const after = await tick(run, job);
    assert.equal(after.history.at(-1)?.action, 'delivered', 'an agent in the pane delivers, though no session is known anywhere');
    assert.equal(run.spawns.length, 0);
  });

test('liveness row, unwatched: the child\'s pane holds an agent under another session, as after /clear or /new', async () => {
    const run = space({ panes: [{ paneId: 'w1:c-1', workspaceId: 'w1', agent: 'pi', agentStatus: 'idle', agentSessionId: '/sessions/after-clear.jsonl' } as HerdrPane] });
    const job = addJob(run.store, draft(run.owner.id), AT);
    upsertChild(run.owner.id, child('c-1'));
    run.store.updateJob(job.id, (record) => ({ ...record, current: { childId: 'c-1', spawnedAt: new Date(AT - HOUR).toISOString(), tick: 1 } }));
    const after = await tick(run, job);
    assert.equal(after.history.at(-1)?.action, 'held', 'an agent under another session holds');
    assert.match(after.history.at(-1)?.evidence ?? '', /pane w1:c-1 runs pi under session \/sessions\/after-clear\.jsonl/);
    assert.equal(run.spawns.length, 0, 'and starts nothing');
    assert.equal(after.current?.childId, 'c-1', 'and leaves current where it was');
  });

test('liveness row, unwatched: herdr no longer lists the child\'s pane, and no pane holds its session', async () => {
    const run = space({ panes: [{ paneId: 'w1:other', workspaceId: 'w1', agent: 'pi', agentStatus: 'idle', agentSessionId: '/sessions/someone-else.jsonl' } as HerdrPane] });
    const job = addJob(run.store, draft(run.owner.id), AT);
    upsertChild(run.owner.id, child('c-1'));
    run.store.updateJob(job.id, (record) => ({ ...record, current: { childId: 'c-1', spawnedAt: new Date(AT - HOUR).toISOString(), tick: 1 } }));
    const after = await tick(run, job);
    assert.equal(after.history.at(-1)?.action, 'spawned', 'a pane that is gone spawns');
    assert.match(after.history.at(-1)?.evidence ?? '', /herdr lists no pane w1:c-1/);
  });

test('liveness row, unwatched: herdr lists the child\'s pane with no agent, and its shell holds the foreground', async () => {
    const run = space({ panes: [{ paneId: 'w1:c-1', workspaceId: 'w1', agentStatus: 'unknown' } as HerdrPane], foreground: 'shell' });
    const job = addJob(run.store, draft(run.owner.id), AT);
    upsertChild(run.owner.id, child('c-1'));
    run.store.updateJob(job.id, (record) => ({ ...record, current: { childId: 'c-1', spawnedAt: new Date(AT - HOUR).toISOString(), tick: 1 } }));
    const after = await tick(run, job);
    assert.equal(after.history.at(-1)?.action, 'spawned', 'a pane back at its shell spawns');
    assert.match(after.history.at(-1)?.evidence ?? '', /its shell holds pane w1:c-1/);
  });

test('liveness row, unwatched: herdr lists the pane with no agent, and another program holds the foreground, so the tick sends as agent_send does (issue #735)', async () => {
    const run = space({ panes: [{ paneId: 'w1:c-1', workspaceId: 'w1', agentStatus: 'unknown' } as HerdrPane], foreground: 'program' });
    const job = addJob(run.store, draft(run.owner.id), AT);
    upsertChild(run.owner.id, child('c-1'));
    run.store.updateJob(job.id, (record) => ({ ...record, current: { childId: 'c-1', spawnedAt: new Date(AT - HOUR).toISOString(), tick: 1 } }));
    const after = await tick(run, job);
    assert.equal(run.sends.length, 1, 'the tick hands the message to the send path, whose herdr answer decides; test/unit/agentless-pane.test.ts plays herdr 0.9.5 refusing it');
    assert.match(after.history.at(-1)?.evidence ?? '', /herdr lists pane w1:c-1 with no agent, and a program other than its shell holds it/);
    assert.equal(run.spawns.length, 0, 'and nothing starts beside the program');
  });

test('liveness row, unwatched: herdr lists the pane with no agent and does not say what runs in it', async () => {
    const run = space({ panes: [{ paneId: 'w1:c-1', workspaceId: 'w1', agentStatus: 'unknown' } as HerdrPane], foreground: 'silent' });
    const job = addJob(run.store, draft(run.owner.id), AT);
    upsertChild(run.owner.id, child('c-1'));
    run.store.updateJob(job.id, (record) => ({ ...record, current: { childId: 'c-1', spawnedAt: new Date(AT - HOUR).toISOString(), tick: 1 } }));
    const after = await tick(run, job);
    assert.equal(after.history.at(-1)?.action, 'held', 'a pane whose foreground herdr does not report holds');
    assert.equal(run.spawns.length, 0);
  });

test('liveness row, unwatched: a record with no pane and no session holds, since herdr has nothing to be asked about', async () => {
  const run = space({ panes: [] });
  const job = addJob(run.store, draft(run.owner.id), AT);
  upsertChild(run.owner.id, child('c-1', { paneId: '', session: undefined }));
  run.store.updateJob(job.id, (record) => ({ ...record, current: { childId: 'c-1', spawnedAt: new Date(AT - HOUR).toISOString(), tick: 1 } }));
  const after = await tick(run, job);
  assert.equal(after.history.at(-1)?.action, 'held', 'no pane and no session holds');
  assert.match(after.history.at(-1)?.evidence ?? '', /names no pane and no harness session/);
  assert.equal(run.spawns.length, 0);
});
test('liveness row, unwatched: a record with no pane, whose session herdr shows in no pane, holds', async () => {
  const run = space({ panes: [] });
  const job = addJob(run.store, draft(run.owner.id), AT);
  upsertChild(run.owner.id, child('c-1', { paneId: '' }));
  run.store.updateJob(job.id, (record) => ({ ...record, current: { childId: 'c-1', spawnedAt: new Date(AT - HOUR).toISOString(), tick: 1 } }));
  const after = await tick(run, job);
  assert.equal(after.history.at(-1)?.action, 'held', 'a session in no pane, with no pane to look at, holds');
  assert.match(after.history.at(-1)?.evidence ?? '', /the record names no pane to look at/);
  assert.equal(run.spawns.length, 0);
});
test('liveness row, unwatched: a Codex child whose pane now runs Claude Code, with no session reported, holds', async () => {
  const run = space({ panes: [{ paneId: 'w1:c-1', workspaceId: 'w1', agent: 'claude', agentStatus: 'idle' } as HerdrPane] });
  const job = addJob(run.store, draft(run.owner.id), AT);
  upsertChild(run.owner.id, child('c-1', { kind: 'codex', harness: 'codex', session: { kind: 'id', value: 'codex-thread-1' } }));
  run.store.updateJob(job.id, (record) => ({ ...record, current: { childId: 'c-1', spawnedAt: new Date(AT - HOUR).toISOString(), tick: 1 } }));
  const after = await tick(run, job);
  assert.equal(after.history.at(-1)?.action, 'held', 'another kind of agent in the pane holds');
  assert.match(after.history.at(-1)?.evidence ?? '', /pane w1:c-1 runs claude, where the record names a codex child/);
  assert.equal(run.sends.length, 0, 'and the tick message never reaches that agent');
  assert.equal(run.spawns.length, 0);
});
test('a job with no agent yet starts one, and keeps the id before the message it sends', async () => {
  const run = space();
  const job = addJob(run.store, draft(run.owner.id), AT);
  const after = await tick(run, job);
  assert.equal(after.history.at(-1)?.action, 'spawned');
  assert.equal(after.history.at(-1)?.evidence, 'no agent yet');
  assert.equal(run.spawns.length, 1);
  assert.equal(after.current?.tick, 1);
  assert.equal(after.pending, null, 'the record that names the child clears the mark in the same write');
  assert.equal(readParent(run.owner.id)?.children.length, 1, 'one child, not two');
});

test('a tick that finds a standing mark adopts the child a stopped tick started, and starts no second one', async () => {
  const run = space();
  const job = addJob(run.store, draft(run.owner.id), AT);
  // The tick wrote its mark, and the spawn wrote the child, and then the daemon stopped before the record named it.
  markPending(run.store, job.id, { tick: 1, startedAt: new Date(AT - 2_000).toISOString() });
  upsertChild(run.owner.id, child('c-orphan', { name: 'nightly-triage-1', startedAt: new Date(AT - 1_000).toISOString() }));
  const after = await tick(run, job);
  assert.equal(after.history.at(-1)?.action, 'adopted');
  assert.equal(after.current?.childId, 'c-orphan');
  assert.equal(after.pending, null);
  assert.equal(run.spawns.length, 0, 'the adoption started nothing');
  assert.equal(run.sends.length, 0, 'and sent nothing');
});

test('a mark whose child never appeared holds inside the window and clears after it', async () => {
  const run = space();
  const job = addJob(run.store, draft(run.owner.id), AT);
  markPending(run.store, job.id, { tick: 1, startedAt: new Date(AT - 1_000).toISOString() });
  const held = await runJobTick(run.deps, run.store.job(job.id)!, window(job));
  assert.equal(held.action, 'held', 'the window gives a slow spawn time to write its record');
  assert.match(held.evidence ?? '', /is not in the registry yet/);
  assert.equal(run.spawns.length, 0);
  markPending(run.store, job.id, { tick: 1, startedAt: new Date(AT - 6 * 60_000).toISOString() });
  const after = await tick(run, job);
  assert.equal(after.history.at(-1)?.action, 'spawned', 'past the window the mark is cleared and the tick carries on');
  assert.equal(run.spawns.length, 1);
});

test('a live agent gets one message with its due time, the tick text and the retire condition', async () => {
  const run = space({ answer: 'running' });
  const job = addJob(run.store, draft(run.owner.id), AT);
  upsertChild(run.owner.id, child('c-1', { session: { kind: 'id', value: 'pi-holder-session' } }));
  run.store.updateJob(job.id, (record) => ({ ...record, current: { childId: 'c-1', spawnedAt: new Date(AT).toISOString(), tick: 1 } }));
  const after = await tick(run, job);
  const sent = run.sends[0];
  assert.ok(sent);
  assert.equal(sent.id, tickMessageId(job, 2), 'the job keeps the id it wrote before the push');
  assert.equal(after.unreadTick, sent.id);
  assert.match(sent.text, /^Tick 2 of job nightly-triage, due 2026-12-04 16:00 UTC, sent 2026-12-04 16:00:00 UTC\.$/m);
  assert.match(sent.text, /Triage what arrived since the last tick\./);
  assert.match(sent.text, /When the issue list holds no untriaged issue, call request_retirement\./);
});

test('a tick behind an unread message sends nothing and counts itself coalesced, and a read one lets it send', async () => {
  const run = space({ answer: 'running' });
  const job = addJob(run.store, draft(run.owner.id), AT);
  upsertChild(run.owner.id, child('c-1', { session: { kind: 'id', value: 'pi-holder-session' } }));
  updateChild(run.owner.id, 'c-1', (entry) => {
    messageSending(entry, { id: 't-earlier', at: new Date(AT - HOUR).toISOString(), text: 'an earlier tick', from: 'Bellwether, at the scheduled job nightly-triage' });
    messagePushed(entry, 't-earlier', 'pi-message');
  });
  run.store.updateJob(job.id, (record) => ({ ...record, current: { childId: 'c-1', spawnedAt: new Date(AT - 2 * HOUR).toISOString(), tick: 1 }, unreadTick: 't-earlier' }));
  const after = await tick(run, job);
  assert.equal(after.history.at(-1)?.action, 'coalesced');
  assert.equal(run.sends.length, 0, 'nothing went beside the unread message');
  assert.match(after.history.at(-1)?.evidence ?? '', /t-earlier is pushed/);
  assert.equal(after.coalesced, 1, 'the whole due time counts as coalesced');
  // The model read it, and the next tick sends a message that says how many it stands for.
  updateChild(run.owner.id, 'c-1', (entry) => {
    const message = entry.messages?.find((held) => held.id === 't-earlier');
    if (message) deliveryRead(message, new Date(AT - 30_000).toISOString());
  });
  run.store.updateJob(job.id, (record) => ({ ...record, nextDueAt: new Date(AT + HOUR).toISOString() }));
  const later = await tick(run, job, AT + HOUR);
  assert.equal(later.history.at(-1)?.action, 'delivered');
  assert.match(run.sends[0]?.text ?? '', /This tick stands for 2 due times/, 'the message says what it stands for');
});

test('a typed message counts as read once the child has taken a turn, and not before', () => {
  const at = new Date(AT).toISOString();
  const typed: ChildMessage = { id: 't-1', at, preview: 'x', path: 'keystrokes', reason: 'no session', text: 'x' };
  assert.equal(stillUnread(typed, child('c-1', { lastBusyAt: at }), AT + 1000), true, 'no turn since the line went');
  assert.equal(stillUnread(typed, child('c-1', { lastBusyAt: new Date(AT + 5_000).toISOString() }), AT + 10_000), false, 'a turn since it proves the model was there');
  const sending: ChildMessage = { id: 't-2', at, preview: 'x', path: 'session', text: 'x' };
  assert.equal(stillUnread(sending, child('c-1'), AT + 1000), true, 'a push in flight is unread');
  assert.equal(stillUnread(sending, child('c-1'), AT + MESSAGE_ANSWER_MS + 1), false, 'a push the daemon never answered for counts as never sent past the bound');
});

test('herdr that never answers holds, and the third hold after an hour tells the owner once', async () => {
  const run = space({ answer: 'silent' });
  const job = addJob(run.store, draft(run.owner.id, { schedule: { every: '20m' } }), AT);
  upsertChild(run.owner.id, child('c-1'));
  run.store.updateJob(job.id, (record) => ({ ...record, current: { childId: 'c-1', spawnedAt: new Date(AT).toISOString(), tick: 1 }, nextDueAt: new Date(AT).toISOString() }));
  // Three holds on their own: the hour has not passed, so the owner hears nothing.
  await tick(run, job);
  await tick(run, job, AT + 20 * 60_000);
  await tick(run, job, AT + 40 * 60_000);
  assert.equal(run.notices.length, 0, 'three holds inside the hour wait');
  assert.equal(run.store.job(job.id)?.hold?.ticks, 3);
  // An hour after the first hold, the next one tells the owner.
  const told = await tick(run, job, AT + 20 * 60_000 + HOLD_NOTICE_MS + 1);
  assert.equal(told.history.at(-1)?.notified, true);
  assert.equal(run.notices.length, 1);
  assert.equal(run.notices[0]?.kind, 'held');
  assert.match(run.notices[0]?.text ?? '', /held on 4 ticks in a row, since .*cannot tell whether its agent c-1 \(c-1\) still runs/);
  // A fifth hold does not tell it again, and the doctor line says the owner knows.
  const again = await tick(run, job);
  assert.equal(run.notices.length, 1, 'one notice for one streak');
  assert.equal(again.hold?.told, true);
  assert.match(scheduleLines({ jobs: [again], parents: [readParent(run.owner.id)!], daemonRunning: true, now: AT }).join('\n'), /warn  schedule: nightly-triage .* has held 5 ticks since .*and its owner has been told/);
  // A tick that decides ends the streak and the doctor line: its record shows the exit.
  updateChild(run.owner.id, 'c-1', (entry) => {
    (entry as { exitedAt?: string }).exitedAt = new Date(again.history.at(-1)?.at ?? new Date(AT).toISOString()).toISOString();
  });
  const decided = await tick(run, again);
  assert.equal(decided.hold, null, 'a tick that decides ends the streak');
  assert.equal(decided.history.at(-1)?.action, 'spawned');
});

test('three spawns that ended without a report pause the job, once', async () => {
  const run = space({ answer: 'empty' });
  const job = addJob(run.store, draft(run.owner.id), AT);
  run.store.updateJob(job.id, (record) => ({ ...record, spawnsWithoutReport: 2, current: { childId: 'c-old', spawnedAt: new Date(AT - HOUR).toISOString(), tick: 3 } }));
  upsertChild(run.owner.id, child('c-old', { exitedAt: new Date(AT - 60_000).toISOString() }));
  const after = await tick(run, job);
  assert.equal(after.history.at(-1)?.action, 'paused');
  assert.equal(after.state, 'paused');
  assert.equal(run.spawns.length, 0, 'a fourth agent would say nothing either');
  assert.equal(run.notices.length, 1);
  assert.equal(run.notices[0]?.kind, 'paused');
  assert.match(run.notices[0]?.text ?? '', /paused: 3 spawns in a row ended without a parent_report/);
  // A paused job starts nothing and records nothing.
  const next = await runJobTick(run.deps, after, window(after, AT + HOUR));
  const recorded = recordTick(run.store, job.id, { ...next, now: AT + HOUR });
  assert.equal(recorded.history.length, after.history.length, 'a paused job takes no tick');
  assert.equal(run.spawns.length, 0);
});

test('a spawn that reports keeps the count at zero, and a failed start leaves the mark for the next tick', async () => {
  const run = space({ answer: 'empty' });
  const job = addJob(run.store, draft(run.owner.id), AT);
  run.store.updateJob(job.id, (record) => ({ ...record, spawnsWithoutReport: 2, current: { childId: 'c-old', spawnedAt: new Date(AT - HOUR).toISOString(), tick: 3 } }));
  upsertChild(run.owner.id, child('c-old', { exitedAt: new Date(AT - 60_000).toISOString(), lastReport: { status: 'done', text: 'all done', at: new Date(AT - 120_000).toISOString(), seq: 1 } }));
  const after = await tick(run, job);
  assert.equal(after.history.at(-1)?.action, 'spawned', 'a child that reported resets the crash loop');
  assert.equal(after.spawnsWithoutReport, 0);
  // A start that throws leaves the mark, so the next tick finds the child it may have left running.
  const failing = space();
  const second = addJob(failing.store, draft(failing.owner.id), AT);
  failing.deps.spawn = async () => {
    throw new Error('the harness did not start');
  };
  const failed = await tick(failing, second);
  assert.equal(failed.history.at(-1)?.action, 'failed');
  assert.equal(failed.pending?.tick, 1, 'the mark stays for the next tick');
});

test('a job that ended between the clock\'s read and its spawn starts nothing', async () => {
  const run = space();
  const job = addJob(run.store, draft(run.owner.id), AT);
  const read = run.store.job(job.id)!;
  // Another writer ends the job after the clock took its own copy.
  run.store.updateJob(job.id, (record) => ({ ...record, state: 'ended' }));
  const outcome = await runJobTick(run.deps, read, window(read));
  assert.equal(outcome.action, 'noop', 'the tick reads the state again before it starts a child');
  assert.equal(run.spawns.length, 0);
  const after = recordTick(run.store, job.id, { ...outcome, now: AT });
  assert.equal(after.history.length, 0, 'and the record of an ended job takes no tick');
});

test('a job whose owner has no record on this machine holds and starts nothing', async () => {
  const run = space();
  const job = addJob(run.store, draft('pi-session-that-left'), AT);
  const after = await tick(run, job);
  assert.equal(after.history.at(-1)?.action, 'held');
  assert.match(after.history.at(-1)?.evidence ?? '', /holds no record of the owner session/);
  assert.equal(run.spawns.length, 0);
});

test('a tick message says how many due times it stands for, and the brief ends with the job', () => {
  const job = { history: [], current: null, name: 'nightly-triage', id: 'j-1', tickText: 'Triage.', retireWhen: 'nothing is left', schedule: { cron: '0 7 * * *', zone: 'America/Toronto' } } as unknown as JobRecord;
  const text = tickText({ job, window: { dueAt: AT, covers: 5 }, now: AT + 4 * HOUR, behind: 2 });
  assert.match(text, /^Tick 1 of job nightly-triage, due /);
  assert.match(text, /This tick stands for 7 due times, .*of which 2 waited while the last message was unread/);
  const brief = jobBrief({ ...job, brief: 'The job brief.', until: '2026-12-31T23:59:00.000Z' } as JobRecord, 3);
  assert.match(brief, /^The job brief\.\n\nYou were started by the scheduled job nightly-triage, tick 3\./);
  assert.match(brief, /The job ends at 2026-12-31T23:59:00\.000Z\. Then you get one last message, and an hour later Bellwether stops you, unless your worktree holds uncommitted or unpushed work or an open pull request\.$/);
});

test('a job notice reaches the owner as one outbox event that a later state never replaces', async () => {
  const run = space();
  const parent = readParent(run.owner.id)!;
  writeReport({ parentId: parent.id, childId: 'job:j-1', childName: 'job nightly-triage', status: 'progress', text: 'Job nightly-triage held.', receipt: 'schedule-held:j-1:since', schedule: { job: 'j-1', name: 'nightly-triage', kind: 'held' } });
  const entries: unknown[] = [];
  const watcher = new Watcher({
    client: {
      paneList: async () => [],
      agentList: async () => [],
      workspaceList: async () => [],
      paneRead: async () => parseScreen('', 'ansi'),
      subscribe: async () => ({ closed: new Promise<void>(() => {}), close: () => {} }),
    } as unknown as HerdrClient,
    parentId: parent.id,
    onEntries: (next) => entries.push(...next),
    now: () => AT,
    tickMs: 1_000_000,
  });
  // A watcher reads the spool from where the last run stopped, which `start` sets.
  watcher.start();
  await (watcher as unknown as { tick(): Promise<void> }).tick();
  const offered = watcher.outboxEntries();
  assert.equal(offered.length, 1);
  assert.deepEqual([offered[0]?.event, offered[0]?.childId, offered[0]?.name, offered[0]?.text], ['schedule', 'job:j-1', 'job nightly-triage', 'Job nightly-triage held.']);
  watcher.stop();
});

/** The herdr calls a typed start makes, for the real spawn path. */
function startStub(): unknown {
  const launch = typedLaunchStub();
  const stub = {
    tabCreate: async (): Promise<{ tabId: string; paneId: string }> => ({ tabId: 'w1:t1', paneId: 'w1:p1' }),
    sendInput: launch.sendInput,
    agentRename: launch.agentRename,
    agentList: async () => [],
    tabClose: async () => undefined,
    subscribe: launch.subscribe,
    request: async (method: string) => (method === 'pane.list' ? { panes: [{ pane_id: 'w1:p1' }] } : {}),
    snapshot: async () => ({}),
    paneRead: async () => parseScreen('', 'ansi'),
    workspaceList: async () => [],
    // Without an inbox the brief is typed, which is the fallback the start takes outside a daemon.
    agentPrompt: async (_paneId: string, text: string) => void launch.typed.push({ paneId: 'w1:p1', line: text }),
  };
  return stub;
}

test('the spawn path starts the job\'s child with its brief, and names it on the record', async () => {
  const store = openStore(scratch());
  const owner = newOwner();
  const job = addJob(store, draft(owner.id), AT);
  const stub = startStub();
  const adopted: string[] = [];
  const briefs: string[] = [];
  const inbox = (async (_parentId: string, _child: ChildRecord, message: { text: string }) => {
    briefs.push(message.text);
    return { delivered: true, via: 'pi-message' };
  }) as unknown as Parameters<typeof scheduleDeps>[0]['inbox'];
  (inbox as { read?: unknown }).read = async () => new Date(AT).toISOString();
  // The brief waits for a turn after its read; a test does not wait 20 s for one herdr never reports.
  (inbox as { turnWaitMs?: number }).turnWaitMs = 20;
  const deps = scheduleDeps({
    store,
    log: () => {},
    now: () => AT,
    clientFor: async () => stub as unknown as HerdrClient,
    herdrAt: () => stub as unknown as HerdrClient,
    inbox,
    liveness: () => ({ connected: [], watched: [] }),
    adopted: (ownerId, childId) => adopted.push(`${ownerId}:${childId}`),
  });
  const outcome = await runJobTick(deps, store.job(job.id)!, window(job));
  assert.equal(outcome.action, 'spawned');
  const started = readParent(owner.id)?.children[0];
  assert.ok(started);
  assert.equal(started.name, 'nightly-triage-1');
  assert.equal(started.cwd, '/work/main');
  assert.equal(started.ownsWorktree, undefined, 'a job never declares the directory it starts in');
  assert.deepEqual(adopted, [`${owner.id}:${started.id}`], 'the owner\'s service hears about the child');
  const brief = fs.readFileSync(path.join(promptsDir(), `${started.id}.md`), 'utf8');
  assert.match(brief, /^Triage the issues opened since your last tick\./);
  assert.match(brief, /You were started by the scheduled job nightly-triage, tick 1\./);
  assert.match(brief, /If you make a worktree, name it as worktree on request_retirement\./);
  assert.match(briefs[0] ?? '', /You were started by the scheduled job nightly-triage, tick 1\./, 'and the session takes the same text');
});

test('the send path puts the message on the child under the id the job kept, and says which word it has', async () => {
  const store = openStore(scratch());
  const owner = newOwner();
  const job = addJob(store, draft(owner.id), AT);
  upsertChild(owner.id, child('c-1'));
  store.updateJob(job.id, (record) => ({ ...record, current: { childId: 'c-1', spawnedAt: new Date(AT).toISOString(), tick: 1 } }));
  owner.children.push(readParent(owner.id)!.children[0]!);
  const seen: { id: string; text: string }[] = [];
  const deps = scheduleDeps({
    store,
    log: () => {},
    now: () => AT,
    clientFor: async () => ({ paneList: async () => [], agentList: async () => [], workspaceList: async () => [] }) as unknown as HerdrClient,
    herdrAt: () => ({ paneList: async () => [], agentList: async () => [], workspaceList: async () => [] }) as unknown as HerdrClient,
    liveness: () => ({ connected: [{ parentId: owner.id, childId: 'c-1', connectedAt: new Date(AT).toISOString() }], watched: [] }),
    inbox: (async (_parentId: string, _child: ChildRecord, message: { id: string; text: string }) => {
      seen.push({ id: message.id, text: message.text });
      return { delivered: true, via: 'pi-message' };
    }) as never,
  });
  const outcome = await runJobTick(deps, store.job(job.id)!, window(job));
  assert.equal(outcome.action, 'delivered');
  assert.equal(seen.length, 1);
  assert.equal(seen[0]?.id, tickMessageId(job, 2));
  assert.match(outcome.evidence ?? '', /and the message went as pushed/);
  const messages = readParent(owner.id)?.children.find((entry) => entry.id === 'c-1')?.messages ?? [];
  assert.deepEqual(messages.map((entry) => [entry.id, entry.path, entry.via]), [[tickMessageId(job, 2), 'session', 'pi-message']], 'the message on the record is the one the job kept the id for');
});

test('the name a tick gives its child ends with the tick', () => {
  assert.equal(childName({ name: 'nightly-triage' } as JobRecord, 4), 'nightly-triage-4');
});

test('cron_remove ends the job first, sends its live agent one last message under the job\'s end id, and stops it on request', async () => {
  const run = space({ answer: 'running' });
  const job = addJob(run.store, draft(run.owner.id), AT);
  upsertChild(run.owner.id, child('c-1', { session: { kind: 'id', value: 'pi-holder-session' } }));
  run.store.updateJob(job.id, (record) => ({ ...record, current: { childId: 'c-1', spawnedAt: new Date(AT).toISOString(), tick: 1 } }));
  const stopped: string[] = [];
  const call = {
    parentId: run.owner.id,
    caller: {},
    schedules: { deps: () => run.deps, wake: () => {} },
    clientFor: () => run.deps.clientFor('local', run.owner),
    spawnHooks: {},
    stop: async (childId: string) => {
      stopped.push(childId);
      return `Stopped ${childId}.`;
    },
  };
  const text = await cronRemove(call, { name: 'nightly-triage', stop_agent: true });
  assert.deepEqual(run.sends.map((sent) => sent.id), [`${job.id}-end`]);
  assert.match(run.sends[0]?.text ?? '', /^The scheduled job nightly-triage has ended: its owner removed it with cron_remove\. No more tick messages come/);
  const after = run.store.job(job.id);
  assert.equal(after?.state, 'ended');
  assert.equal(after?.unreadTick, `${job.id}-end`, 'the record keeps the last message id, so a repeat names the same message');
  assert.deepEqual(stopped, ['c-1']);
  assert.match(text, /got the last message, as pushed\.\nStopped c-1\./);
  await assert.rejects(cronRemove(call, { name: 'nightly-triage' }), /already ended/);
});

test('a job whose route no longer resolves holds without a start, and its owner hears which route at the third hold', async () => {
  const run = space();
  const job = addJob(run.store, draft(run.owner.id, { spawn: { kind: 'pi', cwd: '/work/main', via: 'example-router' } }), AT);
  run.deps.routeRefusal = async () => 'nightly-triage-1 was not started: route example-router is not defined in the routes file.';
  let after = await tick(run, job);
  assert.equal(run.spawns.length, 0, 'nothing starts on a route that is gone');
  assert.equal(after.pending ?? null, null, 'no mark, since no start began');
  assert.equal(after.history.at(-1)?.action, 'held');
  assert.match(after.history.at(-1)?.evidence ?? '', /route example-router is not defined/);
  after = await tick(run, after, Date.parse(after.nextDueAt) + HOLD_NOTICE_MS);
  after = await tick(run, after, Date.parse(after.nextDueAt) + HOLD_NOTICE_MS);
  assert.equal(run.notices.length, 1);
  assert.match(run.notices[0]?.text ?? '', /^Job nightly-triage \(j-[0-9a-f]{8}\) held on 3 ticks in a row, since .*: its agent cannot start, because nightly-triage-1 was not started: route example-router is not defined in the routes file\. Put the route back, or call cron_add with the name nightly-triage, replace: true and another via\./);
});

/** A job whose live agent c-1 the registry names, as the tick tests set one up. */
function liveJob(run: Space, extra: Partial<JobDraft> = {}): JobRecord {
  const job = addJob(run.store, draft(run.owner.id, { until: new Date(AT + 2 * HOUR).toISOString(), ...extra }), AT);
  upsertChild(run.owner.id, child('c-1', { session: { kind: 'id', value: 'pi-holder-session' } }));
  return run.store.updateJob(job.id, (record) => ({ ...record, current: { childId: 'c-1', spawnedAt: new Date(AT).toISOString(), tick: 1 } })) as JobRecord;
}

test('a job past its until ends, its live agent gets the last message once, and its stop is due an hour later', async () => {
  const run = space({ answer: 'running' });
  const job = liveJob(run);
  assert.equal((await settleEnd(run.deps, job, AT + HOUR)).action, 'none', 'nothing ends before the until');
  const at = AT + 2 * HOUR;
  const outcome = await settleEnd(run.deps, run.store.job(job.id) as JobRecord, at);
  assert.equal(outcome.action, 'ended');
  const ended = run.store.job(job.id);
  assert.equal(ended?.state, 'ended');
  assert.equal(ended?.endedBy, 'until');
  assert.equal(ended?.stopChild, 'c-1');
  assert.equal(ended?.stopDueAt, new Date(at + HOUR).toISOString());
  assert.deepEqual(run.sends.map((sent) => sent.id), [`${job.id}-end`]);
  assert.match(run.sends[0]?.text ?? '', /^The scheduled job nightly-triage has ended: it reached its end, 2026-12-04T17:00:00\.000Z\./);
  assert.match(run.sends[0]?.text ?? '', /An hour from now Bellwether stops you, unless your work is unfinished/);
  assert.deepEqual(run.notices.map((notice) => notice.kind), ['ended']);
  assert.match(run.notices[0]?.text ?? '', /^Job nightly-triage \(j-[0-9a-f]{8}\) ended at its until, 2026-12-04T17:00:00\.000Z\. Its agent c-1 \(c-1\) gets the last message, and Bellwether stops it at 2026-12-04T18:00:00\.000Z unless its work is unfinished\./);
  assert.equal((await settleEnd(run.deps, run.store.job(job.id) as JobRecord, at + 1_000)).action, 'none', 'the message the child holds is not sent again');
  assert.equal(run.sends.length, 1);
});

test('a last message a stopped daemon never sent goes once at the next pass', async () => {
  const run = space({ answer: 'running' });
  const job = liveJob(run);
  // The end wrote the id, then the daemon stopped before the push.
  endJob(run.store, job.id, 'until', AT + 2 * HOUR, `${job.id}-end`, { stopChild: 'c-1' });
  assert.equal((await settleEnd(run.deps, run.store.job(job.id) as JobRecord, AT + 2 * HOUR + 1_000)).action, 'told');
  assert.deepEqual(run.sends.map((sent) => sent.id), [`${job.id}-end`]);
  await settleEnd(run.deps, run.store.job(job.id) as JobRecord, AT + 2 * HOUR + 2_000);
  assert.equal(run.sends.length, 1);
});

test('at the stop, an agent the proofs allow is stopped, and one they refuse is left running, each told to the owner once', async () => {
  for (const verdict of [{ outcome: 'stopped' as const, text: 'Closed c-1.' }, { outcome: 'left' as const, reason: 'the worktree has 2 uncommitted path(s): a.ts, b.ts', text: 'left' }]) {
    const run = space({ answer: 'running' });
    const job = liveJob(run);
    const asked: string[] = [];
    run.deps.stopAgent = async (_owner, target) => {
      asked.push(target.id);
      return verdict;
    };
    await settleEnd(run.deps, job, AT + 2 * HOUR);
    run.notices.length = 0;
    assert.equal((await settleEnd(run.deps, run.store.job(job.id) as JobRecord, AT + 3 * HOUR - 1)).action, 'none', 'the stop waits its hour');
    const outcome = await settleEnd(run.deps, run.store.job(job.id) as JobRecord, AT + 3 * HOUR);
    assert.equal(outcome.action, verdict.outcome);
    assert.deepEqual(asked, ['c-1']);
    const after = run.store.job(job.id);
    assert.equal(after?.stopDueAt, null);
    assert.equal(after?.stop?.outcome, verdict.outcome);
    assert.equal(run.notices.length, 1);
    if (verdict.outcome === 'stopped') assert.match(run.notices[0]?.text ?? '', /^Job nightly-triage \(j-[0-9a-f]{8}\) stopped its agent c-1 \(c-1\), an hour after the job ended at its until\./);
    else assert.match(run.notices[0]?.text ?? '', /^Job nightly-triage \(j-[0-9a-f]{8}\) left its agent c-1 \(c-1\) running, an hour after the job ended at its until, because the worktree has 2 uncommitted path\(s\): a\.ts, b\.ts\. The job stays ended\. Stop the agent yourself with agent_stop when you want it gone\./);
    assert.equal((await settleEnd(run.deps, run.store.job(job.id) as JobRecord, AT + 4 * HOUR)).action, 'none', 'the stop happens once');
    assert.deepEqual(asked, ['c-1']);
  }
});

test('an agent that ended before its stop is not stopped, and a job whose agent had ended needs no stop at all', async () => {
  const run = space({ answer: 'running' });
  const job = liveJob(run);
  let asked = 0;
  run.deps.stopAgent = async () => {
    asked += 1;
    return { outcome: 'stopped', text: '' };
  };
  await settleEnd(run.deps, job, AT + 2 * HOUR);
  updateChild(run.owner.id, 'c-1', (entry) => Object.assign(entry, { retiredAt: new Date(AT + 2 * HOUR + 60_000).toISOString() }));
  assert.equal((await settleEnd(run.deps, run.store.job(job.id) as JobRecord, AT + 3 * HOUR)).action, 'gone');
  assert.equal(asked, 0);
  assert.equal(run.store.job(job.id)?.stop?.outcome, 'gone');
  assert.match(run.notices.at(-1)?.text ?? '', /had nothing to stop an hour after it ended at its until: its agent c-1 \(c-1\) had ended\.$/);

  const quiet = space({ answer: 'running' });
  const empty = addJob(quiet.store, draft(quiet.owner.id, { until: new Date(AT + 2 * HOUR).toISOString() }), AT);
  await settleEnd(quiet.deps, empty, AT + 2 * HOUR);
  assert.equal(quiet.store.job(empty.id)?.stopDueAt ?? null, null);
  assert.equal(quiet.sends.length, 0);
});

test('the owner\'s retirement ends each of its jobs that is active or paused, tells each live agent once, and schedules no stop', async () => {
  const run = space({ answer: 'running' });
  const job = liveJob(run);
  const paused = addJob(run.store, draft(run.owner.id, { name: 'weekly-report' }), AT);
  run.store.updateJob(paused.id, (record) => ({ ...record, state: 'paused' }));
  const done = addJob(run.store, draft(run.owner.id, { name: 'old-job' }), AT);
  endJob(run.store, done.id, 'remove', AT);
  const ended = await endOwnedJobs(run.deps, run.owner.id, AT + HOUR);
  assert.deepEqual(ended.sort(), [job.id, paused.id].sort());
  for (const id of [job.id, paused.id]) {
    assert.equal(run.store.job(id)?.endedBy, 'retire');
    assert.equal(run.store.job(id)?.stopDueAt ?? null, null, 'the agent follows the retirement\'s children answer, not a stop of the job\'s');
  }
  assert.equal(run.store.job(done.id)?.endedBy, 'remove', 'a job already ended keeps what ended it');
  assert.deepEqual(run.sends.map((sent) => sent.id), [`${job.id}-end`]);
  assert.match(run.sends[0]?.text ?? '', /^The scheduled job nightly-triage has ended: the session that owned it retired\./);
});
