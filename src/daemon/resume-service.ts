// Resume on request (docs/design/watch-plugins.md, "Resume on request"). A
// card answer can arrive after the agent that posted the card retired. A
// trusted plugin asks the daemon to bring that agent's session back, and the
// answer becomes the resumed session's first message. The daemon resolves the
// target against its records, brings the session back where its parent link
// says (`resumeLanding` in src/core/authority.ts, issue #596), rebuilds a
// removed worktree at its recorded head, keeps one live copy, keeps at most
// RESUME_CAP running at once, and answers each key once.
import { requireSession, sessionOf as holderSessionOf } from '../core/holder.ts';
import fs from 'node:fs';
import os from 'node:os';
import { emptyParent, listParents, parentId, readParent, saveParent } from '../core/registry.ts';
import { store as openedStore } from '../core/store/index.ts';
import type { Store } from '../core/store/interface.ts';
import type { ChildRecord, FreedChild, Harness, ParentRecord } from '../core/types.ts';
import { resumeLanding, type ResumeLanding, type ResumeLink } from '../core/authority.ts';
import { knowledgeKey } from '../core/knowledge.ts';
import { cardOfChild, cardOfSession, learnResumed, parentRelater, type Relater } from '../core/knowledge-lineage.ts';
import { localMachineId } from '../core/machine-identity.ts';
import { writeReport } from '../core/report.ts';
import { hostName } from '../core/spawn.ts';
import { archivedRecord } from '../core/exited.ts';
import { adoptArchived, dispositionOf } from '../core/disposition.ts';
import { holdsSession, sessionOf } from '../core/resume.ts';
import { LOCAL_HOST, hostOf } from '../core/machine.ts';
import { HerdrApiError, type HerdrClient, type HerdrPane, resolveSocketPath } from '../core/herdr-client.ts';
import { ChildBusyError, withChildLock } from '../core/child-lock.ts';
import { spawnResume } from '../core/spawn-resume.ts';
import { resumeSession } from '../core/session-resume.ts';
import path from 'node:path';
import { descriptors, harnessNamed } from '../core/harnesses/index.ts';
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
export type ResumeRefusal = 'no such agent' | 'worktree unrecoverable' | 'machine busy' | 'no parent record' | 'already live' | 'consulted now' | 'not allowed' | 'cut off' | 'not started';

/** A request, as a plugin sends it. */
export interface ResumeRequest {
  /** The dedupe key, which the plugin sets from the card id and the answer's id. */
  key: string;
  /** `session:<registry id>`, `child:<child id>`, `pane:<pane id>` or `name:<agent name>`. */
  to: string;
  /** The answer, which becomes the resumed session's first message. */
  text: string;
  /** The card the answer is for, which the message and the lineage name. */
  card?: string;
  /** When the request was made, for one that waited before it reached this daemon. The daemon takes its arrival otherwise. */
  asked?: string;
  /**
   * `person` when a person's own act asked, such as an answer saved on a card
   * (issue #596). It changes where a session whose parent link is gone comes
   * back, and the daemon reads it only from a plugin that may resume.
   */
  by?: 'person';
  /**
   * The machine the request starts the session on, as the inbox names it: the
   * host its person approved at pairing. A request that carries no text may
   * bring a session no record answers back by its transcript only when this
   * names this machine (issue #861).
   */
  host?: string;
}

/** Who asked: a plugin, by name, and the test the daemon applies to the target. */
export interface Requester {
  plugin: string;
  /** Whether the plugin may resume at all: a granted attached plugin, or a supervised one whose preset sets mayResume. */
  mayResume: boolean;
  /** Whether the plugin's visibility includes an owner key. */
  sees: (owner: { ownerId: string; ownerChildId?: string; registryId?: string }) => boolean;
}

/** What a session's own record is made from when it has none: its harness, session, folder and launch. */
interface SessionFacts {
  harness: string;
  session?: string;
  cwd?: string;
  route?: ChildRecord['route'];
  model?: { provider: string; id: string };
}

type Owner = { ownerId: string; ownerChildId?: string; registryId?: string };

/** One agent a target names, with the parent link its records give it. */
type Resolved = {
  label: string;
  owner: Owner;
  link: ResumeLink;
  /** A child record a parent's registry or archive keeps. */
  held?: { parent: ParentRecord; child: ChildRecord; archived: boolean };
  /** The session's own record, when it has one. */
  record?: ParentRecord;
  /** What its own record is made from when it has none. */
  facts?: SessionFacts;
  /** Whether the transcript fallback found it, which passes no first message (issue #861). */
  fromTranscript?: true;
};

/** An error refusal: `noMatch` when no record answered to the target at all, which the transcript fallback may then try. */
type Resolution = Resolved | { error: string; refusal: ResumeRefusal; noMatch?: true };

/** Where a started session runs, and what the plugin hears of it. */
interface Started {
  paneId?: string;
  session?: string;
  text: string;
  /** What the holder hears about a model that came from the record. */
  recordedModel?: string;
}

/** The mark of a resume could not be written, so the resume did not start. */
class MarkNotKept extends Error {}

/**
 * What a key holds while its resume runs. A daemon that stops there leaves
 * the mark, and the next one looks for the session before it answers a repeat
 * of the key (issue #971). The mark carries the answer a repeat gets from a
 * daemon that predates it, so no older daemon starts a second copy either.
 */
interface ResumeMark {
  at: string;
  /** Whether the pane goes on the mark before the harness starts. Only a child's resume tells (`onTab` in src/core/resume.ts). */
  tellsPane: boolean;
  /** The pane the resume opened or kept, written before any start command goes out. */
  paneId?: string;
  /** The run of the child in that pane: its id and the `resumedAt` its record took before the pane opened. Any later start of it has another. */
  run?: { child: string; resumedAt?: string };
  /** The herdr server that ran then. A later one knows none of its panes, whatever still runs from them. */
  herdr?: string;
  /** The session of a resume that tells no pane, so another request for it sees this one (`cutElsewhere`). */
  session?: string;
}

/** What a key keeps: the outcome of its request, or the mark of a resume under way. */
interface KeptKey {
  answer: ResumeAnswer;
  at: string;
  began?: ResumeMark;
  /**
   * On a `cut off` outcome, what its mark named. A request older than the
   * outcome does not start that session either, and one made after the person
   * closed that pane does not take the child for a live one.
   */
  cut?: Pick<ResumeMark, 'session' | 'paneId' | 'run' | 'herdr'>;
}

/** Whether a record still describes the run a mark names, in the pane it opened. */
function isRun(child: ChildRecord, { paneId, run }: Pick<ResumeMark, 'paneId' | 'run'>): boolean {
  return paneId !== undefined && run?.resumedAt !== undefined && run.child === child.id && run.resumedAt === child.resumedAt && paneId === child.paneId;
}

/** Where a look for a cut resume ended: its session runs, nothing it started can run, or a refusal. */
type CutLook = { runs: string; ours: boolean } | 'nothing-started' | { refused: ResumeAnswer };

export interface ResumeServiceOptions {
  watches: WatchService;
  /** The herdr of each machine, by host. */
  clientFor: (host: string) => Promise<HerdrClient>;
  store?: () => Store;
  log?: (message: string) => void;
  now?: () => number;
  /** This machine's load, which a test replaces. */
  reading?: () => Reading;
  /** The socket of this machine's herdr, whose file names the server that runs now. It is the one the daemon's own client dials. */
  herdrSocket?: () => string;
  git?: Git;
  /** Run the resume of a child as its holder's act, and name its pane before any start command goes out. A test replaces it. */
  resumeChild?: (parent: ParentRecord, child: ChildRecord, onPane?: (paneId: string) => void) => Promise<Started>;
  /** Run the resume of a session's own record. A test replaces it. */
  resumeSession?: (record: ParentRecord) => Promise<Started>;
}

const stillRuns = (child: ChildRecord): ResumeAnswer => refuse('already live', `${child.name} (child ${child.id}) still runs in pane ${child.paneId ?? 'unknown'}`);

export class ResumeService {
  private readonly options: ResumeServiceOptions;
  private readonly storeOf: () => Store;
  private readonly log: (message: string) => void;
  private readonly now: () => number;
  private running = 0;
  private readonly queue: { request: ResumeRequest; requester: Requester; began?: ResumeMark; resolve: (answer: ResumeAnswer) => void; until: number }[] = [];
  /** The requests running or queued now, by key, so a repeat joins the first. */
  private readonly inFlight = new Map<string, Promise<ResumeAnswer>>();
  /** The keys whose start runs in this daemon now, past their mark. */
  private readonly starting = new Set<string>();

  constructor(options: ResumeServiceOptions) {
    this.options = options;
    this.storeOf = options.store ?? (() => openedStore());
    this.log = options.log ?? (() => {});
    this.now = options.now ?? (() => Date.now());
  }

  /**
   * Resolve a request's target: against the records first, and for a person's
   * request that no record answers, by its transcript on this machine (issue #861).
   */
  private resolve(request: ResumeRequest): Resolution {
    const stored = resolveResumeTarget(request.to, this.storeOf());
    if (!('error' in stored) || !stored.noMatch) return stored;
    return foundInTranscript(request) ?? stored;
  }

  /**
   * Take one request. A key seen before answers its first outcome. A request
   * over the cap answers `queued` at once through `onQueued`, and the returned
   * promise settles when it runs or when the daemon gives up on it.
   */
  request(given: ResumeRequest, requester: Requester, onQueued: (answer: ResumeAnswer) => void = () => {}): Promise<ResumeAnswer> {
    // A request is never newer than its arrival, whatever the clock it was made by.
    const arrived = new Date(this.now()).toISOString();
    const request = { ...given, asked: given.asked && given.asked < arrived ? given.asked : arrived };
    // A resume under way here has its mark on the key, so the repeat joins it before the store is read.
    const joining = this.inFlight.get(request.key);
    if (joining) return joining;
    const kept = this.storeOf().meta<KeptKey>('resume', request.key);
    if (kept && !kept.began) return Promise.resolve(kept.answer);
    const work = this.decide(request, requester, onQueued, kept?.began).then((answer) => {
      this.inFlight.delete(request.key);
      // A queued answer is not an outcome: only what the request came to is kept for its key.
      if (answer.outcome !== 'queued') {
        try {
          this.remember(request.key, answer);
        } catch (error) {
          // The mark stays on the key, so a repeat looks for the session instead of starting it again.
          this.log(`resume: could not keep the outcome of ${request.key}: ${(error as Error).message}`);
        }
      }
      return answer;
    });
    this.inFlight.set(request.key, work);
    return work;
  }

  private async decide(request: ResumeRequest, requester: Requester, onQueued: (answer: ResumeAnswer) => void, began?: ResumeMark): Promise<ResumeAnswer> {
    if (!requester.mayResume) return refuse('not allowed', `plugin ${requester.plugin} may not resume an agent: a person grants that to an attached plugin, or to a supervised one with mayResume in its preset`);
    const resolved = this.resolve(request);
    if ('error' in resolved) return refuse(resolved.refusal, resolved.error);
    if (!requester.sees(resolved.owner)) return refuse('not allowed', `the visibility of plugin ${requester.plugin} does not include ${request.to}`);
    if (this.running >= RESUME_CAP) {
      const position = this.queue.length + 1;
      const queued: ResumeAnswer = { outcome: 'queued', position, reason: `${RESUME_CAP} resumes run on this machine now; this one is number ${position} in line` };
      onQueued(queued);
      return new Promise<ResumeAnswer>((resolve) => {
        this.queue.push({ request, requester, ...(began ? { began } : {}), resolve, until: this.now() + RESUME_QUEUE_MS });
      });
    }
    return this.run(request, requester, resolved, began);
  }

  private async run(request: ResumeRequest, requester: Requester, resolved: Resolved, began?: ResumeMark): Promise<ResumeAnswer> {
    this.running += 1;
    try {
      // An earlier daemon stopped while it ran this key. The look comes first,
      // because the record of a resume cut halfway reads as a live child, and
      // a busy machine changes nothing about a session that already runs.
      const look = began ? await this.lookForCut(request, resolved, began) : undefined;
      if (began && look && typeof look === 'object') {
        if ('refused' in look) return look.refused;
        return await this.settleCut(request, requester, resolved, look);
      }
      const band = bandOf((this.options.reading ?? readLocal)());
      if (band.band === 'high') return refuse('machine busy', `this machine's band is high (${band.because.join(', ')})`);
      const held = resolved.held;
      if (held && hostOf(held.child) !== LOCAL_HOST) return refuse('not allowed', `${held.child.name} ran on machine ${hostOf(held.child)}, whose own daemon resumes it there`);
      if (held && !held.child.exitedAt && look !== 'nothing-started' && !(await this.cutPaneClosed(held.child))) return stillRuns(held.child);
      const consulted = await this.runsNow(resolved);
      if (consulted === 'live') return refuse('already live', `herdr shows the session of ${resolved.label} in a pane now`);
      const byPerson = request.by === 'person';
      const ask = { byPerson, ...(consulted ? { consulted } : {}) };
      const first = resumeLanding(resolved.link, ask);
      if ('refused' in first) return refuse(first.refused, first.detail);
      if (held) {
        const recovered = await this.recover(held.child);
        if (recovered && 'refused' in recovered) return recovered.refused;
      }
      const herdr = await this.options.clientFor(LOCAL_HOST).then(() => this.herdrServer(), () => undefined);
      // The link is read again with nothing left to await before the act, so a
      // parent that retired while the worktree came back hands the child to the
      // holder its retirement named, never to a registry that is gone
      // (model/ResumeLink.tla, StaleLink).
      const current = this.resolve(request);
      if ('error' in current) return refuse(current.refusal, current.error);
      // The lock was free since the record was read, so another act may have brought the child back in a pane that shows no session yet.
      const child = current.held?.child;
      if (child && !child.exitedAt && (held?.child.exitedAt || child.paneId !== held?.child.paneId || child.resumedAt !== held?.child.resumedAt)) return stillRuns(child);
      const landing = resumeLanding(current.link, ask);
      if ('refused' in landing) return refuse(landing.refused, landing.detail);
      const why = { by: byPerson ? 'inbox' : `plugin ${requester.plugin}`, plugin: requester.plugin, ...(request.card ? { card: request.card } : {}) };
      if (landing.as === 'child') return await this.resumeAsChild(request, requester, current, landing.holder, why, { ...(herdr ? { herdr } : {}) });
      return await this.resumeOwnRecord(request, requester, current, landing, why, { ...(herdr ? { herdr } : {}) });
    } catch (error) {
      if (error instanceof MarkNotKept) return refuse('not started', error.message);
      const message = (error as Error).message;
      if (error instanceof WorktreeUnrecoverable) return refuse('worktree unrecoverable', message.replace(/^worktree unrecoverable: /, ''));
      if (/already runs|is alive|still runs/.test(message)) return refuse('already live', message);
      return refuse('not allowed', message);
    } finally {
      this.running -= 1;
      this.next();
    }
  }

  /** Mark the key before `start` runs, and again with the pane before any start command goes into it. A mark that cannot be written stops the start. */
  private async marked(key: string, how: Pick<ResumeMark, 'tellsPane' | 'herdr' | 'session'>, start: (onPane: (paneId: string, run: ResumeMark['run']) => void) => Promise<Started>): Promise<Started> {
    const at = new Date(this.now()).toISOString();
    const mark = (paneId?: string, run?: ResumeMark['run']): void => {
      const began: ResumeMark = { at, ...how, ...(paneId ? { paneId } : {}), ...(run ? { run } : {}) };
      const answer = refuse('cut off', 'a daemon stopped while it was starting the session, which may or may not run now. Look for it in herdr. If no pane runs it, ask again');
      try {
        this.storeOf().putMeta('resume', key, { answer, at, began } satisfies KeptKey);
      } catch (error) {
        throw new MarkNotKept(`the daemon could not record that it starts the session, so it did not start it: ${(error as Error).message}`);
      }
    };
    mark();
    this.starting.add(key);
    try {
      return await start(mark);
    } finally {
      this.starting.delete(key);
    }
  }

  /**
   * What another key's resume of the same root session means for this one. A
   * child's record names its pane before its harness starts, and a root's does
   * not, so only the other key's mark shows that a harness may run. A request
   * the person made after that key was answered `cut off` passes, because the
   * answer told them to look first.
   */
  private cutElsewhere(key: string, session: string | undefined, asked: string): ResumeAnswer | undefined {
    if (!session) return undefined;
    const store = this.storeOf();
    for (const other of store.listMeta<KeptKey>('resume')) {
      if (other.key === key) continue;
      const { began, cut, at, answer } = other.value;
      if (began?.session === session) {
        if (this.starting.has(other.key)) return refuse('already live', `another request is starting session ${session} now`);
        // Nobody may ask for that key again, and its mark would then refuse the session for good, so it ends here as cut off.
        if (!this.inFlight.has(other.key)) store.putMeta('resume', other.key, { answer, at: new Date(this.now()).toISOString(), cut: { session } } satisfies KeptKey);
      } else if (cut?.session !== session || at < asked) continue;
      return refuse('cut off', `a daemon stopped while it was starting session ${session} for another request, and it may or may not run now. Look for it in herdr. If no pane runs it, ask again`);
    }
    return undefined;
  }

  /**
   * Look for the session of a resume an earlier daemon left halfway, under the
   * lock its resume takes. Only a pane that shows the session proves that it
   * runs. Nothing the resume started can run when its mark names no pane, or a
   * pane that the same herdr server says it does not have. A pane that is
   * still there proves neither, because its harness may be about to name the
   * session. The record is read again here, since another act may have brought
   * the child back since. That run may be in another herdr, which this one
   * knows nothing of, so a record that reads as live for any run but the
   * mark's always refuses.
   */
  private async lookForCut(request: ResumeRequest, resolved: Resolved, began: ResumeMark): Promise<CutLook> {
    const child = resolved.held?.child;
    const root = resolved.record ? holderSessionOf(resolved.record)?.session : resolved.facts?.session;
    const session = child ? sessionOf(child) : root ? { value: root, kind: 'id' as const } : undefined;
    const name = child?.name ?? resolved.label;
    const unsure = (because = '', paneId = began.paneId): CutLook => {
      const where = paneId ? `Look at herdr pane ${paneId}. If that is the tab of ${name} and the session does not run there, close it, then ask again` : `Look for session ${session?.value ?? resolved.label} in herdr. If no pane runs it, ask again`;
      return { refused: refuse('cut off', `the daemon stopped while it was starting ${name}, which may or may not run now${because}. ${where}`) };
    };
    const look = async (): Promise<CutLook> => {
      const now = this.resolve(request);
      const record = 'error' in now ? undefined : now.held?.child;
      const running = record?.exitedAt ? undefined : record?.paneId;
      // Bellwether's own pane, under the id it has now: a pane that moved to another workspace took a new one.
      const ours = async (paneId: string): Promise<boolean> => !child || paneId === began.paneId || paneId === running || (began.paneId !== undefined && (await client.paneGet(began.paneId).then((pane) => pane.paneId === paneId, () => false)));
      const client = await this.options.clientFor(child ? hostOf(child) : LOCAL_HOST);
      const shown = session ? (await client.paneList()).find((pane) => holdsSession(pane, session)) : undefined;
      if (shown) {
        // A consultation reads the session in that pane, and a resume beside it would be a second copy.
        const consulted = await this.runsNow(resolved, began.at);
        return consulted === undefined || consulted === 'live' ? { runs: shown.paneId, ours: await ours(shown.paneId) } : { refused: refuse('consulted now', consulted) };
      }
      if (!began.tellsPane) return unsure();
      const sameHerdr = began.herdr !== undefined && began.herdr === this.herdrServer();
      const restarted = sameHerdr ? '' : ', and herdr may have restarted since';
      if (record && running && !isRun(record, began)) return sameHerdr ? { refused: stillRuns(record) } : unsure(restarted);
      if (began.paneId && !(await this.paneGone(client, began.paneId, began.herdr))) {
        // A pane that moved to another workspace has another id on the person's screen.
        const { paneId } = await client.paneGet(began.paneId).catch(() => ({ paneId: began.paneId }));
        return unsure(restarted, paneId);
      }
      return 'nothing-started';
    };
    const key = child ? child.id : `parent:${resolved.record?.id ?? resolved.label}`;
    try {
      return await withChildLock(key, resolved.label, `look for the cut resume of ${resolved.label}`, look);
    } catch (error) {
      return unsure(error instanceof ChildBusyError ? ', and another act holds it' : ', and herdr did not answer');
    }
  }

  /**
   * Whether a child reads as live only because a start of it was cut, in a
   * pane that has closed since. The `cut off` answer tells the person to close
   * it and ask again, and nothing else may have recorded the end by then.
   */
  private async cutPaneClosed(child: ChildRecord): Promise<boolean> {
    if (hostOf(child) !== LOCAL_HOST) return false;
    // Other children, other runs and other herdr servers use the same pane ids, so the outcome has to name this very run.
    const cut = this.storeOf().listMeta<KeptKey>('resume').map((entry) => entry.value.cut).find((one) => one && isRun(child, one));
    if (!cut?.paneId) return false;
    try {
      return await this.paneGone(await this.options.clientFor(LOCAL_HOST), cut.paneId, cut.herdr);
    } catch {
      return false;
    }
  }

  /** Which herdr server runs now: each one makes its socket file anew. Nothing when the file cannot be read, which proves nothing. */
  private herdrServer(): string | undefined {
    try {
      const { ino, birthtimeMs, ctimeMs } = fs.statSync((this.options.herdrSocket ?? resolveSocketPath)());
      return `${ino}:${birthtimeMs || ctimeMs}`;
    } catch {
      return undefined;
    }
  }

  /**
   * Whether a pane is provably gone: the herdr server that opened it says so.
   * herdr finds a pane that moved by the id it had before, which its pane list
   * leaves out. A server that started in between knows no earlier pane.
   */
  private async paneGone(client: HerdrClient, paneId: string, herdr: string | undefined): Promise<boolean> {
    if (herdr === undefined || herdr !== this.herdrServer()) return false;
    try {
      await client.paneGet(paneId);
      return false;
    } catch (error) {
      if (error instanceof HerdrApiError && error.code === 'pane_not_found') return herdr === this.herdrServer();
      throw error;
    }
  }

  /** Finish what a cut resume left undone for a session that runs: its holder's notice, its lineage and its first message. */
  private async settleCut(request: ResumeRequest, requester: Requester, resolved: Resolved, { runs: paneId, ours }: { runs: string; ours: boolean }): Promise<ResumeAnswer> {
    const child = resolved.held?.child;
    const session = child ? sessionOf(child)?.value : resolved.record ? holderSessionOf(resolved.record)?.session : resolved.facts?.session;
    const runs: Started = { paneId, ...(session ? { session } : {}), text: `${resolved.label} runs in pane ${paneId}` };
    const byPerson = request.by === 'person';
    const landing = resumeLanding(resolved.link, { byPerson });
    const why = { by: byPerson ? 'inbox' : `plugin ${requester.plugin}`, plugin: requester.plugin, ...(request.card ? { card: request.card } : {}) };
    // A person may have opened the session in a pane of their own. The child did not come back there, so its holder hears nothing.
    if ('refused' in landing || !ours) {
      this.firstMessage(requester.plugin, resolved.owner, request);
      return { outcome: 'resumed', ...runs };
    }
    if (landing.as === 'child') return this.resumeAsChild(request, requester, resolved, landing.holder, why, { runs });
    return this.resumeOwnRecord(request, requester, resolved, landing, why, { runs });
  }

  /** Bring a child back under the parent or adopter that holds it now, and tell that holder. */
  private async resumeAsChild(request: ResumeRequest, requester: Requester, resolved: Resolved, holderId: string, why: Why, { runs, herdr }: { runs?: Started; herdr?: string }): Promise<ResumeAnswer> {
    const held = resolved.held as NonNullable<Resolved['held']>;
    const asked = new Date(this.now()).toISOString();
    // A child its retired parent's archive kept moves to the adopter first, so the resume is the adopter's act.
    const holder = readParent(holderId);
    if (!holder) return refuse('no parent record', `${holderId}, which holds ${held.child.name}, has no record on this machine now`);
    if (holder.id !== held.parent.id && held.archived) adoptArchived(holder, held.parent.id, held.child);
    const record = (): ChildRecord | undefined => readParent(holder.id)?.children.find((entry) => entry.id === held.child.id);
    const runOf = (): ResumeMark['run'] => {
      const { resumedAt } = record() ?? {};
      return { child: held.child.id, ...(resumedAt ? { resumedAt } : {}) };
    };
    const { recordedModel, ...started } = runs ?? (await this.marked(request.key, { tellsPane: true, ...(herdr ? { herdr } : {}) }, (onPane) => (this.options.resumeChild ?? ((owner, target, told) => this.resumeChildHere(owner, target, told)))(holder, held.child, (paneId) => onPane(paneId, runOf()))));
    const now = record() ?? held.child;
    const at = now.startedAt && now.startedAt >= asked ? now.startedAt : asked;
    if (now.session?.value) learnResumed(cardOfChild(now), parentRelater(holder), at, why, { launch: true });
    // The holder hears it from its spool, so a holder that runs nowhere now reads it when it comes back.
    writeReport({ parentId: holder.id, childId: now.id, childName: now.name, status: 'progress', text: `${heldNotice(now.name, why, started.paneId)}${recordedModel ? ` ${recordedModel}` : ''}`, resumed: { childId: now.id, ...why, at } });
    this.firstMessage(requester.plugin, resolved.owner, request);
    return { outcome: 'resumed', ...started };
  }

  /** Bring a session back by its own record: a root, or a freed session at its peer address. */
  private async resumeOwnRecord(request: ResumeRequest, requester: Requester, resolved: Resolved, landing: Exclude<ResumeLanding, { refused: unknown } | { as: 'child' }>, why: Why, { runs, herdr }: { runs?: Started; herdr?: string }): Promise<ResumeAnswer> {
    const record = resolved.record ?? ownRecord(resolved.facts);
    if (!record) return refuse('no such agent', `${resolved.label} has no session on record to bring back by itself`);
    const at = new Date(this.now()).toISOString();
    const session = holderSessionOf(record)?.session;
    const cut = runs ? undefined : this.cutElsewhere(request.key, session, request.asked ?? at);
    if (cut) return cut;
    const started = runs ?? (await this.marked(request.key, { tellsPane: false, ...(herdr ? { herdr } : {}), ...(session ? { session } : {}) }, () => (this.options.resumeSession ?? ((own) => this.resumeSessionHere(own)))(record)));
    const holder: Relater = landing.as === 'freed' ? { address: landing.address, name: `freed at ${landing.address}`, host: record.host } : { address: 'root', name: 'root', host: record.host };
    learnResumed(cardOfSession(record), holder, at, why);
    if (!resolved.fromTranscript) this.firstMessage(requester.plugin, { ownerId: record.id, registryId: record.id }, request);
    return { outcome: 'resumed', ...started };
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
      const resolved = this.resolve(waiting.request);
      if ('error' in resolved) waiting.resolve(refuse(resolved.refusal, resolved.error));
      else void this.run(waiting.request, waiting.requester, resolved, waiting.began).then(waiting.resolve);
    }
  }

  /**
   * Whether herdr shows the session in a pane now, which the registry may not
   * know yet: `live` for a session at work, or the sentence that says it runs
   * as a consultation (issue #596). Nothing when no pane holds it.
   */
  private async runsNow(resolved: Resolved, since = ''): Promise<string | 'live' | undefined> {
    const held = resolved.held?.child;
    const recordSession = resolved.record ? holderSessionOf(resolved.record)?.session : undefined;
    const session = held ? sessionOf(held) : recordSession ? { value: recordSession, kind: 'id' as const } : resolved.facts?.session ? { value: resolved.facts.session, kind: 'id' as const } : undefined;
    if (!session) return undefined;
    let shown = false;
    try {
      const client = await this.options.clientFor(held ? hostOf(held) : LOCAL_HOST);
      shown = (await client.paneList()).some((pane) => holdsSession(pane, session));
    } catch {
      return undefined;
    }
    if (!shown) return undefined;
    const kind = held?.kind ?? (resolved.record ? cardOfSession(resolved.record).kind : undefined);
    const entry = kind ? this.storeOf().knowledge(knowledgeKey(kind, session.value)) : undefined;
    if (entry?.consulting) return `${resolved.label} runs as a consultation that ${entry.consulting.by} started at ${entry.consulting.at}, and a resume beside it would be a second copy of one transcript`;
    if (entry?.lineage[0]?.kind === 'consulted' && entry.lineage[0].at > since) return `${resolved.label} runs as the consultation ${entry.lineage[0].name ?? entry.lineage[0].address} started at ${entry.lineage[0].at}, and a resume beside it would be a second copy of one transcript`;
    return 'live';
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

  private async resumeChildHere(parent: ParentRecord, child: ChildRecord, onPane?: (paneId: string) => void): Promise<Started> {
    const result = await spawnResume(this.options.clientFor, parent.id, { target: child.id, ...(onPane ? { onTab: (tab) => onPane(tab.paneId) } : {}) });
    const session = result.action === 'resumed' ? result.session.value : undefined;
    const recordedModel = result.action === 'resumed' ? result.recordedModel : undefined;
    return { ...(recordedModel ? { recordedModel } : {}), ...(result.child.paneId ? { paneId: result.child.paneId } : {}), ...(session ? { session } : {}), text: `resumed ${result.child.name} under ${parent.id}${recordedModel ? `. ${recordedModel}` : ''}` };
  }

  private async resumeSessionHere(record: ParentRecord): Promise<Started> {
    const text = await resumeSession(await this.options.clientFor(LOCAL_HOST), record.id);
    return { session: requireSession(record, 'Resuming a session').session, text: text.split('\n')[0] ?? 'resumed' };
  }

  /** The answer, as the resumed session's first message, fenced as plugin data, through the inbox a message uses. */
  private firstMessage(plugin: string, owner: Owner, request: ResumeRequest): void {
    const store = this.storeOf();
    const inbox = messageInbox(store, plugin, owner, this.now());
    const text = `${request.card ? `This answers card ${request.card}, which this session posted before it retired. ` : ''}Plugin ${plugin} asked Bellwether to resume this session with it.\n\n${request.text}`;
    const appended = commitPluginEvent(store, inbox.id, { type: 'event', id: `resume-${request.key}`.slice(0, 200), at: new Date(this.now()).toISOString(), kind: 'message', text, ...(request.card ? { meta: { card: request.card.slice(0, 200) } } : {}) }, this.now());
    if (appended.event) this.options.watches.deliver(appended.event);
  }

  private remember(key: string, answer: ResumeAnswer): void {
    const store = this.storeOf();
    const mark = answer.outcome === 'refused' && answer.reason.startsWith('cut off') ? store.meta<KeptKey>('resume', key)?.began : undefined;
    const cut = mark && { ...(mark.session ? { session: mark.session } : {}), ...(mark.paneId ? { paneId: mark.paneId } : {}), ...(mark.run ? { run: mark.run } : {}), ...(mark.herdr ? { herdr: mark.herdr } : {}) };
    store.putMeta('resume', key, { answer, at: new Date(this.now()).toISOString(), ...(cut ? { cut } : {}) } satisfies KeptKey);
    const kept = store.listMeta<{ at: string }>('resume').sort((a, b) => b.value.at.localeCompare(a.value.at));
    for (const [index, entry] of kept.entries()) if (index >= RESUME_KEYS && this.now() - Date.parse(entry.value.at) > RESUME_KEY_MS) store.removeMeta('resume', entry.key);
  }
}

/** Who asked, as the lineage and the holder's notice record it: `inbox` for a person's act, otherwise the plugin. */
type Why = { by: string; plugin: string; card?: string };

/** What the holder reads when a child of its comes back without its asking. */
function heldNotice(name: string, why: Why, paneId: string | undefined): string {
  const asked = why.by === 'inbox' ? `the person's answer${why.card ? ` on card ${why.card}` : ''} reached it through plugin ${why.plugin}` : `plugin ${why.plugin} asked${why.card ? ` with card ${why.card}` : ''}`;
  return `${name} came back as your child: ${asked}, and Bellwether resumed it${paneId ? ` in pane ${paneId}` : ''}. Its reports reach you as before.`;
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

/** A session's own record, read or made from what its child record kept, for a resume that brings it back by itself. */
function ownRecord(facts: SessionFacts | undefined): ParentRecord | undefined {
  if (!facts?.session || !facts.cwd) return undefined;
  const id = parentId(facts.harness as Harness, facts.session);
  return (
    readParent(id) ??
    saveParent(
      emptyParent(facts.harness as Harness, facts.session, facts.cwd, {
        host: hostName() || os.hostname(),
        machineId: localMachineId(),
        ...(facts.route ? { route: facts.route } : {}),
        ...(facts.model ? { model: { provider: facts.model.provider, id: facts.model.id, source: 'session' as const } } : {}),
      }),
    )
  );
}

function factsOf(entry: Pick<ChildRecord, 'harness' | 'session' | 'cwd' | 'route' | 'model'> | FreedChild): SessionFacts {
  const model = 'model' in entry ? entry.model : undefined;
  const route = 'route' in entry ? entry.route : undefined;
  return { harness: entry.harness, ...(entry.session?.value ? { session: entry.session.value } : {}), ...(entry.cwd ? { cwd: entry.cwd } : {}), ...(route ? { route } : {}), ...(model ? { model: { provider: model.provider, id: model.id } } : {}) };
}

/**
 * Resolve a resume target against the registry, each parent's archive of
 * exited children, the freed lists and the session records, with the parent
 * link each one has. A session whose own record is a child somewhere resolves
 * to that child, so it comes back with its parent link. A target two records
 * answer to is refused with both, never guessed.
 */
export function resolveResumeTarget(to: string, store: Store, parents: readonly ParentRecord[] = listParents()): Resolution {
  const at = to.indexOf(':');
  const kind = at > 0 ? to.slice(0, at) : '';
  const value = at > 0 ? to.slice(at + 1) : '';
  if (!value || !['session', 'child', 'pane', 'name'].includes(kind)) return { error: `to is session:<registry id>, child:<child id>, pane:<pane id> or name:<agent name>, and ${JSON.stringify(to)} is none of them`, refusal: 'no such agent' };
  const found = new Map<string, Resolution>();
  // The session record each child id runs as, so the child brings its own record along.
  const ownOf = (childId: string): ParentRecord | undefined => parents.find((record) => record.childId === childId || record.peerAddress === childId);
  const linkOf = (parent: ParentRecord, child: ChildRecord): ResumeLink => {
    // A parent session that retired named what became of its children.
    const disposition = dispositionOf(parent, parents);
    if (disposition?.kind === 'freed') return { kind: 'freed', address: child.id, why: `${parent.id} retired and freed its children, so no parent acts for child ${child.id}` };
    if (disposition?.kind === 'adopted') {
      const adopter = parents.find((candidate) => candidate.id === disposition.to);
      return adopter ? { kind: 'adopter', holder: adopter.id } : { kind: 'adopter-gone', why: `${parent.id} retired and handed its children to ${disposition.to}, whose record this machine no longer holds` };
    }
    return { kind: 'parent', holder: parent.id };
  };
  const asChild = (parent: ParentRecord, child: ChildRecord, archived: boolean): void => {
    const key = `child:${child.id}`;
    if (found.has(key)) return;
    const own = ownOf(child.id);
    found.set(key, { label: `child ${child.id} of ${parent.id}`, owner: { ownerId: key, ownerChildId: child.id, ...(own ? { registryId: own.id } : {}) }, link: linkOf(parent, child), held: { parent, child, archived }, ...(own ? { record: own } : {}), facts: factsOf(child) });
  };
  const asFreed = (parent: ParentRecord, freed: FreedChild): void => {
    const key = `child:${freed.id}`;
    if (found.has(key)) return;
    const own = ownOf(freed.id);
    found.set(key, { label: `child ${freed.id}, freed by ${parent.id}`, owner: { ownerId: key, ownerChildId: freed.id, ...(own ? { registryId: own.id } : {}) }, link: { kind: 'freed', address: freed.id, why: `${parent.id} freed child ${freed.id}, so no parent acts for it` }, ...(own ? { record: own } : {}), facts: factsOf(freed) });
  };
  /** Where a child id is held now: a registry, an archive or a freed list. */
  const holderOf = (childId: string): (() => void) | undefined => {
    for (const parent of parents) {
      const live = parent.children.find((entry) => entry.id === childId);
      if (live) return () => asChild(parent, live, false);
      if (store.archived(parent.id).some((entry) => entry.id === childId)) {
        const child = archivedRecord(parent.id, childId);
        if (child) return () => asChild(parent, child, true);
      }
      const freed = parent.freed?.find((entry) => entry.id === childId);
      if (freed) return () => asFreed(parent, freed);
    }
    return undefined;
  };
  // A child record answers to its harness session, by the session's value or by
  // the registry id a record of its own would have (issue #861).
  const holdsSession = (entry: { harness: string; session?: { value: string } }): boolean =>
    kind === 'session' && entry.session !== undefined && (entry.session.value === value || parentId(entry.harness as Harness, entry.session.value) === value);
  for (const parent of parents) {
    const sessionMatches = (kind === 'session' && parent.id === value) || (kind === 'pane' && parent.paneId === value) || (kind === 'name' && parent.agentName === value);
    if (sessionMatches) {
      const own = parent.childId ?? parent.peerAddress;
      const held = own ? holderOf(own) : undefined;
      if (held) held();
      else if (parent.peerAddress) found.set(`session:${parent.id}`, { label: `session ${parent.id}`, owner: { ownerId: parent.id, registryId: parent.id }, link: { kind: 'freed', address: parent.peerAddress, why: `session ${parent.id} was freed and answers at ${parent.peerAddress}, so no parent acts for it` }, record: parent });
      else found.set(`session:${parent.id}`, { label: `session ${parent.id}`, owner: { ownerId: parent.id, registryId: parent.id }, link: { kind: 'none' }, record: parent });
    }
    for (const child of parent.children) {
      if ((kind === 'child' && child.id === value) || (kind === 'pane' && child.paneId === value) || (kind === 'name' && (child.agentName === value || child.name === value)) || holdsSession(child)) asChild(parent, child, false);
    }
    for (const entry of store.archived(parent.id)) {
      const matches = (kind === 'child' && entry.id === value) || (kind === 'pane' && entry.paneId === value) || (kind === 'name' && (entry.agentName === value || entry.name === value));
      if (!matches && kind !== 'session') continue;
      const child = archivedRecord(parent.id, entry.id);
      if (child && (matches || holdsSession(child))) asChild(parent, child, true);
    }
    for (const freed of parent.freed ?? []) {
      const matches = (kind === 'child' && freed.id === value) || (kind === 'pane' && freed.paneId === value) || (kind === 'name' && freed.name === value) || holdsSession(freed);
      if (matches) asFreed(parent, freed);
    }
  }
  const matches = [...found.values()];
  if (!matches.length) return { error: `nothing on this machine answers to ${to}`, refusal: 'no such agent', noMatch: true };
  if (matches.length > 1) return { error: `${to} matches ${matches.map((match) => ('label' in match ? match.label : match.error)).join(' and ')}; name one of them`, refusal: 'no such agent' };
  return matches[0] as Resolution;
}

/** A session id a target may name: letters, digits, dashes and underscores, never a path. */
const SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;

/**
 * The transcript fallback a person's request takes when no record answers to
 * it (issue #861). The target names a session, the harness registry gives the
 * harness that wrote it, and that harness looks the session up among its
 * transcript roots on this machine. The fallback runs only when a person's act
 * asked, the request names this machine as the machine to start on, and the
 * request carries no text: the session starts in the folder its transcript
 * records, with no message from the requester. A transcript whose folder this
 * machine lacks belongs to another machine and is refused, and so is one a
 * request for another machine names.
 */
function foundInTranscript(request: ResumeRequest): Resolution | undefined {
  if (request.by !== 'person' || !request.to.startsWith('session:')) return undefined;
  const registryId = request.to.slice('session:'.length);
  for (const descriptor of descriptors()) {
    const prefix = `${descriptor.harness}-`;
    if (!registryId.startsWith(prefix)) continue;
    const session = registryId.slice(prefix.length);
    if (!SESSION_ID.test(session)) continue;
    const found = harnessNamed(descriptor.harness)?.conversation.foundTranscript?.(session);
    if (!found) continue;
    // A request for another machine keeps the answer a record lookup gave it.
    if (!namesThisMachine(request.host)) return undefined;
    if (request.text !== '') return { error: `${registryId} has no record here, and a session with no record comes back only on a request that carries no text`, refusal: 'not allowed' };
    if (!folderHere(found.cwd)) {
      return { error: `${registryId} ran in folder ${found.cwd}, which this machine does not have, so its transcript belongs to another machine`, refusal: 'no such agent' };
    }
    return { fromTranscript: true, label: `session ${registryId}`, owner: { ownerId: registryId, registryId }, link: { kind: 'none' }, facts: { harness: descriptor.harness, session, cwd: found.cwd } };
  }
  return undefined;
}

/** Whether a request's `host` names this machine: its hostname, or the name up to its first dot that a card's origin carries. */
function namesThisMachine(host: string | undefined): boolean {
  if (!host) return false;
  const here = (hostName() || os.hostname()).toLowerCase();
  const named = host.toLowerCase();
  return named === here || named === here.split('.')[0];
}

/** Whether a transcript's recorded folder exists on this machine. */
function folderHere(folder: string): boolean {
  if (!path.isAbsolute(folder)) return false;
  try {
    return fs.statSync(folder).isDirectory();
  } catch {
    return false;
  }
}
