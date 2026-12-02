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
import { LOCAL_HOST } from '../../src/core/machine.ts';
import { emptyParent, readParent, saveParent, upsertChild } from '../../src/core/registry.ts';
import { store } from '../../src/core/store/index.ts';
import type { ChildRecord } from '../../src/core/types.ts';
import { ResumeService, type Requester, type ResumeAnswer } from '../../src/daemon/resume-service.ts';
import type { WatchService } from '../../src/daemon/watch-service.ts';
import type { WatchEvent } from '../../src/core/watch-types.ts';
import { ISOLATION_ROOT } from '../fixtures/isolation.ts';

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
