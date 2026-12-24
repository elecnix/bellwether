// Tier 1: resume on request (docs/design/watch-plugins.md, "Resume on
// request"). The resume itself and the machine's reading are stand-ins, so
// each case states one rule: who may ask, what a target resolves to, one live
// copy, the load guard, the cap and its queue, the dedupe, the worktree that
// comes back at its recorded head, and the answer as the first message.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { HerdrApiError, HerdrClient } from '../../src/core/herdr-client.ts';
import { LOCAL_HOST } from '../../src/core/machine.ts';
import { emptyParent, listParents, readParent, saveParent, upsertChild } from '../../src/core/registry.ts';
import { parentId } from '../../src/core/paths.ts';
import { sameMachine } from '../../src/core/machine-identity.ts';
import { hostName } from '../../src/core/spawn.ts';
import { store } from '../../src/core/store/index.ts';
import type { ChildRecord, ParentRecord } from '../../src/core/types.ts';
import { ResumeService, type Requester, type ResumeAnswer } from '../../src/daemon/resume-service.ts';
import type { WatchService } from '../../src/daemon/watch-service.ts';
import type { WatchEvent } from '../../src/core/watch-types.ts';
import { startFakeHerdr } from '../fixtures/fake-herdr.ts';
import { fakeWorld } from '../fixtures/fake-world.ts';
import { ISOLATION_ROOT } from '../fixtures/isolation.ts';
import { until } from '../fixtures/until.ts';

const trusted: Requester = { plugin: 'example-inbox', mayResume: true, sees: () => true };

function child(id: string, extra: Record<string, unknown> = {}): ChildRecord {
  const at = new Date().toISOString();
  return { id, name: `worker-${id}`, kind: 'claude', harness: 'claude-code', paneId: `w1:p${id.length}`, host: LOCAL_HOST, origin: 'spawn', startedAt: at, lastStatus: 'done', statusChangedAt: at, lastBusyAt: at, depth: 1, exitedAt: at, cwd: os.tmpdir(), ...extra } as unknown as ChildRecord;
}

function setup(kids: ChildRecord[], options: { band?: number; slow?: () => Promise<void> } = {}): { service: ResumeService; resumed: string[]; delivered: WatchEvent[]; parentId: string } {
  const parentId = saveParent(emptyParent('pi', `parent-${Math.random().toString(36).slice(2, 8)}`, os.tmpdir(), {})).id;
  for (const kid of kids) upsertChild(parentId, kid);
  const resumed: string[] = [];
  const delivered: WatchEvent[] = [];
  const service = new ResumeService({
    watches: { deliver: (event: WatchEvent) => delivered.push(event) } as unknown as WatchService,
    clientFor: async () => ({ paneList: async () => [] }) as never,
    reading: () => ({ at: 'now', load: options.band ?? 0.1 }),
    resumeChild: async (_parent, target) => {
      await options.slow?.();
      resumed.push(target.id);
      return { paneId: 'w1:p9', session: `session-${target.id}`, text: 'resumed' };
    },
  });
  return { service, resumed, delivered, parentId };
}

test('a retired child resumes under its parent, the answer is its first message, and a repeated key resumes nothing more', async () => {
  const { service, resumed, delivered } = setup([child('c-resume-1')]);
  const answer = await service.request({ key: 'card-1/answer-1', to: 'child:c-resume-1', text: 'Merge it.', card: 'card-1' }, trusted);
  assert.deepEqual(answer, { outcome: 'resumed', paneId: 'w1:p9', session: 'session-c-resume-1', text: 'resumed' });
  assert.deepEqual(resumed, ['c-resume-1']);
  assert.equal(delivered.length, 1);
  assert.equal(delivered[0]?.ownerId, 'child:c-resume-1');
  assert.match(delivered[0]?.text ?? '', /^This answers card card-1, which this session posted before it retired\. Plugin example-inbox asked Bellwether to resume this session with it\.\n\nMerge it\.$/);
  assert.deepEqual(await service.request({ key: 'card-1/answer-1', to: 'child:c-resume-1', text: 'Merge it.' }, trusted), answer, 'the first outcome, again');
  assert.deepEqual(resumed, ['c-resume-1'], 'and no second resume');
});

test('a request is refused by name: not allowed, no such agent, two agents, already live, machine busy', async () => {
  const { service } = setup([child('c-live', { exitedAt: undefined }), child('c-twin-a', { name: 'twin' }), child('c-twin-b', { name: 'twin' }), child('c-busy')]);
  const reason = async (to: string, requester: Requester = trusted, key = `${to}-${Math.random()}`): Promise<string> => ((await service.request({ key, to, text: 'x' }, requester)) as { reason: string }).reason;
  assert.match(await reason('child:c-busy', { ...trusted, mayResume: false }), /^not allowed: plugin example-inbox may not resume/);
  assert.match(await reason('child:c-busy', { ...trusted, sees: () => false }), /^not allowed: the visibility of plugin example-inbox does not include child:c-busy/);
  assert.match(await reason('child:c-nobody'), /^no such agent: nothing on this machine answers to child:c-nobody/);
  assert.match(await reason('name:twin'), /^no such agent: name:twin matches child c-twin-a of .* and child c-twin-b of /);
  assert.match(await reason('child:c-live'), /^already live: worker-c-live \(child c-live\) still runs/);
  assert.match(await reason('bogus'), /^no such agent: to is session:/);
  const busy = setup([child('c-load')], { band: 1.8 });
  assert.match(((await busy.service.request({ key: 'k-load', to: 'child:c-load', text: 'x' }, trusted)) as { reason: string }).reason, /^machine busy: this machine's band is high \(load 1\.80\)/);
});

test('two resumes run at once, and a third waits in line, says where it stands, and runs when a place frees', async () => {
  let release: () => void = () => {};
  const gate = new Promise<void>((resolve) => (release = resolve));
  const { service, resumed } = setup([child('c-q1'), child('c-q2'), child('c-q3')], { slow: () => gate });
  const first = service.request({ key: 'q1', to: 'child:c-q1', text: 'x' }, trusted);
  const second = service.request({ key: 'q2', to: 'child:c-q2', text: 'x' }, trusted);
  const queued: ResumeAnswer[] = [];
  const third = service.request({ key: 'q3', to: 'child:c-q3', text: 'x' }, trusted, (answer) => queued.push(answer));
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(queued, [{ outcome: 'queued', position: 1, reason: '2 resumes run on this machine now; this one is number 1 in line' }]);
  release();
  assert.equal((await first).outcome, 'resumed');
  assert.equal((await second).outcome, 'resumed');
  assert.equal((await third).outcome, 'resumed');
  assert.deepEqual(resumed.sort(), ['c-q1', 'c-q2', 'c-q3']);
});

test('a removed worktree comes back at the head retirement recorded, and one with no head is refused by name', async () => {
  // Under the preload's root, which goes when the process exits, even after a failure.
  const root = fs.mkdtempSync(path.join(ISOLATION_ROOT, 'resume-wt-'));
  const env = { ...process.env, GIT_AUTHOR_NAME: 'Example', GIT_AUTHOR_EMAIL: 'example@example.invalid', GIT_COMMITTER_NAME: 'Example', GIT_COMMITTER_EMAIL: 'example@example.invalid' };
  const repo = path.join(root, 'repo');
  fs.mkdirSync(repo);
  execFileSync('git', ['-C', repo, 'init', '-q', '-b', 'main'], { env });
  fs.writeFileSync(path.join(repo, 'a.txt'), 'a\n');
  execFileSync('git', ['-C', repo, 'add', '.'], { env });
  execFileSync('git', ['-C', repo, 'commit', '-q', '-m', 'base'], { env });
  const sha = execFileSync('git', ['-C', repo, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  const worktree = path.join(root, 'wt');
  const gone = path.join(root, 'gone');
  const { service, resumed } = setup([
    child('c-wt', { cwd: worktree, retireIntent: { worktree, repo, branch: 'example-work' }, retireHead: { sha, branch: 'example-work' } }),
    child('c-nohead', { cwd: gone, retireIntent: { worktree: gone, repo, branch: 'example-gone' } }),
  ]);
  assert.equal((await service.request({ key: 'wt', to: 'child:c-wt', text: 'x' }, trusted)).outcome, 'resumed');
  assert.equal(execFileSync('git', ['-C', worktree, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(), sha);
  assert.deepEqual(resumed, ['c-wt']);
  assert.match(((await service.request({ key: 'nohead', to: 'child:c-nohead', text: 'x' }, trusted)) as { reason: string }).reason, new RegExp(`^worktree unrecoverable: ${gone} is gone, and retirement recorded no head SHA for it`));
});

/** A retired parent session P, held as a child by G, whose retirement named a disposition, and a child X its archive kept. */
function retired(disposition: 'adopted' | 'freed'): { service: ResumeService; parents: string[]; actedFor: string[]; p: string; t: string } {
  const tag = Math.random().toString(36).slice(2, 8);
  const t = saveParent(emptyParent('pi', `adopter-${tag}`, os.tmpdir(), {})).id;
  const p = saveParent({ ...emptyParent('pi', `retired-${tag}`, os.tmpdir(), {}), childId: `p-self-${tag}` }).id;
  const g = saveParent(emptyParent('pi', `grand-${tag}`, os.tmpdir(), {})).id;
  const at = new Date().toISOString();
  upsertChild(g, child(`p-self-${tag}`, { childrenDisposition: disposition === 'adopted' ? { kind: 'adopted', to: t, toName: 'adopter', at, childIds: [] } : { kind: 'freed', at, childIds: [] } }));
  store().archiveChild(p, child(`x-${tag}`), { unreadBrief: false });
  const actedFor: string[] = [];
  const service = new ResumeService({
    watches: { deliver: () => {} } as unknown as WatchService,
    clientFor: async () => ({ paneList: async () => [] }) as never,
    reading: () => ({ at: 'now', load: 0.1 }),
    resumeChild: async (parent, target) => {
      actedFor.push(`${parent.id}:${target.id}`);
      return { text: 'resumed' };
    },
  });
  return { service, parents: [p, g, t], actedFor, p, t };
}

test('a child whose retired parent handed its children to an adopter resumes as the adopter\'s act, moved out of the archive', async () => {
  const { service, actedFor, p, t } = retired('adopted');
  const x = store().archived(p)[0]?.id as string;
  assert.equal((await service.request({ key: `adopt-${x}`, to: `child:${x}`, text: 'yes' }, trusted)).outcome, 'resumed');
  assert.deepEqual(actedFor, [`${t}:${x}`], 'the adopter acts, not the parent that spawned it');
  assert.ok(readParent(t)?.children.some((entry) => entry.id === x), 'the adopter\'s registry holds the child');
  assert.equal(store().archived(p).length, 0, 'and the retired parent\'s archive no longer does');
});

test('a child whose retired parent freed its children, or one a parent freed, has no parent record to resume under', async () => {
  const { service, p } = retired('freed');
  const x = store().archived(p)[0]?.id as string;
  assert.match(((await service.request({ key: `freed-${x}`, to: `child:${x}`, text: 'yes' }, trusted)) as { reason: string }).reason, /^no parent record: .* retired and freed its children, so no parent acts for child /);
  const holder = saveParent({ ...emptyParent('pi', `freer-${Math.random()}`, os.tmpdir(), {}), freed: [{ id: 'c-free', name: 'loose', kind: 'pi', harness: 'pi', host: LOCAL_HOST, startedAt: new Date().toISOString(), paneId: 'w1:p7', freedAt: new Date().toISOString() }] } as never).id;
  assert.match(((await service.request({ key: 'freed-c', to: 'child:c-free', text: 'yes' }, trusted)) as { reason: string }).reason, new RegExp(`^no parent record: ${holder} freed child c-free, so no parent acts for it`));
});

// Issue #596: where a resume the person asked for lands, row by row, and what
// the lineage and the parent hear about it.

const person = { by: 'person' as const };

/** This machine as the inbox names it: the hostname up to its first dot. */
const here = hostName().split('.')[0] as string;

/** A service whose two resumes are stand-ins that record whom they acted for, with herdr's panes given. */
function landing(panes: { agentSessionId: string }[] = []): { service: ResumeService; children: string[]; sessions: string[]; delivered: WatchEvent[] } {
  const children: string[] = [];
  const sessions: string[] = [];
  const delivered: WatchEvent[] = [];
  const service = new ResumeService({
    watches: { deliver: (event: WatchEvent) => delivered.push(event) } as unknown as WatchService,
    clientFor: async () => ({ paneList: async () => panes }) as never,
    reading: () => ({ at: 'now', load: 0.1 }),
    resumeChild: async (parent, target) => {
      children.push(`${parent.id}:${target.id}`);
      return { paneId: 'w1:p9', text: 'resumed', recordedModel: 'worker started on model example-model-a.' };
    },
    resumeSession: async (record) => {
      sessions.push(record.id);
      return { paneId: 'w1:p8', session: record.session, text: 'resumed' };
    },
  });
  return { service, children, sessions, delivered };
}

function tag(): string {
  return Math.random().toString(36).slice(2, 8);
}

function newestStage(kind: string, session: string): Record<string, unknown> | undefined {
  return store().knowledge(`${kind}:${session}`)?.lineage[0] as Record<string, unknown> | undefined;
}

test('a person\'s answer brings a child back under its parent, which has not retired and runs nowhere now; the parent reads a resumed event from its spool and the lineage names the card', async () => {
  const t = tag();
  const parentId = saveParent(emptyParent('pi', `live-${t}`, os.tmpdir(), {})).id;
  upsertChild(parentId, child(`c-live-${t}`, { session: { kind: 'id', value: `sess-live-${t}` } }));
  const { service, children, sessions } = landing();
  const answer = await service.request({ key: `k-live-${t}`, to: `child:c-live-${t}`, text: 'Ship it.', card: 'card-77', ...person }, trusted);
  assert.equal(answer.outcome, 'resumed');
  assert.deepEqual(children, [`${parentId}:c-live-${t}`], 'the parent acts, so the session comes back as its child');
  assert.deepEqual(sessions, []);
  const spool = store().reportsSince(parentId, { bytes: 0, units: 0 })?.reports ?? [];
  const told = spool.find((report) => report.resumed);
  assert.ok(told, 'the parent\'s spool holds the resumed notice, which a parent that is offline reads later');
  assert.equal(told?.childId, `c-live-${t}`);
  assert.deepEqual(told?.resumed, { childId: `c-live-${t}`, by: 'inbox', plugin: 'example-inbox', card: 'card-77', at: told?.resumed?.at });
  assert.match(told?.text ?? '', /came back as your child/);
  assert.match(told?.text ?? '', /worker started on model example-model-a\.$/, 'the parent did not ask for the resume, so its notice says which model the child runs on');
  const stage = newestStage('claude', `sess-live-${t}`);
  assert.equal(stage?.['kind'], 'resumed');
  assert.equal(stage?.['address'], parentId);
  assert.equal(stage?.['by'], 'inbox');
  assert.equal(stage?.['card'], 'card-77');
});

test('a person\'s answer brings back a session target whose own record is a child of a live parent as that child, never by its own record', async () => {
  const t = tag();
  const parentId = saveParent(emptyParent('pi', `holder-${t}`, os.tmpdir(), {})).id;
  upsertChild(parentId, child(`c-self-${t}`, { session: { kind: 'id', value: `sess-self-${t}` } }));
  const own = saveParent({ ...emptyParent('claude-code', `sess-self-${t}`, os.tmpdir(), {}), childId: `c-self-${t}` }).id;
  const { service, children, sessions } = landing();
  assert.equal((await service.request({ key: `k-self-${t}`, to: `session:${own}`, text: 'x', ...person }, trusted)).outcome, 'resumed');
  assert.deepEqual(children, [`${parentId}:c-self-${t}`]);
  assert.deepEqual(sessions, []);
});

test('a person\'s answer brings back a child whose retired parent handed it to an adopter as the adopter\'s child, and the lineage names the adopter', async () => {
  const { service, p, t } = retired('adopted');
  const x = store().archived(p)[0]?.id as string;
  assert.equal((await service.request({ key: `adopt-person-${x}`, to: `child:${x}`, text: 'yes', card: 'card-9', ...person }, trusted)).outcome, 'resumed');
  assert.ok(readParent(t)?.children.some((entry) => entry.id === x));
});

test('a person\'s answer brings back a freed session by its own record at its peer address, where another plugin is refused', async () => {
  const t = tag();
  const at = new Date().toISOString();
  const holder = saveParent({ ...emptyParent('pi', `freer-${t}`, os.tmpdir(), {}), freed: [{ id: `c-free-${t}`, name: 'loose', kind: 'claude', harness: 'claude-code', host: LOCAL_HOST, cwd: os.tmpdir(), startedAt: at, paneId: 'w1:p7', freedAt: at, freedBy: 'someone', session: { kind: 'id', value: `sess-free-${t}` } }] } as never).id;
  const { service, children, sessions } = landing();
  const refused = await service.request({ key: `k-free-plugin-${t}`, to: `child:c-free-${t}`, text: 'x' }, trusted);
  assert.match((refused as { reason: string }).reason, new RegExp(`^no parent record: ${holder} freed child c-free-${t}`));
  const answer = await service.request({ key: `k-free-${t}`, to: `child:c-free-${t}`, text: 'x', card: 'card-3', ...person }, trusted);
  assert.equal(answer.outcome, 'resumed');
  assert.deepEqual(children, [], 'no parent acts for it');
  assert.equal(sessions.length, 1, 'its own record comes back');
  assert.equal(readParent(sessions[0] as string)?.session, `sess-free-${t}`);
  const stage = newestStage('claude', `sess-free-${t}`);
  assert.equal(stage?.['kind'], 'resumed');
  assert.equal(stage?.['address'], `c-free-${t}`, 'the peer address it answers at');
  assert.equal(stage?.['by'], 'inbox');
});

test('a session that never had a parent comes back as a root, and the lineage says root', async () => {
  const t = tag();
  const root = saveParent(emptyParent('claude-code', `sess-root-${t}`, os.tmpdir(), {})).id;
  const { service, sessions } = landing();
  assert.equal((await service.request({ key: `k-root-${t}`, to: `session:${root}`, text: 'x', card: 'card-5', ...person }, trusted)).outcome, 'resumed');
  assert.deepEqual(sessions, [root]);
  const stage = newestStage('claude', `sess-root-${t}`);
  assert.equal(stage?.['kind'], 'resumed');
  assert.equal(stage?.['address'], 'root');
  assert.equal(stage?.['card'], 'card-5');
});

test('a person\'s answer for a child whose adopter\'s record is gone brings it back as a root, where another plugin is refused', async () => {
  const t = tag();
  const p = saveParent({ ...emptyParent('pi', `gone-parent-${t}`, os.tmpdir(), {}), childId: `p-gone-${t}` }).id;
  const g = saveParent(emptyParent('pi', `gone-grand-${t}`, os.tmpdir(), {})).id;
  upsertChild(g, child(`p-gone-${t}`, { childrenDisposition: { kind: 'adopted', to: `pi-nowhere-${t}`, toName: 'nowhere', at: new Date().toISOString(), childIds: [] } }));
  store().archiveChild(p, child(`x-gone-${t}`, { session: { kind: 'id', value: `sess-gone-${t}` } }), { unreadBrief: false });
  const { service, children, sessions } = landing();
  assert.match(((await service.request({ key: `k-gone-plugin-${t}`, to: `child:x-gone-${t}`, text: 'x' }, trusted)) as { reason: string }).reason, /^no parent record: .* whose record this machine no longer holds/);
  assert.equal((await service.request({ key: `k-gone-${t}`, to: `child:x-gone-${t}`, text: 'x', ...person }, trusted)).outcome, 'resumed');
  assert.deepEqual(children, []);
  assert.equal(readParent(sessions[0] as string)?.session, `sess-gone-${t}`);
  assert.equal(newestStage('claude', `sess-gone-${t}`)?.['address'], 'root');
});

test('a session that runs as a consultation now is refused as consulted now, never resumed beside it', async () => {
  const t = tag();
  const parentId = saveParent(emptyParent('pi', `consulted-${t}`, os.tmpdir(), {})).id;
  const kid = child(`c-cons-${t}`, { session: { kind: 'id', value: `sess-cons-${t}` } });
  upsertChild(parentId, kid);
  const { beginConsultation, ensureEntry, cardOfChild } = await import('../../src/core/knowledge-lineage.ts');
  ensureEntry(cardOfChild(kid));
  beginConsultation(cardOfChild(kid), { childId: `c-asker-${t}`, by: 'pi-asker', at: new Date().toISOString() });
  const { service, children } = landing([{ agentSessionId: `sess-cons-${t}` }]);
  const answer = await service.request({ key: `k-cons-${t}`, to: `child:c-cons-${t}`, text: 'x', ...person }, trusted);
  assert.match((answer as { reason: string }).reason, /^consulted now: /);
  assert.deepEqual(children, []);
});

test('a parent that retires while the worktree comes back hands the child to its adopter, and the resume runs as the adopter\'s act (model/ResumeLink.tla, StaleLink)', async () => {
  const t = tag();
  const adopter = saveParent(emptyParent('pi', `late-adopter-${t}`, os.tmpdir(), {})).id;
  const p = saveParent({ ...emptyParent('pi', `late-parent-${t}`, os.tmpdir(), {}), childId: `p-late-${t}` }).id;
  const g = saveParent(emptyParent('pi', `late-grand-${t}`, os.tmpdir(), {})).id;
  upsertChild(g, child(`p-late-${t}`));
  const worktree = path.join(ISOLATION_ROOT, `late-wt-${t}`);
  store().archiveChild(p, child(`x-late-${t}`, { cwd: worktree, retireIntent: { worktree, repo: ISOLATION_ROOT, branch: 'example-late' }, retireHead: { sha: 'abc1234', branch: 'example-late' } }), { unreadBrief: false });
  let retired = false;
  const actedFor: string[] = [];
  const service = new ResumeService({
    watches: { deliver: () => {} } as unknown as WatchService,
    clientFor: async () => ({ paneList: async () => [] }) as never,
    reading: () => ({ at: 'now', load: 0.1 }),
    git: async (_repo, args) => {
      // The parent retires, naming the adopter, while git rebuilds the worktree.
      if (!retired) {
        retired = true;
        upsertChild(g, child(`p-late-${t}`, { childrenDisposition: { kind: 'adopted', to: adopter, toName: 'adopter', at: new Date().toISOString(), childIds: [] } }));
      }
      if (args[0] === 'worktree') fs.mkdirSync(worktree, { recursive: true });
      return '';
    },
    resumeChild: async (parent, target) => {
      actedFor.push(`${parent.id}:${target.id}`);
      return { text: 'resumed' };
    },
  });
  assert.equal((await service.request({ key: `late-${t}`, to: `child:x-late-${t}`, text: 'x' }, trusted)).outcome, 'resumed');
  assert.ok(retired, 'the retirement ran during the rebuild');
  assert.deepEqual(actedFor, [`${adopter}:x-late-${t}`], 'the adopter acts, not the parent that retired meanwhile');
});

// Issue #861: a session target finds a child record too, and a person's
// request for a session no record names finds it by its transcript.

/** Where a transcript's fixture root goes, under the preload's root. */
function fixtureRoot(name: string): string {
  return fs.mkdtempSync(path.join(ISOLATION_ROOT, `resume-${name}-`));
}

/** A Claude Code transcript for a session that ran in `folder`, in a config root of its own. */
function claudeTranscript(session: string, folder: string, root = fixtureRoot('claude')): string {
  const file = path.join(root, 'projects', '-home-op-repo', `${session}.jsonl`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify({ type: 'user', cwd: folder, sessionId: session })}\n`);
  return root;
}

/** A pi session file for a session that ran in `folder`, in an agent directory of its own. */
function piTranscript(session: string, folder: string, root = fixtureRoot('pi')): string {
  const file = path.join(root, 'sessions', 'test-group', `1700000000000_${session}.jsonl`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify({ type: 'session', version: 3, id: session, cwd: folder })}\n`);
  return root;
}

async function withEnv<T>(values: Record<string, string>, run: () => Promise<T> | T): Promise<T> {
  const before = Object.fromEntries(Object.keys(values).map((key) => [key, process.env[key]]));
  Object.assign(process.env, values);
  try {
    return await run();
  } finally {
    for (const [key, value] of Object.entries(before)) if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
}

test('a session target finds a child record by its harness session once the session\'s own record is gone: live, archived and freed (issue #861)', async () => {
  const t = tag();
  const grand = saveParent(emptyParent('pi', `grand-lost-${t}`, os.tmpdir(), {})).id;
  // Each session's own record never had a child, so the prune removed it an hour after its last change.
  const session = `sess-lost-${t}`;
  upsertChild(grand, child(`c-lost-${t}`, { kind: 'claude', harness: 'claude-code', session: { kind: 'id', value: session } }));
  const { service, children, sessions } = landing();
  assert.equal((await service.request({ key: `k-lost-live-${t}`, to: `session:${parentId('claude-code', session)}`, text: 'x', ...person }, trusted)).outcome, 'resumed');
  assert.deepEqual(children, [`${grand}:c-lost-${t}`], 'the live child, under the parent that holds it');
  assert.deepEqual(sessions, []);

  const archivedParent = saveParent(emptyParent('pi', `arch-parent-${t}`, os.tmpdir(), {})).id;
  const archivedSession = `sess-arch-${t}`;
  store().archiveChild(archivedParent, child(`c-arch-${t}`, { kind: 'claude', harness: 'claude-code', session: { kind: 'id', value: archivedSession } }), { unreadBrief: false });
  assert.equal((await service.request({ key: `k-lost-arch-${t}`, to: `session:${parentId('claude-code', archivedSession)}`, text: 'x', ...person }, trusted)).outcome, 'resumed');
  assert.deepEqual(children.slice(1), [`${archivedParent}:c-arch-${t}`], 'the archived child');

  const freer = saveParent({ ...emptyParent('pi', `freer-lost-${t}`, os.tmpdir(), {}), freed: [{ id: `c-freed-${t}`, name: 'loose', kind: 'pi', harness: 'pi', host: LOCAL_HOST, cwd: os.tmpdir(), startedAt: 'now', paneId: 'w1:p7', freedAt: 'now', freedBy: 'someone', session: { kind: 'path', value: `/sessions/${t}.jsonl` } }] } as never).id;
  const freedId = parentId('pi', `/sessions/${t}.jsonl`);
  assert.equal((await service.request({ key: `k-lost-freed-${t}`, to: `session:${freedId}`, text: 'x', ...person }, trusted)).outcome, 'resumed');
  assert.equal(children.length, 2, 'a freed child has no parent to act for it');
  assert.equal(sessions.length, 1, 'its own record comes back, made from what the freed entry kept');
  assert.equal(sessions[0], freedId);
  assert.equal(readParent(freer)?.freed?.length, 1);
});

test('a session target two child records answer to is refused with both named (issue #861)', async () => {
  const t = tag();
  const session = `sess-twin-lost-${t}`;
  const one = saveParent(emptyParent('pi', `twin-holder-a-${t}`, os.tmpdir(), {})).id;
  const two = saveParent(emptyParent('pi', `twin-holder-b-${t}`, os.tmpdir(), {})).id;
  upsertChild(one, child(`c-twin-a-${t}`, { harness: 'claude-code', session: { kind: 'id', value: session } }));
  upsertChild(two, child(`c-twin-b-${t}`, { harness: 'claude-code', session: { kind: 'id', value: session } }));
  const { service, children, sessions } = landing();
  const answer = await service.request({ key: `k-twin-lost-${t}`, to: `session:${parentId('claude-code', session)}`, text: 'x', ...person }, trusted);
  assert.match((answer as { reason: string }).reason, new RegExp(`^no such agent: session:${parentId('claude-code', session)} matches child c-twin-a-${t} of ${one} and child c-twin-b-${t} of ${two}`));
  assert.deepEqual(children, []);
  assert.deepEqual(sessions, []);
});

test('a person\'s request for a session no record names reads the folder from its transcript and starts it as a root (issue #861)', async () => {
  const t = tag();
  const folder = fs.mkdtempSync(path.join(ISOLATION_ROOT, `resume-folder-${t}`));
  const session = `00000000-test-0000-4000-8000-test${t.slice(0, 8)}`;
  const root = claudeTranscript(session, folder);
  const { service, children, sessions, delivered } = landing();
  await withEnv({ CLAUDE_CONFIG_DIR: root }, async () => {
    assert.equal((await service.request({ key: `k-none-${t}`, to: `session:${parentId('claude-code', session)}`, text: '', card: 'card-861', host: here, ...person }, trusted)).outcome, 'resumed');
  });
  assert.deepEqual(children, [], 'no parent holds it');
  assert.deepEqual(sessions, [parentId('claude-code', session)], 'its own record brings it back');
  const record = readParent(sessions[0] as string) as ParentRecord;
  assert.equal(record.harness, 'claude-code');
  assert.equal(record.session, session);
  assert.equal(record.cwd, folder, 'the folder its transcript names');
  assert.equal(record.depth, 0);
  assert.deepEqual(record.children, []);
  assert.equal(sameMachine(record), true, 'the record is this machine\'s');
  assert.deepEqual(delivered, [], 'the resume passes no text of its own');
  const stage = newestStage('claude', session);
  assert.equal(stage?.['kind'], 'resumed');
  assert.equal(stage?.['address'], 'root');
  assert.equal(stage?.['card'], 'card-861');

  const piSession = `00000000-test-0000-4000-8000-pi${'00000000'.slice(0, 8)}`.slice(0, 36);
  const piRoot = piTranscript(piSession, folder);
  await withEnv({ PI_CODING_AGENT_DIR: piRoot }, async () => {
    assert.equal((await service.request({ key: `k-none-pi-${t}`, to: `session:${parentId('pi', piSession)}`, text: '', host: hostName(), ...person }, trusted)).outcome, 'resumed');
  });
  assert.deepEqual(sessions.slice(1), [parentId('pi', piSession)]);
  assert.equal(readParent(parentId('pi', piSession))?.cwd, folder);
});

test('the transcript fallback is refused: for another asker, for a request that carries text, and for a transcript whose folder this machine lacks (issue #861)', async () => {
  const t = tag();
  const folder = fs.mkdtempSync(path.join(ISOLATION_ROOT, `resume-folder-${t}`));
  const session = `00000000-test-0000-4000-8000-${t}`;
  const elsewhere = path.join(ISOLATION_ROOT, `elsewhere-${t}`);
  const root = claudeTranscript(session, folder);
  const other = claudeTranscript(`00000000-test-0000-4000-8001-${t}`, elsewhere);
  const { service, children, sessions } = landing();
  const to = `session:${parentId('claude-code', session)}`;
  const parents = listParents().length;
  await withEnv({ CLAUDE_CONFIG_DIR: root }, async () => {
    assert.match(((await service.request({ key: `k-watch-${t}`, to, text: '', card: 'card-861' }, trusted)) as { reason: string }).reason, new RegExp(`^no such agent: nothing on this machine answers to ${to}`));
    assert.match(((await service.request({ key: `k-text-${t}`, to, text: 'Run this first.', card: 'card-861', host: here, ...person }, trusted)) as { reason: string }).reason, /^not allowed: .*carries no text/);
  });
  await withEnv({ CLAUDE_CONFIG_DIR: other }, async () => {
    assert.match(((await service.request({ key: `k-elsewhere-${t}`, to: `session:${parentId('claude-code', `00000000-test-0000-4000-8001-${t}`)}`, text: '', host: here, ...person }, trusted)) as { reason: string }).reason, /^no such agent: .*elsewhere-.*which this machine does not have/);
  });
  assert.deepEqual(children, []);
  assert.deepEqual(sessions, []);
  assert.equal(listParents().length, parents, 'a refusal writes no record');
});

test('a session that already runs is refused as a duplicate on the transcript fallback too, and starts no second copy (issue #861)', async () => {
  const t = tag();
  const folder = fs.mkdtempSync(path.join(ISOLATION_ROOT, `resume-folder-${t}`));
  const session = `00000000-test-0000-4000-8000-${t}`;
  const root = claudeTranscript(session, folder);
  const { service, children, sessions } = landing([{ agentSessionId: session }]);
  const answer = await withEnv({ CLAUDE_CONFIG_DIR: root }, () => service.request({ key: `k-running-${t}`, to: `session:${parentId('claude-code', session)}`, text: '', host: here, ...person }, trusted));
  assert.match((answer as { reason: string }).reason, /^already live: /);
  assert.deepEqual(children, []);
  assert.deepEqual(sessions, []);
});

test('a start the request names for another machine keeps no such agent even when the transcript sits on this machine (issue #861)', async () => {
  const t = tag();
  const folder = fs.mkdtempSync(path.join(ISOLATION_ROOT, `resume-folder-${t}`));
  const session = `00000000-test-0000-4000-8000-${t}`;
  const root = claudeTranscript(session, folder);
  const { service, children, sessions } = landing();
  const to = `session:${parentId('claude-code', session)}`;
  await withEnv({ CLAUDE_CONFIG_DIR: root }, async () => {
    for (const host of [`example-other-machine-${t}`, undefined]) {
      const answer = await service.request({ key: `k-other-host-${host ?? 'none'}-${t}`, to, text: '', ...(host ? { host } : {}), ...person }, trusted);
      assert.match((answer as { reason: string }).reason, new RegExp(`^no such agent: nothing on this machine answers to ${to}`));
    }
  });
  assert.deepEqual(children, []);
  assert.deepEqual(sessions, []);
});

// A resume that its daemon left halfway: the key keeps a mark, and the next
// daemon looks for the session before it answers a repeat of that key.

type Pane = { paneId: string; agent?: string; agentSessionId?: string; formerId?: string };

/** The socket file of the herdr both daemons talk to. A herdr that starts again makes it anew. */
const herdrSocket = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'bw-herdr-')), 'herdr.sock');
const herdrStarts = (): void => {
  fs.writeFileSync(`${herdrSocket}.next`, '');
  fs.renameSync(`${herdrSocket}.next`, herdrSocket);
};
herdrStarts();

/** A herdr that lists `panes`, and finds a moved pane by the id it had before, as `pane.get` does. */
const herdrOf = (panes: () => Pane[]): never =>
  ({
    socketPath: 'this machine',
    paneList: async () => panes(),
    paneGet: async (id: string) => {
      const found = panes().find((pane) => pane.paneId === id || pane.formerId === id);
      if (!found) throw new HerdrApiError('pane_not_found', `no pane ${id}`);
      return found;
    },
  }) as never;

let runs = 0;

/** One daemon's service over the store both share: `cut` leaves a resume where its daemon stopped, before or after the pane is known. */
function daemonOf(panes: () => Pane[], cut?: 'before-pane' | 'after-pane', now?: () => number): { service: ResumeService; started: string[] } {
  const started: string[] = [];
  const service = new ResumeService({
    watches: { deliver: () => {} } as unknown as WatchService,
    clientFor: async () => herdrOf(panes),
    herdrSocket: () => herdrSocket,
    ...(now ? { now } : {}),
    reading: () => ({ at: 'now', load: 0.1 }),
    resumeChild: async (holder, target, onPane) => {
      started.push(target.id);
      if (cut === 'before-pane') return new Promise<never>(() => {});
      // As src/core/resume.ts writes it: the run first, then the pane, and from there on the record shows no exit.
      const resumedAt = `2026-01-01T00:00:00.${String((runs += 1)).padStart(3, '0')}Z`;
      upsertChild(holder.id, { ...target, paneId: '', resumedAt });
      onPane?.('w1:p50');
      upsertChild(holder.id, { ...target, paneId: 'w1:p50', resumedAt, exitedAt: undefined });
      if (cut === 'after-pane') return new Promise<never>(() => {});
      return { paneId: 'w1:p50', session: String(target.session?.value), text: 'resumed' };
    },
    resumeSession: async (record) => {
      started.push(record.id);
      if (cut) return new Promise<never>(() => {});
      return { session: 'example-root', text: 'resumed' };
    },
  });
  return { service, started };
}

async function cutShort(service: ResumeService, started: string[], request: { key: string; to: string }): Promise<void> {
  void service.request({ ...request, text: '' }, trusted);
  while (!started.length) await new Promise((resolve) => setTimeout(resolve, 5));
}

const withSession = (id: string) => child(id, { session: { kind: 'id', value: `example-${id}` } });

test('a resume cut off after its harness started is answered as resumed, and nothing starts again', async () => {
  setup([withSession('c-cut-runs')]);
  const request = { key: 'cut-runs', to: 'child:c-cut-runs' };
  const first = daemonOf(() => [], 'after-pane');
  await cutShort(first.service, first.started, request);
  const next = daemonOf(() => [{ paneId: 'w1:p50', agent: 'claude', agentSessionId: 'example-c-cut-runs' }]);
  const answer = await next.service.request({ ...request, text: '' }, trusted);
  assert.equal(answer.outcome, 'resumed', JSON.stringify(answer));
  assert.equal((answer as { paneId?: string }).paneId, 'w1:p50');
  assert.deepEqual(next.started, []);
  assert.deepEqual(await next.service.request({ ...request, text: '' }, trusted), answer, 'and the key keeps that answer');
});

test('a resume cut off before any harness could start runs once more', async () => {
  setup([withSession('c-cut-early'), withSession('c-cut-gone')]);
  const early = { key: 'cut-early', to: 'child:c-cut-early' };
  const before = daemonOf(() => [], 'before-pane');
  await cutShort(before.service, before.started, early);
  const next = daemonOf(() => []);
  assert.equal((await next.service.request({ ...early, text: '' }, trusted)).outcome, 'resumed');
  assert.deepEqual(next.started, ['c-cut-early'], 'no pane was known, so no start command went out');

  const gone = { key: 'cut-gone', to: 'child:c-cut-gone' };
  const after = daemonOf(() => [], 'after-pane');
  await cutShort(after.service, after.started, gone);
  const last = daemonOf(() => [{ paneId: 'w1:p1' }]);
  const answer = await last.service.request({ ...gone, text: '' }, trusted);
  assert.equal(answer.outcome, 'resumed', JSON.stringify(answer));
  assert.deepEqual(last.started, ['c-cut-gone'], 'the pane it opened is gone, and so is what ran there');
});

test('a resume cut off where nothing shows whether a harness started is refused, and the reason says where to look', async () => {
  setup([withSession('c-cut-unsure')]);
  const request = { key: 'cut-unsure', to: 'child:c-cut-unsure' };
  const first = daemonOf(() => [], 'after-pane');
  await cutShort(first.service, first.started, request);
  const next = daemonOf(() => [{ paneId: 'w1:p50' }]);
  const answer = await next.service.request({ ...request, text: '' }, trusted);
  assert.deepEqual(answer, { outcome: 'refused', reason: 'cut off: the daemon stopped while it was starting worker-c-cut-unsure, which may or may not run now. Look at herdr pane w1:p50. If that is the tab of worker-c-cut-unsure and the session does not run there, close it, then ask again' });
  assert.deepEqual(next.started, []);

  const deaf = daemonOf(() => { throw new Error('example: herdr is gone'); });
  setup([withSession('c-cut-deaf')]);
  const second = daemonOf(() => [], 'after-pane');
  await cutShort(second.service, second.started, { key: 'cut-deaf', to: 'child:c-cut-deaf' });
  const unheard = (await deaf.service.request({ key: 'cut-deaf', to: 'child:c-cut-deaf', text: '' }, trusted)) as { reason: string };
  assert.match(unheard.reason, /^cut off: .*herdr did not answer/);
  assert.deepEqual(deaf.started, []);
});

test('a root session has no pane on its mark, so a cut resume of one starts again only when a person asks again', async () => {
  const root = saveParent({ ...emptyParent('claude-code', 'example-root', os.tmpdir(), {}), host: hostName() });
  const request = { key: 'cut-root', to: `session:${root.id}` };
  const first = daemonOf(() => [], 'before-pane');
  await cutShort(first.service, first.started, request);
  const next = daemonOf(() => []);
  const answer = (await next.service.request({ ...request, text: '' }, trusted)) as { outcome: string; reason: string };
  assert.equal(answer.outcome, 'refused');
  assert.match(answer.reason, /^cut off: .*Look for session example-root in herdr/);
  assert.deepEqual(next.started, []);
});

test('a resume whose mark cannot be written does not start', async () => {
  setup([withSession('c-unmarked')]);
  const real = store();
  const started: string[] = [];
  const service = new ResumeService({
    store: () => new Proxy(real, { get: (target, key) => (key === 'putMeta' ? () => { throw new Error('example: no space left') } : (Reflect.get(target, key) as unknown)) }),
    watches: { deliver: () => {} } as unknown as WatchService,
    clientFor: async () => ({ paneList: async () => [] }) as never,
    reading: () => ({ at: 'now', load: 0.1 }),
    resumeChild: async (_holder, target) => {
      started.push(target.id);
      return { text: 'resumed' };
    },
  });
  const answer = (await service.request({ key: 'unmarked', to: 'child:c-unmarked', text: '' }, trusted)) as { outcome: string; reason: string };
  assert.equal(answer.outcome, 'refused');
  assert.match(answer.reason, /^not started: .*no space left/);
  assert.deepEqual(started, []);
});

test('a cut resume leaves alone a child that another act brought back since, whose pane shows no session yet', async () => {
  setup([withSession('c-cut-taken')]);
  const request = { key: 'cut-taken', to: 'child:c-cut-taken' };
  const first = daemonOf(() => [], 'before-pane');
  await cutShort(first.service, first.started, request);
  const holder = listParents().find((parent) => parent.children.some((entry) => entry.id === 'c-cut-taken'));
  assert.ok(holder);
  upsertChild(holder.id, { ...withSession('c-cut-taken'), paneId: 'w1:p77', exitedAt: undefined });
  const next = daemonOf(() => [{ paneId: 'w1:p77', agent: 'claude' }]);
  const answer = await next.service.request({ ...request, text: '' }, trusted);
  assert.deepEqual(answer, { outcome: 'refused', reason: 'already live: worker-c-cut-taken (child c-cut-taken) still runs in pane w1:p77' });
  assert.deepEqual(next.started, []);
});

test('a pane that moved, or that another herdr server opened, is no proof that a cut resume ended', async () => {
  setup([withSession('c-cut-moved'), withSession('c-cut-herdr')]);
  const moved = { key: 'cut-moved', to: 'child:c-cut-moved' };
  const first = daemonOf(() => [], 'after-pane');
  await cutShort(first.service, first.started, moved);
  const next = daemonOf(() => [{ paneId: 'w2:p3', formerId: 'w1:p50' }]);
  const answer = (await next.service.request({ ...moved, text: '' }, trusted)) as { outcome: string; reason: string };
  assert.match(answer.reason ?? answer.outcome, /^cut off: .*Look at herdr pane w2:p3\./, 'the text names the id the pane has now');
  assert.deepEqual(next.started, []);

  const other = { key: 'cut-herdr', to: 'child:c-cut-herdr' };
  const second = daemonOf(() => [], 'after-pane');
  await cutShort(second.service, second.started, other);
  herdrStarts();
  const last = daemonOf(() => []);
  const unsure = (await last.service.request({ ...other, text: '' }, trusted)) as { outcome: string; reason: string };
  assert.match(unsure.reason ?? unsure.outcome, /^cut off: .*herdr may have restarted since/);
  assert.deepEqual(last.started, []);
});

test('a second request for a root whose start was cut starts no second copy, and one made after the person read so does', async () => {
  const root = saveParent({ ...emptyParent('claude-code', 'example-root-two', os.tmpdir(), {}), host: hostName() });
  const to = `session:${root.id}`;
  let clock = Date.parse('2026-01-01T10:00:00.000Z');
  const now = (): number => (clock += 1_000);
  const first = daemonOf(() => [], 'before-pane', now);
  await cutShort(first.service, first.started, { key: 'two-a', to });
  const waited = new Date(now()).toISOString();
  const next = daemonOf(() => [], undefined, now);
  // The one that waited in line is asked first, and nobody has asked for the cut one yet.
  const b = (await next.service.request({ key: 'two-b', to, text: '', asked: waited }, trusted)) as { outcome: string; reason: string };
  assert.match(b.reason ?? b.outcome, /^cut off: .*for another request.*Look for it in herdr/);
  assert.match(((await next.service.request({ key: 'two-a', to, text: '' }, trusted)) as { reason: string }).reason, /^cut off: /);
  const later = (await next.service.request({ key: 'two-c', to, text: '', asked: waited }, trusted)) as { outcome: string; reason: string };
  assert.match(later.reason ?? later.outcome, /^cut off: /, 'the answer to the first key does not free the others that waited');
  assert.deepEqual(next.started, []);
  assert.equal((await next.service.request({ key: 'two-d', to, text: '' }, trusted)).outcome, 'resumed', 'a request the person made since passes');
  assert.deepEqual(next.started, [root.id]);
});

test('a session the person opened in a pane of their own is answered as resumed, and its holder hears no false notice', async () => {
  setup([withSession('c-cut-own')]);
  const request = { key: 'cut-own', to: 'child:c-cut-own' };
  const first = daemonOf(() => [], 'before-pane');
  await cutShort(first.service, first.started, request);
  const holder = listParents().find((parent) => parent.children.some((entry) => entry.id === 'c-cut-own'));
  assert.ok(holder);
  const next = daemonOf(() => [{ paneId: 'w1:p88', agent: 'claude', agentSessionId: 'example-c-cut-own' }]);
  assert.equal((await next.service.request({ ...request, text: '' }, trusted)).outcome, 'resumed');
  assert.equal((store().reportsSince(holder.id, { bytes: 0, units: 0 })?.reports ?? []).filter((report) => report.resumed?.childId === 'c-cut-own').length, 0);
});

test('the packaged resume puts the pane on the mark before the harness starts', async (t) => {
  const world = fakeWorld('w1');
  let held = false;
  const fake = await startFakeHerdr({ respond: (request) => world.respond(request), wait: (request) => (['agent.start', 'pane.send_input'].includes(request.method) ? ((held = true), new Promise<void>(() => {})) : undefined) });
  t.after(() => fake.stop());
  setup([withSession('c-wired')]);
  const service = new ResumeService({ watches: { deliver: () => {} } as unknown as WatchService, clientFor: async () => new HerdrClient({ socketPath: fake.socketPath }), herdrSocket: () => fake.socketPath, reading: () => ({ at: 'now', load: 0.1 }) });
  void service.request({ key: 'wired', to: 'child:c-wired', text: '' }, trusted);
  await until('the start command', () => held);
  const mark = store().meta<{ began?: { tellsPane: boolean; paneId?: string; herdr?: string } }>('resume', 'wired')?.began;
  assert.equal(mark?.tellsPane, true);
  assert.ok(mark?.paneId, 'the mark names the pane by the time a start command goes out');
  assert.ok(mark?.herdr, 'and the herdr server it belongs to');
});

test('a child whose cut start left a pane the person closed starts again on a new request', async () => {
  setup([withSession('c-cut-closed')]);
  const to = 'child:c-cut-closed';
  // An older outcome names the same pane id, which another herdr server gave.
  store().putMeta('resume', 'a-closed-before', { answer: { outcome: 'refused', reason: 'cut off: example' }, at: new Date().toISOString(), cut: { paneId: 'w1:p50', run: { child: 'c-cut-closed', resumedAt: '2025-01-01T00:00:00.000Z' }, herdr: 'example-other-server' } });
  const first = daemonOf(() => [], 'after-pane');
  await cutShort(first.service, first.started, { key: 'closed-a', to });
  let panes: Pane[] = [{ paneId: 'w1:p50' }];
  const next = daemonOf(() => panes);
  assert.match(((await next.service.request({ key: 'closed-a', to, text: '' }, trusted)) as { reason: string }).reason, /^cut off: .*close it, then ask again/);
  assert.match(((await next.service.request({ key: 'closed-b', to, text: '' }, trusted)) as { reason: string }).reason, /^already live: /, 'the pane is still there');
  panes = [];
  const answer = await next.service.request({ key: 'closed-c', to, text: '' }, trusted);
  assert.equal(answer.outcome, 'resumed', JSON.stringify(answer));
  assert.deepEqual(next.started, ['c-cut-closed']);
});

test('a request that says it was made after it arrived counts from its arrival', async () => {
  const root = saveParent({ ...emptyParent('claude-code', 'example-root-clock', os.tmpdir(), {}), host: hostName() });
  const to = `session:${root.id}`;
  let clock = Date.parse('2026-01-01T10:00:00.000Z');
  const now = (): number => clock;
  const first = daemonOf(() => [], 'before-pane', now);
  await cutShort(first.service, first.started, { key: 'clock-a', to });
  const next = daemonOf(() => [], undefined, now);
  await next.service.request({ key: 'clock-a', to, text: '' }, trusted);
  const ahead = (await next.service.request({ key: 'clock-b', to, text: '', asked: '2026-01-02T00:00:00.000Z' }, trusted)) as { outcome: string; reason: string };
  assert.match(ahead.reason ?? ahead.outcome, /^cut off: /);
  clock += 1_000;
  assert.equal((await next.service.request({ key: 'clock-c', to, text: '' }, trusted)).outcome, 'resumed');
});

test('a herdr that restarts while it is asked for the pane proves nothing', async () => {
  setup([withSession('c-cut-swap')]);
  const request = { key: 'cut-swap', to: 'child:c-cut-swap' };
  const first = daemonOf(() => [], 'after-pane');
  await cutShort(first.service, first.started, request);
  let asks = 0;
  // The pane list comes first, and the new server answers the question about the pane.
  const next = daemonOf(() => {
    if ((asks += 1) === 2) herdrStarts();
    return [];
  });
  const answer = (await next.service.request({ ...request, text: '' }, trusted)) as { outcome: string; reason: string };
  assert.match(answer.reason ?? answer.outcome, /^cut off: /);
  assert.deepEqual(next.started, []);
});

test('a cut start whose pane moved to another workspace is still the child, and its holder hears that it is back', async () => {
  setup([withSession('c-cut-away')]);
  const request = { key: 'cut-away', to: 'child:c-cut-away' };
  const first = daemonOf(() => [], 'after-pane');
  await cutShort(first.service, first.started, request);
  const holder = listParents().find((parent) => parent.children.some((entry) => entry.id === 'c-cut-away'));
  assert.ok(holder);
  const next = daemonOf(() => [{ paneId: 'w2:p3', formerId: 'w1:p50', agent: 'claude', agentSessionId: 'example-c-cut-away' }]);
  assert.equal((await next.service.request({ ...request, text: '' }, trusted)).outcome, 'resumed');
  assert.equal((store().reportsSince(holder.id, { bytes: 0, units: 0 })?.reports ?? []).filter((report) => report.resumed?.childId === 'c-cut-away').length, 1);
});

test('after a herdr restart, a child whose record names another pane is not called live without proof', async () => {
  setup([withSession('c-cut-blind')]);
  const request = { key: 'cut-blind', to: 'child:c-cut-blind' };
  const first = daemonOf(() => [], 'before-pane');
  await cutShort(first.service, first.started, request);
  const holder = listParents().find((parent) => parent.children.some((entry) => entry.id === 'c-cut-blind'));
  assert.ok(holder);
  upsertChild(holder.id, { ...withSession('c-cut-blind'), paneId: 'w1:p77', exitedAt: undefined });
  herdrStarts();
  const next = daemonOf(() => []);
  assert.match(((await next.service.request({ ...request, text: '' }, trusted)) as { reason: string }).reason, /^cut off: .*herdr may have restarted since/);
  assert.deepEqual(next.started, []);
});

test('a new request starts no second copy while the cut start runs in a pane that moved to another workspace, or that herdr cannot answer for', async () => {
  setup([withSession('c-cut-moved-on')]);
  const to = 'child:c-cut-moved-on';
  const first = daemonOf(() => [], 'after-pane');
  await cutShort(first.service, first.started, { key: 'moved-a', to });
  // The harness still waits on a question, so herdr shows no session. Its list has the pane's new id only, and pane.get still takes the old one.
  let panes = (): Pane[] => [{ paneId: 'w2:p3', formerId: 'w1:p50' }];
  const next = daemonOf(() => panes());
  assert.match(((await next.service.request({ key: 'moved-a', to, text: '' }, trusted)) as { reason: string }).reason, /^cut off: /);
  const moved = (await next.service.request({ key: 'moved-b', to, text: '' }, trusted)) as { outcome: string; reason: string };
  assert.deepEqual(next.started, [], 'no second copy beside the moved pane');
  assert.match(moved.reason ?? moved.outcome, /^already live: /);
  panes = () => {
    throw new HerdrApiError('example_failure', 'herdr could not answer');
  };
  const unanswered = (await next.service.request({ key: 'moved-c', to, text: '' }, trusted)) as { outcome: string; reason: string };
  assert.deepEqual(next.started, [], 'an error other than pane_not_found proves nothing');
  assert.match(unanswered.reason ?? unanswered.outcome, /^already live: /);
});

test('a closed pane frees only the child and the run whose start was cut in it', async () => {
  setup([withSession('c-cut-x'), withSession('c-cut-y')]);
  const first = daemonOf(() => [], 'after-pane');
  await cutShort(first.service, first.started, { key: 'run-x', to: 'child:c-cut-x' });
  // The pane closes only after the first card said where to look.
  let panes: Pane[] = [{ paneId: 'w1:p50' }];
  const looking = daemonOf(() => panes);
  assert.match(((await looking.service.request({ key: 'run-x', to: 'child:c-cut-x', text: '' }, trusted)) as { reason: string }).reason, /^cut off: /);
  panes = [];
  const next = daemonOf(() => []);
  const holder = listParents().find((parent) => parent.children.some((entry) => entry.id === 'c-cut-y'));
  assert.ok(holder);
  // Another child runs in a pane of the same id, in a herdr this one knows nothing of.
  upsertChild(holder.id, { ...withSession('c-cut-y'), paneId: 'w1:p50', resumedAt: '2026-02-01T00:00:00.000Z', exitedAt: undefined });
  const other = (await next.service.request({ key: 'run-y', to: 'child:c-cut-y', text: '' }, trusted)) as { outcome: string; reason: string };
  assert.match(other.reason ?? other.outcome, /^already live: /, 'the outcome of one child says nothing of another');
  // The same child, brought back since by its parent.
  const x = readParent(holder.id)?.children.find((entry) => entry.id === 'c-cut-x');
  assert.ok(x);
  upsertChild(holder.id, { ...x, resumedAt: '2026-02-01T00:00:00.000Z' });
  const later = (await next.service.request({ key: 'run-x2', to: 'child:c-cut-x', text: '' }, trusted)) as { outcome: string; reason: string };
  assert.match(later.reason ?? later.outcome, /^already live: /, 'nor of a later run');
  assert.deepEqual(next.started, []);
});

test('a cut start never starts beside a run its parent began since, even one this herdr does not know', async () => {
  setup([withSession('c-cut-since'), withSession('c-cut-same')]);
  const holder = listParents().find((parent) => parent.children.some((entry) => entry.id === 'c-cut-since'));
  assert.ok(holder);
  for (const [id, cut, paneId] of [['c-cut-since', 'before-pane', 'w1:p77'], ['c-cut-same', 'after-pane', 'w1:p50']] as const) {
    const request = { key: `since-${id}`, to: `child:${id}` };
    const first = daemonOf(() => [], cut);
    await cutShort(first.service, first.started, request);
    upsertChild(holder.id, { ...withSession(id), paneId, resumedAt: '2026-02-01T00:00:00.000Z', exitedAt: undefined });
    const next = daemonOf(() => []);
    const answer = (await next.service.request({ ...request, text: '' }, trusted)) as { outcome: string; reason: string };
    assert.deepEqual(next.started, [], `no second copy of ${id}`);
    assert.match(answer.reason ?? answer.outcome, /^already live: /);
  }
});
