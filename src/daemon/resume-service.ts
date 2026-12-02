// Resume on request (docs/design/watch-plugins.md, "Resume on request"). A
// card answer can arrive after the agent that posted the card retired. A
// trusted plugin asks the daemon to bring that agent's session back, and the
// answer becomes the resumed session's first message. The daemon resolves the
// target against its records, runs the resume as the act of the parent that
// owned the agent, rebuilds a removed worktree at its recorded head, keeps
// one live copy, keeps at most RESUME_CAP running at once, and answers each
// key once.
import fs from 'node:fs';
import { listParents } from '../core/registry.ts';
import { store as openedStore } from '../core/store/index.ts';
import type { Store } from '../core/store/interface.ts';
import type { ChildRecord, ParentRecord } from '../core/types.ts';
import { archivedRecord } from '../core/exited.ts';
import { adoptArchived, dispositionOf } from '../core/disposition.ts';
import { holdsSession, sessionOf } from '../core/resume.ts';
import { LOCAL_HOST, hostOf } from '../core/machine.ts';
import type { HerdrClient } from '../core/herdr-client.ts';
import { spawnResume } from '../core/spawn-resume.ts';
import { resumeSession } from '../core/session-resume.ts';
import { bandOf, readLocal, type Reading } from '../core/load-band.ts';
import { recoverWorktree, WorktreeUnrecoverable, type Git, type RecordedHead } from '../core/worktree-recover.ts';
import { commitPluginEvent, messageInbox } from '../core/watches.ts';
import type { WatchService } from './watch-service.ts';

/** At most this many resumes run at once on one machine. */
export const RESUME_CAP = 2;
/** The keys a machine remembers: the last 1,000, or a day's, whichever is longer. */
export const RESUME_KEYS = 1_000;
export const RESUME_KEY_MS = 24 * 60 * 60_000;
/** How long a queued request waits for a place before the daemon gives up on it. */
export const RESUME_QUEUE_MS = 15 * 60_000;

/** What a plugin hears about one request. */
export type ResumeAnswer =
  | { outcome: 'resumed'; paneId?: string; session?: string; text: string }
  | { outcome: 'queued'; position: number; reason: string }
  | { outcome: 'refused'; reason: string };

/** The reasons a refusal starts with, which a plugin can branch on. */
export type ResumeRefusal = 'no such agent' | 'worktree unrecoverable' | 'machine busy' | 'no parent record' | 'already live' | 'not allowed';

/** A request, as a plugin sends it. */
export interface ResumeRequest {
  /** The dedupe key, which the plugin sets from the card id and the answer's id. */
  key: string;
  /** `session:<registry id>`, `child:<child id>`, `pane:<pane id>` or `name:<agent name>`. */
  to: string;
  /** The answer, which becomes the resumed session's first message. */
  text: string;
  /** The card the answer is for, which the message names. */
  card?: string;
}

/** Who asked: a plugin, by name, and the test the daemon applies to the target. */
export interface Requester {
  plugin: string;
  /** Whether the plugin may resume at all: a granted attached plugin, or a supervised one whose preset sets mayResume. */
  mayResume: boolean;
  /** Whether the plugin's visibility includes an owner key. */
  sees: (owner: { ownerId: string; ownerChildId?: string; registryId?: string }) => boolean;
}

/** One agent a target names. */
type Resolved =
  | { kind: 'child'; parent: ParentRecord; child: ChildRecord; owner: { ownerId: string; ownerChildId: string }; adoptFrom?: string }
  | { kind: 'session'; record: ParentRecord; owner: { ownerId: string; registryId: string } };

export interface ResumeServiceOptions {
  watches: WatchService;
  /** The herdr of each machine, by host. */
  clientFor: (host: string) => Promise<HerdrClient>;
  store?: () => Store;
  log?: (message: string) => void;
  now?: () => number;
  /** This machine's load, which a test replaces. */
  reading?: () => Reading;
  git?: Git;
  /** Run the resume of a child as its parent's act. A test replaces it. */
  resumeChild?: (parent: ParentRecord, child: ChildRecord) => Promise<{ paneId?: string; session?: string; text: string }>;
  /** Run the resume of a session's own record. A test replaces it. */
  resumeSession?: (record: ParentRecord) => Promise<{ paneId?: string; session?: string; text: string }>;
}

export class ResumeService {
  private readonly options: ResumeServiceOptions;
  private readonly storeOf: () => Store;
  private readonly log: (message: string) => void;
  private readonly now: () => number;
  private running = 0;
  private readonly queue: { request: ResumeRequest; requester: Requester; resolve: (answer: ResumeAnswer) => void; until: number }[] = [];
  /** The requests running or queued now, by key, so a repeat joins the first. */
  private readonly inFlight = new Map<string, Promise<ResumeAnswer>>();

  constructor(options: ResumeServiceOptions) {
    this.options = options;
    this.storeOf = options.store ?? (() => openedStore());
    this.log = options.log ?? (() => {});
    this.now = options.now ?? (() => Date.now());
  }

  /**
   * Take one request. A key seen before answers its first outcome. A request
   * over the cap answers `queued` at once through `onQueued`, and the returned
   * promise settles when it runs or when the daemon gives up on it.
   */
  request(request: ResumeRequest, requester: Requester, onQueued: (answer: ResumeAnswer) => void = () => {}): Promise<ResumeAnswer> {
    const remembered = this.storeOf().meta<{ answer: ResumeAnswer; at: string }>('resume', request.key);
    if (remembered) return Promise.resolve(remembered.answer);
    const joining = this.inFlight.get(request.key);
    if (joining) return joining;
    const work = this.decide(request, requester, onQueued).then((answer) => {
      this.inFlight.delete(request.key);
      // A queued answer is not an outcome: only what the request came to is kept for its key.
      if (answer.outcome !== 'queued') this.remember(request.key, answer);
      return answer;
    });
    this.inFlight.set(request.key, work);
    return work;
  }

  private async decide(request: ResumeRequest, requester: Requester, onQueued: (answer: ResumeAnswer) => void): Promise<ResumeAnswer> {
    if (!requester.mayResume) return refuse('not allowed', `plugin ${requester.plugin} may not resume an agent: a person grants that to an attached plugin, or to a supervised one with mayResume in its preset`);
    const resolved = resolveResumeTarget(request.to, this.storeOf());
    if ('error' in resolved) return refuse(resolved.refusal, resolved.error);
    if (!requester.sees(resolved.owner)) return refuse('not allowed', `the visibility of plugin ${requester.plugin} does not include ${request.to}`);
    if (this.running >= RESUME_CAP) {
      const position = this.queue.length + 1;
      const queued: ResumeAnswer = { outcome: 'queued', position, reason: `${RESUME_CAP} resumes run on this machine now; this one is number ${position} in line` };
      onQueued(queued);
      return new Promise<ResumeAnswer>((resolve) => {
        this.queue.push({ request, requester, resolve, until: this.now() + RESUME_QUEUE_MS });
      });
    }
    return this.run(request, requester, resolved);
  }

  private async run(request: ResumeRequest, requester: Requester, resolved: Resolved): Promise<ResumeAnswer> {
    this.running += 1;
    try {
      const band = bandOf((this.options.reading ?? readLocal)());
      if (band.band === 'high') return refuse('machine busy', `this machine's band is high (${band.because.join(', ')})`);
      if (resolved.kind === 'child') {
        const { parent, child } = resolved;
        if (hostOf(child) !== LOCAL_HOST) return refuse('not allowed', `${child.name} ran on machine ${hostOf(child)}, whose own daemon resumes it there`);
        if (!child.exitedAt) return refuse('already live', `${child.name} (child ${child.id}) still runs in pane ${child.paneId ?? 'unknown'}`);
        if (await this.liveInHerdr(child)) return refuse('already live', `herdr shows the session of ${child.name} in a pane now`);
        const recovered = await this.recover(child);
        if (recovered && 'refused' in recovered) return recovered.refused;
        // A child its retired parent's archive kept moves to the adopter first, so the resume is the adopter's act.
        if (resolved.adoptFrom) adoptArchived(parent, resolved.adoptFrom, child);
        const started = await (this.options.resumeChild ?? ((owner, target) => this.resumeChildHere(owner, target)))(parent, child);
        this.firstMessage(requester.plugin, resolved.owner, request);
        return { outcome: 'resumed', ...started };
      }
      const started = await (this.options.resumeSession ?? ((record) => this.resumeSessionHere(record)))(resolved.record);
      this.firstMessage(requester.plugin, resolved.owner, request);
      return { outcome: 'resumed', ...started };
    } catch (error) {
      const message = (error as Error).message;
      if (error instanceof WorktreeUnrecoverable) return refuse('worktree unrecoverable', message.replace(/^worktree unrecoverable: /, ''));
      if (/already runs|is alive|still runs/.test(message)) return refuse('already live', message);
      return refuse('not allowed', message);
    } finally {
      this.running -= 1;
      this.next();
    }
  }

  /** Start the oldest queued request that has not waited past its bound, now a place is free. */
  private next(): void {
    while (this.queue.length && this.running < RESUME_CAP) {
      const waiting = this.queue.shift();
      if (!waiting) return;
      if (this.now() > waiting.until) {
        waiting.resolve(refuse('machine busy', `the request waited ${RESUME_QUEUE_MS / 60_000} minutes for a place and the daemon gave up on it`));
        continue;
      }
      const resolved = resolveResumeTarget(waiting.request.to, this.storeOf());
      if ('error' in resolved) waiting.resolve(refuse(resolved.refusal, resolved.error));
      else void this.run(waiting.request, waiting.requester, resolved).then(waiting.resolve);
    }
  }

  /** Whether herdr shows the child's harness session in a pane, which the registry may not know yet. */
  private async liveInHerdr(child: ChildRecord): Promise<boolean> {
    const session = sessionOf(child);
    if (!session) return false;
    try {
      const client = await this.options.clientFor(hostOf(child));
      return (await client.paneList()).some((pane) => holdsSession(pane, session));
    } catch {
      return false;
    }
  }

  /**
   * Rebuild a worktree retirement removed, at the head it recorded. A child
   * that ran in a directory still on disk, or in the shared checkout, needs
   * nothing.
   */
  private async recover(child: ChildRecord): Promise<{ refused: ResumeAnswer } | undefined> {
    if (!child.cwd || fs.existsSync(child.cwd)) return undefined;
    const head = recordedHead(child);
    if (!head) return { refused: refuse('worktree unrecoverable', `${child.cwd} is gone, and retirement recorded no head SHA for it`) };
    const recovered = await recoverWorktree(head, this.options.git);
    this.log(`resume: rebuilt ${head.worktree} at ${head.sha} from ${recovered.from ?? 'the repository'} on branch ${recovered.branch ?? head.branch}`);
    return undefined;
  }

  private async resumeChildHere(parent: ParentRecord, child: ChildRecord): Promise<{ paneId?: string; session?: string; text: string }> {
    const result = await spawnResume(this.options.clientFor, parent.id, { target: child.id });
    const session = result.action === 'resumed' ? result.session.value : undefined;
    return { ...(result.child.paneId ? { paneId: result.child.paneId } : {}), ...(session ? { session } : {}), text: `resumed ${result.child.name} under ${parent.id}` };
  }

  private async resumeSessionHere(record: ParentRecord): Promise<{ paneId?: string; session?: string; text: string }> {
    const text = await resumeSession(await this.options.clientFor(LOCAL_HOST), record.id);
    return { session: record.session, text: text.split('\n')[0] ?? 'resumed' };
  }

  /** The answer, as the resumed session's first message, fenced as plugin data, through the inbox a message uses. */
  private firstMessage(plugin: string, owner: { ownerId: string; ownerChildId?: string }, request: ResumeRequest): void {
    const store = this.storeOf();
    const inbox = messageInbox(store, plugin, owner, this.now());
    const text = `${request.card ? `This answers card ${request.card}, which this session posted before it retired. ` : ''}Plugin ${plugin} asked Bellwether to resume this session with it.\n\n${request.text}`;
    const appended = commitPluginEvent(store, inbox.id, { type: 'event', id: `resume-${request.key}`.slice(0, 200), at: new Date(this.now()).toISOString(), kind: 'message', text, ...(request.card ? { meta: { card: request.card.slice(0, 200) } } : {}) }, this.now());
    if (appended.event) this.options.watches.deliver(appended.event);
  }

  private remember(key: string, answer: ResumeAnswer): void {
    const store = this.storeOf();
    store.putMeta('resume', key, { answer, at: new Date(this.now()).toISOString() });
    const kept = store.listMeta<{ at: string }>('resume').sort((a, b) => b.value.at.localeCompare(a.value.at));
    for (const [index, entry] of kept.entries()) if (index >= RESUME_KEYS && this.now() - Date.parse(entry.value.at) > RESUME_KEY_MS) store.removeMeta('resume', entry.key);
  }
}

function refuse(reason: ResumeRefusal, detail: string): ResumeAnswer {
  return { outcome: 'refused', reason: `${reason}: ${detail}` };
}

/** The head retirement recorded for a worktree it removed, when it recorded one. */
export function recordedHead(child: ChildRecord): RecordedHead | undefined {
  const head = child.retireHead;
  const intent = child.retireIntent;
  if (!head || !intent?.repo || !intent.worktree) return undefined;
  return { repo: intent.repo, worktree: intent.worktree, branch: head.branch, sha: head.sha, ...(head.pr !== undefined ? { pr: head.pr } : {}) };
}

/**
 * Resolve a resume target against the registry, each parent's archive of
 * exited children and the session records. A target two records answer to
 * is refused with both, never guessed.
 */
export function resolveResumeTarget(to: string, store: Store, parents: readonly ParentRecord[] = listParents()): Resolved | { error: string; refusal: ResumeRefusal } {
  const at = to.indexOf(':');
  const kind = at > 0 ? to.slice(0, at) : '';
  const value = at > 0 ? to.slice(at + 1) : '';
  if (!value || !['session', 'child', 'pane', 'name'].includes(kind)) return { error: `to is session:<registry id>, child:<child id>, pane:<pane id> or name:<agent name>, and ${JSON.stringify(to)} is none of them`, refusal: 'no such agent' };
  const found = new Map<string, { label: string; resolved: Resolved | { error: string; refusal: ResumeRefusal } }>();
  const asChild = (parent: ParentRecord, child: ChildRecord, archived: boolean): void => {
    const key = `child:${child.id}`;
    if (found.has(key)) return;
    const owner = { ownerId: key, ownerChildId: child.id };
    // A parent session that retired named what became of its children. Adopted
    // ones resume as the adopter's act; freed ones have no parent to act for them.
    const disposition = dispositionOf(parent, parents);
    let resolved: Resolved | { error: string; refusal: ResumeRefusal } = { kind: 'child', parent, child, owner };
    if (disposition?.kind === 'freed') resolved = { error: `${parent.id} retired and freed its children, so no parent acts for child ${child.id}`, refusal: 'no parent record' };
    else if (disposition?.kind === 'adopted') {
      const adopter = parents.find((candidate) => candidate.id === disposition.to);
      resolved = adopter ? { kind: 'child', parent: adopter, child, owner, ...(archived ? { adoptFrom: parent.id } : {}) } : { error: `${parent.id} retired and handed its children to ${disposition.to}, whose record this machine no longer holds`, refusal: 'no parent record' };
    }
    found.set(key, { label: `child ${child.id} of ${parent.id}`, resolved });
  };
  for (const parent of parents) {
    const self = { kind: 'session' as const, record: parent, owner: { ownerId: parent.id, registryId: parent.id } };
    const sessionMatches = (kind === 'session' && parent.id === value) || (kind === 'pane' && parent.paneId === value) || (kind === 'name' && parent.agentName === value);
    if (sessionMatches) found.set(`session:${parent.id}`, { label: `session ${parent.id}`, resolved: self });
    for (const child of parent.children) {
      if ((kind === 'child' && child.id === value) || (kind === 'pane' && child.paneId === value) || (kind === 'name' && (child.agentName === value || child.name === value))) asChild(parent, child, false);
    }
    for (const entry of store.archived(parent.id)) {
      const matches = (kind === 'child' && entry.id === value) || (kind === 'pane' && entry.paneId === value) || (kind === 'name' && (entry.agentName === value || entry.name === value));
      if (!matches) continue;
      const child = archivedRecord(parent.id, entry.id);
      if (child) asChild(parent, child, true);
    }
    // A child its parent freed answers to nobody, and a resume has no parent to run as.
    for (const freed of parent.freed ?? []) {
      const matches = (kind === 'child' && freed.id === value) || (kind === 'pane' && freed.paneId === value) || (kind === 'name' && freed.name === value);
      if (matches && !found.has(`child:${freed.id}`)) found.set(`child:${freed.id}`, { label: `child ${freed.id}, freed by ${parent.id}`, resolved: { error: `${parent.id} freed child ${freed.id}, so no parent acts for it`, refusal: 'no parent record' } });
    }
  }
  const matches = [...found.values()];
  if (!matches.length) return { error: `nothing on this machine answers to ${to}`, refusal: 'no such agent' };
  if (matches.length > 1) return { error: `${to} matches ${matches.map((match) => match.label).join(' and ')}; name one of them`, refusal: 'no such agent' };
  return (matches[0] as { resolved: Resolved | { error: string; refusal: ResumeRefusal } }).resolved;
}
