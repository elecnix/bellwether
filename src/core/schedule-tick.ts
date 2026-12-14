// One tick of a scheduled job: message the agent the last tick started, or
// start one only with proof that it ended (docs/design/scheduled-spawns.md,
// "Each tick" and "Liveness, made exact", issue #629).
//
// The decision reads what the daemon holds: the job's record, the registry, the
// sessions connected to the daemon, and one look at herdr when neither the
// registry nor a connection gives an answer. Everything this module changes it
// changes through the transitions in src/core/schedules.ts, which is the only
// writer of a job record.
import type { StopVerdict } from './schedule-end.ts';
import type { HerdrClient, HerdrPane } from './herdr-client.ts';
import { processInfoOf, type ProcessInfo } from './start-check.ts';
import { ancestry, type Liveness } from './ancestry.ts';
import { endJob, followGroup, groupJobs, pauseGroup, holdStreak, coalescedBehind, nextTickNumber, markPending, markUnread, clearUnread, recordSpawn, adoptPending, clearPending, pausesAfter, HOLD_NOTICE_TICKS, HOLD_NOTICE_MS, PENDING_SETTLE_MS } from './schedules.ts';
import type { ChildMessage, ChildRecord, ParentRecord } from './types.ts';
import type { JobAction, JobCurrent, JobRecord, JobSelf, TickWindow } from './schedule-types.ts';
import { ensureScheduleHolder, holderRetired } from './schedule-holder.ts';
import { localChildrenHerdr } from './herdr-link.ts';
import { underGroupLock } from './schedule-lock.ts';
import { wordOf } from './delivery.ts';
import { AgentNotInPane } from './send.ts';
import { herdrView, paneHolding, type HerdrView } from './pane-fate.ts';
import { hostOf, LOCAL_HOST } from './machine.ts';
import type { Store } from './store/interface.ts';

/** The words a tick message shows while its model has not read it. */
const UNREAD: ReadonlySet<string> = new Set(['sending', 'held', 'pushed', 'in doubt']);
/** How long a message the daemon never answered for counts as never sent, so a tick does not coalesce behind it forever. */
export const MESSAGE_ANSWER_MS = 5 * 60_000;

/** What one tick decided, for the clock that records it. */
export interface TickOutcome {
  action: JobAction;
  childId?: string;
  /** What the tick read, in a phrase a person reads in the history and the doctor line. */
  evidence?: string;
  /** Whether this hold told the owner, which the history keeps so the streak never tells it again. */
  notified?: boolean;
}

/** What a tick needs of the daemon, so a test hands it its own. */
export interface TickDeps {
  /**
   * Why the job's spawn would be refused its route now, or undefined when it
   * names none or the route still resolves: a route removed after cron_add
   * holds the job rather than failing a start each tick (issue #630).
   */
  routeRefusal?: (job: JobRecord, name: string) => Promise<string | undefined>;
  /**
   * Stop a job's agent an hour after the job's until, through the retirement
   * path and its proofs, never forced (issue #631). A check that refuses
   * leaves the agent running and names itself.
   */
  stopAgent?: (owner: ParentRecord, child: ChildRecord) => Promise<StopVerdict>;
  store: Store;
  now: () => number;
  log?: (line: string) => void;
  /** Every parent record on this machine. */
  parents: () => readonly ParentRecord[];
  /** The sessions connected to the daemon and the parents whose watcher runs, as `ancestry` takes them. */
  liveness: () => Liveness;
  /**
   * The herdr that holds the owner's children on a machine, for the one look
   * the ambiguous case takes: on this machine, the herdr of the owner's last
   * hello, so one owner's children never sit in two sessions here.
   */
  clientFor: (host: string, owner: ParentRecord) => Promise<HerdrClient>;
  /** A child the prune moved out of a parent's record, which counts as exited. */
  archived: (owner: string, childId: string) => ChildRecord | undefined;
  /** Whether the transcript of the session that set a job is still on this machine, so a replacement can resume it. */
  transcriptExists?: (self: JobSelf) => boolean;
  /** Whether a tick message the job put in a session's spool still waits for its model. */
  tickUnread?: (registryId: string, job: JobRecord) => boolean;
  /** Start the child a tick chose, and answer its id and session. Throws with the reason the start failed. */
  spawn: (request: SpawnRequest) => Promise<{ childId: string; session?: string }>;
  /** Push one tick message into the child's session, under the id the job already keeps. */
  send: (request: SendRequest) => Promise<string>;
  /** Tell the owner one thing about its job, keyed by the receipt so a repeat reaches it once. */
  notify: (notice: OwnerNotice) => void;
}

export interface SpawnRequest {
  job: JobRecord;
  /** The record the child starts under, which is the job's owner unless the job's agent had another. */
  owner: ParentRecord;
  tick: number;
  name: string;
  /** The session to resume, when the transcript of the one that set the job is still there. */
  resume?: JobSelf;
}

export interface SendRequest {
  job: JobRecord;
  owner: ParentRecord;
  /** The child the message goes to; absent for a session that is no Bellwether child. */
  child?: ChildRecord;
  /** A `self` job's agent reads its tick from its own spool (issue #809). */
  registryId?: string;
  text: string;
  id: string;
}

export interface OwnerNotice {
  job: JobRecord;
  /** The child the notice is about, when it has one. */
  childId?: string;
  kind: 'held' | 'paused' | 'ended' | 'resumed' | 'stopped';
  text: string;
  receipt: string;
}

/** What the tick read about the current agent. */
export interface Verdict {
  act: 'deliver' | 'spawn' | 'hold';
  /** One phrase for the history and the doctor line. */
  evidence: string;
  child?: ChildRecord;
  /** Whether the child that ended left a `parent_report`, which is what the crash-loop pause counts. */
  reported?: boolean;
}

/** The child a job's tick number names, which is how a tick finds the child a stopped tick started. */
export function childName(job: JobRecord, tick: number): string {
  return `${job.name}-${tick}`;
}

/**
 * The child the job's last spawn started, from the owner's own registry and
 * nowhere else: a child another session adopted is no longer this job's agent,
 * and the job holds rather than follow it.
 */
export function currentChild(owner: ParentRecord, job: JobRecord): ChildRecord | undefined {
  if (!job.current) return undefined;
  return owner.children.find((child) => child.id === job.current?.childId);
}

/** The record that lists the job's current agent: its holder, else the job's owner. */
export function holderRecordOf(deps: TickDeps, job: JobRecord, owner: ParentRecord | undefined): ParentRecord | undefined {
  const id = job.current?.holder;
  return id ? deps.parents().find((record) => record.id === id) : owner;
}

/** Whether the child that ended sent a report after the tick that started it, which the crash loop counts. */
export function reportedSince(current: JobCurrent, child: ChildRecord): boolean {
  const report = child.lastReport;
  return Boolean(report && Date.parse(report.at) >= Date.parse(current.spawnedAt));
}

/**
 * What a tick reads about the agent its record names (docs/design/scheduled-spawns.md,
 * "Liveness, made exact"). The record alone never proves the agent runs, and a
 * pane alone does not either, so the ambiguous evidence takes one look at herdr.
 */
export async function readLiveness(deps: TickDeps, jobOwner: ParentRecord | undefined, job: JobRecord, look = true): Promise<Verdict> {
  if (!job.current) return { act: 'spawn', evidence: 'no agent yet' };
  if (job.current.root) return rootLiveness(deps, job, look);
  const owner = holderRecordOf(deps, job, jobOwner);
  if (!owner) return { act: 'hold', evidence: 'this machine holds no record of the session that holds its agent' };
  const child = currentChild(owner, job);
  if (!child) {
    const archived = deps.archived(owner.id, job.current.childId);
    if (archived) return { act: 'spawn', evidence: 'archived: its record left the registry' };
    return { act: 'hold', evidence: 'its record is not in the owner\'s registry, so it may have moved' };
  }
  // A retirement the child asked for is the design's proof that it is done, even before its pane closes.
  if (child.retireRequestedAt && !child.retiredAt && !connectedHere(deps, child)) {
    return { act: 'spawn', evidence: `retirement requested at ${child.retireRequestedAt}`, child, reported: reportedSince(job.current, child) };
  }
  if (child.retiredAt) return { act: 'spawn', evidence: `retired at ${child.retiredAt}`, child, reported: reportedSince(job.current, child) };
  const answer = ancestry(child.id, [owner], deps.liveness());
  const level = answer.agent;
  if (!level) return { act: 'hold', evidence: 'the registry answered nothing for its child id', child };
  const ended = { child, reported: reportedSince(job.current, child) };
  if (level.evidence === 'connected') return { act: 'deliver', evidence: 'connected', child };
  if (level.evidence === 'watched') return { act: 'deliver', evidence: 'watched', child };
  if (level.evidence === 'exited') return { act: 'spawn', evidence: `exited at ${child.exitedAt ?? level.since ?? 'unknown'}`, ...ended };
  if (level.evidence === 'stale') return { act: 'hold', evidence: answer.staleReason ?? 'the daemon did not answer', child };
  // `unwatched`, `disconnected` and anything else: ask herdr once, on the child's machine.
  // cron_list reads without that look, which stays the tick's.
  if (!look) return { act: 'hold', evidence: `${level.evidence}: the registry alone cannot tell, and the next tick asks herdr`, child };
  return askHerdr(deps, owner, child, ended);
}

/** What the one look at herdr reads: a child's record, or the same facts about a session no parent holds. */
type Looked = Pick<ChildRecord, 'id' | 'name' | 'kind' | 'paneId' | 'host' | 'session'>;

/** A session no parent holds: its own connection, else one look at herdr for the pane its record names. */
async function rootLiveness(deps: TickDeps, job: JobRecord, look: boolean): Promise<Verdict> {
  const id = job.current?.childId as string;
  const liveness = deps.liveness();
  if ('stale' in liveness) return { act: 'hold', evidence: 'the daemon did not answer' };
  if (liveness.connected.some((entry) => entry.parentId === id && !entry.childId)) return { act: 'deliver', evidence: 'connected' };
  if (liveness.watched.includes(id)) return { act: 'deliver', evidence: 'watched' };
  if (!look) return { act: 'hold', evidence: 'unwatched: the registry alone cannot tell, and the next tick asks herdr' };
  const record = deps.parents().find((entry) => entry.id === id);
  if (!record || !job.self) return { act: 'hold', evidence: 'this machine holds no record of the session, so nothing can say whether it runs' };
  const asked = { id, name: 'the session', kind: job.self.kind, paneId: record.paneId ?? '', host: LOCAL_HOST, session: { kind: job.self.session.includes('/') ? 'path' : 'id', value: job.self.session } } as Looked;
  const verdict = await askHerdr(deps, record, asked, { reported: true });
  const { child: _child, ...rest } = verdict;
  return rest;
}

function connectedHere(deps: TickDeps, child: ChildRecord): boolean {
  const liveness = deps.liveness();
  if ('stale' in liveness) return false;
  return liveness.connected.some((entry) => entry.childId === child.id);
}

/**
 * The ambiguous evidence, settled by one look at herdr on the child's machine.
 * The pane the record names comes first, because herdr reports no session for
 * a harness that keeps its own store, and a Claude Code or pi child takes a new
 * session after /clear or /new, so a session that matches no pane never proves
 * on its own that the child ended.
 *
 * - A pane holding the child's session: alive, deliver.
 * - The child's pane holds an agent of another kind than the record's: hold.
 * - The child's pane holds an agent of the record's kind with no session reported: alive, deliver.
 * - The child's pane holds an agent under another session: hold, by `otherSession`.
 * - herdr lists the child's pane with no agent while a program other than the
 *   shell holds it: deliver through the one send path agent_send takes, so
 *   herdr's own answer decides, and a refusal holds (issue #735).
 * - herdr no longer lists the child's pane, or its shell holds the foreground,
 *   and no pane holds the session: ended, spawn.
 * - Anything else, a herdr that does not answer included: hold.
 */
async function askHerdr(deps: TickDeps, owner: ParentRecord, child: Looked, ended: { child?: ChildRecord; reported: boolean }): Promise<Verdict> {
  const session = child.session?.value;
  const where = hostOf(child) === LOCAL_HOST ? 'this machine' : hostOf(child);
  const held = (evidence: string): Verdict => ({ act: 'hold', evidence, child: ended.child });
  if (!child.paneId && !session) return held('its record names no pane and no harness session, so herdr cannot be asked');
  let client: HerdrClient;
  let view: HerdrView | undefined;
  try {
    client = await deps.clientFor(hostOf(child), owner);
    view = await herdrView(client);
  } catch (error) {
    return held(`herdr on ${where} could not be asked: ${(error as Error).message}`);
  }
  if (!view) return held(`herdr on ${where} did not answer`);
  const holder = session ? paneHolding(view, session) : undefined;
  if (holder) return { act: 'deliver', evidence: `herdr shows the session in pane ${holder.paneId}`, child: ended.child };
  if (!child.paneId) return held(`herdr holds session ${session} in no pane, and the record names no pane to look at`);
  const pane = view.panes.get(child.paneId);
  if (pane?.agent) {
    // herdr names the agent kind it detected in the pane, and a kind other than the record's is another agent, never this child, so that fact can only hold a tick.
    if (pane.agent !== child.kind) return { act: 'hold', evidence: `pane ${pane.paneId} runs ${pane.agent}, where the record names a ${child.kind} child`, child: ended.child };
    if (!pane.agentSessionId) return { act: 'deliver', evidence: `herdr shows ${pane.agent} in pane ${pane.paneId} and reports no session for it`, child: ended.child };
    return otherSession(child, pane, ended.child);
  }
  const unheld = session ? `holds session ${session} in no pane` : 'reports no session for it';
  if (!pane) return { act: 'spawn', evidence: `herdr lists no pane ${child.paneId} and ${unheld}, and no adapter of it is connected`, ...ended };
  let info: ProcessInfo | undefined;
  try {
    info = processInfoOf(await client.request('pane.process_info', { pane_id: child.paneId }));
  } catch (error) {
    return held(`herdr lists pane ${child.paneId} with no agent and did not say what runs in it: ${(error as Error).message}`);
  }
  if (!info) return held(`herdr lists pane ${child.paneId} with no agent and did not say what runs in it`);
  // A program holds the pane and herdr names no agent: the tick sends as agent_send does, and herdr's answer decides (issue #735).
  if (info.foregroundGroup !== info.shellPid) return { act: 'deliver', evidence: `herdr lists pane ${child.paneId} with no agent, and a program other than its shell holds it`, child: ended.child };
  return { act: 'spawn', evidence: `its shell holds pane ${child.paneId}, herdr ${unheld}, and no adapter of it is connected`, ...ended };
}

/**
 * The child's pane runs an agent under a session the record does not name. It
 * is either the same child after /clear or /new, or another agent in a pane id
 * herdr reused, and the session alone cannot tell them apart, so the tick holds.
 */
function otherSession(child: Looked, pane: HerdrPane, record: ChildRecord | undefined): Verdict {
  const named = child.session?.value ? `, where the record names ${child.session.value}` : '';
  return { act: 'hold', evidence: `pane ${pane.paneId} runs ${pane.agent} under session ${pane.agentSessionId}${named}`, child: record };
}

/**
 * One tick: adopt what a stopped tick started, read the agent's liveness, then
 * deliver, spawn or hold. It writes only what must stand before the record the
 * clock writes: the pending mark, the child's name, and the id of the message
 * it is about to send.
 */
export async function runJobTick(deps: TickDeps, job: JobRecord, window: TickWindow): Promise<TickOutcome> {
  if (!job.group) return tickJob(deps, job, window);
  // One agent serves every job of the group, so one lock covers reading it and replacing it.
  return underGroupLock(job.group, async () => {
    const current = followGroup(deps.store, job.id) ?? job;
    if (current.state !== 'active') return { action: 'noop', evidence: `the job is ${current.state}, so its tick starts nothing` };
    return tickJob(deps, current, window);
  });
}

/** Whether a job starts an agent once its own has ended: every job without a target, and a target job with respawn. */
export function replaces(job: JobRecord): boolean {
  return !job.target || job.respawn === true;
}

async function tickJob(deps: TickDeps, job: JobRecord, window: TickWindow): Promise<TickOutcome> {
  const now = deps.now();
  const owner = deps.parents().find((record) => record.id === job.owner);
  if (!owner && !job.target) return { action: 'held', evidence: 'this machine holds no record of the owner session, so nothing can start or be sent' };

  // Step 2: an earlier tick, of this job or of its group, wrote its mark and never recorded its child.
  const marked = job.group ? groupJobs(deps.store, job.group).find((each) => each.state === 'active' && each.pending) : job.pending ? job : undefined;
  if (marked) {
    const adopted = await adoptStopped(deps, marked, owner, now);
    if (adopted) return adopted;
    job = deps.store.job(job.id) ?? job;
  }

  const verdict = await readLiveness(deps, owner, job);
  const holder = holderRecordOf(deps, job, owner);
  if (verdict.act === 'hold') return holdTick(deps, job, now, verdict.child, verdict.evidence, (streak) => heldNotice(job, verdict.child, streak, verdict.evidence));
  if (verdict.act === 'deliver') {
    const child = verdict.child;
    const delivered = await deliverTick(deps, job, holder ?? (owner as ParentRecord), child, window, now, verdict.evidence);
    if (!('refused' in delivered)) return delivered;
    // A delivery that could not go holds like any other, so the streak counts it and its notice reaches the owner once.
    const { refused, ...held } = delivered;
    const notice = refused instanceof AgentNotInPane && child ? (streak: { ticks: number; since: string }) => agentlessNotice(job, child, streak, refused.message) : (streak: { ticks: number; since: string }) => heldNotice(job, child, streak, held.evidence ?? refused.message);
    return holdTick(deps, job, now, child, held.evidence ?? refused.message, notice);
  }
  if (!replaces(job)) return endWithItsAgent(deps, job, now, verdict.evidence);
  // An agent the job did not start is no replacement, so its end does not count toward the pause.
  const ended = job.current ? { reported: job.current.tick === 0 || (verdict.reported ?? false) } : undefined;
  return spawnTick(deps, job, owner, ended, now, verdict.evidence);
}

/** Without respawn, proof that the target ended ends the job. */
function endWithItsAgent(deps: TickDeps, job: JobRecord, now: number, evidence: string): TickOutcome {
  endJob(deps.store, job.id, 'agent-ended', now);
  deps.notify({ job, ...(job.current ? { childId: job.current.childId } : {}), kind: 'ended', text: `Job ${job.name} (${job.id}) ended: its agent has ended (${evidence}), and the job has no respawn.`, receipt: `schedule-ended:${job.id}:agent` });
  return { action: 'noop', evidence: `its agent ended, and the job has no respawn: ${evidence}` };
}

/** A tick that holds: the evidence, and the owner's notice once the streak reaches its threshold. */
function holdTick(deps: TickDeps, job: JobRecord, now: number, child: ChildRecord | undefined, evidence: string, notice: (streak: { ticks: number; since: string }) => string): TickOutcome {
  const withChild = child ? { childId: child.id } : {};
  const streak = holdNoticeNow(job, now);
  if (!streak) return { action: 'held', ...withChild, evidence };
  deps.notify({ job, ...withChild, kind: 'held', text: notice(streak), receipt: heldReceipt(job, streak) });
  return { action: 'held', ...withChild, evidence, notified: true };
}

/** The child a stopped tick started, when its mark still stands; `wait` while the window gives that spawn time to write its record. */
async function adoptStopped(deps: TickDeps, job: JobRecord, owner: ParentRecord | undefined, now: number): Promise<TickOutcome | undefined> {
  const pending = job.pending;
  if (!pending) return undefined;
  const name = childName(job, pending.tick);
  const startedAt = Date.parse(pending.startedAt);
  const holder = pending.holder ? deps.parents().find((record) => record.id === pending.holder) : owner;
  const found = holder?.children.find((child) => (child.name === name || child.id === pending.childId) && Date.parse(child.startedAt) >= startedAt);
  if (found && holder) {
    adoptPending(deps.store, job.id, { childId: found.id, ...(found.session ? { session: found.session.value } : {}), spawnedAt: found.startedAt, tick: pending.tick, ...(holder.id === job.owner ? {} : { holder: holder.id }) }, now);
    deps.log?.(`schedule: job ${job.name} adopted ${found.name} (${found.id}), the child tick ${pending.tick} started before the daemon recorded it`);
    return { action: 'adopted', childId: found.id, evidence: `tick ${pending.tick} started it and the record never named it` };
  }
  if (now - startedAt < PENDING_SETTLE_MS) return { action: 'held', evidence: `tick ${pending.tick} wrote its mark and its child ${name} is not in the registry yet` };
  clearPending(deps.store, job.id);
  deps.log?.(`schedule: job ${job.name} cleared the mark tick ${pending.tick} left, since no child named ${name} started`);
  return undefined;
}

/** The registry id of the session whose spool a `self` job's ticks go to, when its agent has one. */
export function selfRegistry(parents: readonly ParentRecord[], job: JobRecord): string | undefined {
  if (!job.group || !job.current) return undefined;
  return job.current.root ? job.current.childId : parents.find((record) => record.childId === job.current?.childId)?.id;
}

/** Step 4, alive: one message, or nothing while the last one still waits unread. */
async function deliverTick(deps: TickDeps, job: JobRecord, owner: ParentRecord, child: ChildRecord | undefined, window: TickWindow, now: number, evidence: string): Promise<TickOutcome | (TickOutcome & { refused: Error })> {
  const withChild = child ? { childId: child.id } : {};
  const registryId = selfRegistry(deps.parents(), job);
  if (registryId && job.unreadTick && deps.tickUnread?.(registryId, job)) return { action: 'coalesced', ...withChild, evidence: `the tick message ${job.unreadTick} is unread` };
  const previous = !registryId && job.unreadTick ? (child?.messages ?? []).find((message) => message.id === job.unreadTick) : undefined;
  if (previous && child && stillUnread(previous, child, now)) {
    return { action: 'coalesced', ...withChild, evidence: `the tick message ${previous.id} is ${wordOf(previous)}` };
  }
  const id = tickMessageId(job, nextTickNumber(job));
  const text = tickText({ job, window, now, behind: coalescedBehind(job) });
  // The job keeps the id before the message exists, so a tick that stops between the two sends rather than coalescing behind nothing.
  markUnread(deps.store, job.id, id);
  try {
    const word = await deps.send({ job, owner, ...(child ? { child } : {}), ...(registryId ? { registryId } : {}), text, id });
    return { action: 'delivered', ...withChild, evidence: `${evidence}, and the message went as ${word}` };
  } catch (error) {
    // A message the record calls undelivered never left, so the job stops naming it as unread.
    const kept = deps.parents().find((record) => record.id === owner.id)?.children.find((entry) => entry.id === child?.id)?.messages?.find((message) => message.id === id);
    if (kept && wordOf(kept) === 'undelivered') clearUnread(deps.store, job.id, id);
    return { action: 'held', ...withChild, evidence: `its message could not go: ${(error as Error).message}`, refused: error as Error };
  }
}

/** Whether a message the job keeps an id for still waits for its model, as the delivery record and one turn since say. */
export function stillUnread(message: ChildMessage, child: ChildRecord, now: number): boolean {
  const word = wordOf(message);
  if (word === 'read' || word === 'undelivered') return false;
  // A message the daemon never answered for may have gone and may not; past the bound it counts as never sent.
  if (word === 'sending') return now - Date.parse(message.at) < MESSAGE_ANSWER_MS;
  // Bellwether cannot tell when a model reads a typed line, and a turn since the line went says the model was there.
  if (word === 'typed') return Date.parse(child.lastBusyAt) <= Date.parse(message.at);
  return UNREAD.has(word);
}

/**
 * The record a replacement starts under: the session that held the
 * predecessor, while its record stands and has not retired, and otherwise the
 * job's own record. A job with no target keeps its owner.
 */
function replacementHolder(deps: TickDeps, job: JobRecord, owner: ParentRecord | undefined, now: number): ParentRecord {
  if (!job.target) return owner as ParentRecord;
  const parents = deps.parents();
  const held = job.current?.root ? undefined : holderRecordOf(deps, job, owner);
  if (held && !holderRetired(held, parents)) return held;
  const from = held ?? parents.find((record) => record.id === job.current?.childId) ?? owner;
  // The holder's hello is the herdr its predecessor's holder would place a child in (herdr-link.ts).
  const link = from ? localChildrenHerdr(from) : undefined;
  return ensureScheduleHolder(deps.store, job, { cwd: job.spawn.cwd, host: from?.host ?? LOCAL_HOST, depth: held?.depth ?? from?.depth ?? 0, ...(link && 'socket' in link ? { herdr: link.socket } : {}) }, now);
}

/** Step 4, ended: the mark, the child, then the record that names it and clears the mark. */
async function spawnTick(deps: TickDeps, job: JobRecord, owner: ParentRecord | undefined, ended: { reported: boolean } | undefined, now: number, evidence: string): Promise<TickOutcome> {
  // A job the clock read before another writer ended or paused it starts nothing (model step Pause, and EndedNoSpawn).
  const live = deps.store.job(job.id);
  if (!live || live.state !== 'active') return { action: 'noop', evidence: `the job is ${live?.state ?? 'gone'}, so its tick starts nothing` };
  if (pausesAfter(job, ended)) {
    const count = job.current ? job.spawnsWithoutReport + 1 : 0;
    deps.notify({
      job,
      ...(job.current ? { childId: job.current.childId } : {}),
      kind: 'paused',
      text: pausedNotice(job, count),
      receipt: pausedReceipt(job),
    });
    pauseGroup(deps.store, job.id);
    return { action: 'paused', evidence: `three spawns in a row ended without a parent_report, the last being ${job.current?.childId ?? 'none'}` };
  }
  const tick = nextTickNumber(job);
  const name = childName(job, tick);
  // Before the mark, so a route that is gone starts nothing and leaves nothing to adopt.
  const refusal = await deps.routeRefusal?.(job, name);
  if (refusal) return holdTick(deps, job, now, undefined, `its route does not resolve: ${refusal.replace(/[.\s]+$/, '')}`, (streak) => routeNotice(job, streak, refusal));
  const holder = replacementHolder(deps, job, owner, now);
  const resume = job.self && deps.transcriptExists?.(job.self) ? job.self : undefined;
  // A resume of a child this record still lists keeps that child's id and name.
  const kept = resume ? holder.children.find((child) => child.id === job.current?.childId && child.session?.value === resume.session) : undefined;
  const elsewhere = holder.id === job.owner ? {} : { holder: holder.id };
  markPending(deps.store, job.id, { tick, startedAt: new Date(now).toISOString(), ...elsewhere, ...(kept ? { childId: kept.id } : {}) });
  let started: { childId: string; session?: string };
  try {
    started = await deps.spawn({ job, owner: holder, tick, name, ...(resume ? { resume } : {}) });
  } catch (error) {
    // The mark stays, so the next tick adopts a child this start did leave running, or clears it after the window.
    return { action: 'failed', evidence: `the start of ${name} failed: ${(error as Error).message}` };
  }
  recordSpawn(
    deps.store,
    job.id,
    { childId: started.childId, ...(started.session ? { session: started.session } : {}), spawnedAt: new Date(now).toISOString(), tick, ...elsewhere },
    ended ?? { reported: true },
    now,
  );
  return { action: 'spawned', childId: started.childId, evidence };
}

/** The id a job keeps for the message of one tick, so a re-send names the same message. */
export function tickMessageId(job: JobRecord, tick: number): string {
  return `t-${job.id}-${tick}`;
}

/** A time in the zone the job's schedule names, to the minute or the second. */
function zoned(at: number, zone: string, seconds = false): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: zone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    ...(seconds ? { second: '2-digit' } : {}),
    hourCycle: 'h23',
  }).formatToParts(at);
  const part = (type: string): string => parts.find((entry) => entry.type === type)?.value ?? '';
  const clock = `${part('hour')}:${part('minute')}${seconds ? `:${part('second')}` : ''}`;
  return `${part('year')}-${part('month')}-${part('day')} ${clock}`;
}

/** The zone a job's due time is read in, which an interval job keeps in UTC. */
export function zoneOf(job: JobRecord): string {
  return 'cron' in job.schedule ? job.schedule.zone : 'UTC';
}

export interface TickTextInput {
  job: JobRecord;
  window: TickWindow;
  now: number;
  /** Ticks that coalesced behind this one, which this message stands for as well. */
  behind: number;
}

/**
 * The message a tick sends: its due time, the job's tick text, and the retire
 * condition, so an agent that compacted its context still has it.
 */
export function tickText(input: TickTextInput): string {
  const { job, window, now, behind } = input;
  const zone = zoneOf(job);
  const lines = [`Tick ${nextTickNumber(job)} of job ${job.name}, due ${zoned(window.dueAt, zone)} ${zone}, sent ${zoned(now, zone, true)} ${zone}.`];
  const standing = window.covers + behind;
  if (standing > 1) {
    lines.push(`This tick stands for ${standing} due times, ${zoned(window.dueAt, zone)} through ${zoned(now, zone)} ${zone}${behind ? `, of which ${behind} waited while the last message was unread` : ''}.`);
  }
  lines.push(job.tickText);
  lines.push(`When ${job.retireWhen}, call request_retirement.`);
  return lines.join('\n');
}

/**
 * The brief of the child a tick starts: the job's brief, then what the child
 * needs to know about the job it serves (docs/design/scheduled-spawns.md,
 * "Spawning").
 */
export function jobBrief(job: JobRecord, tick: number): string {
  return [
    job.brief,
    '',
    `You were started by the scheduled job ${job.name}, tick ${tick}.`,
    ...(job.self ? [`You replace the session ${job.self.session}, which set this job. search_agent finds what it knew.`] : []),
    'Further ticks arrive as messages while you run.',
    `Retire when ${job.retireWhen}: call request_retirement, then close your tab.`,
    'If you make a worktree, name it as worktree on request_retirement.',
    job.until === 'never' ? 'The job has no end: it ticks until cron_remove ends it.' : `The job ends at ${job.until}. Then you get one last message, and an hour later Bellwether stops you, unless your worktree holds uncommitted or unpushed work or an open pull request.`,
  ].join('\n');
}

/** What a resumed session reads first: why it is back, and what comes next. */
export function resumeNotice(job: JobRecord, tick: number): string {
  return [
    `The scheduled job ${job.name} resumed you at tick ${tick}, because the agent that ran it had ended.`,
    'Further ticks arrive as events while you run. cron_list shows the jobs, and you may change or remove them.',
    `Retire when ${job.retireWhen}: call request_retirement, then close your tab.`,
  ].join('\n');
}

/** What the owner reads when a job holds, once the threshold is reached. */
export function heldNotice(job: JobRecord, child: ChildRecord | undefined, streak: { ticks: number; since: string }, evidence: string): string {
  const whose = child ? `its agent ${child.name} (${child.id})` : 'its agent';
  return [
    `Job ${job.name} (${job.id}) held on ${streak.ticks} ticks in a row, since ${streak.since}, because it cannot tell whether ${whose} still runs: ${evidence}.`,
    'It neither sent a tick nor started a child, so nothing was lost and nothing started twice. Bellwether asks again at the next due time, and `bellwether doctor` lists the job until a tick decides.',
  ].join(' ');
}

/**
 * What the owner reads when herdr refused the job's tick messages because it
 * sees no agent in the child's pane (issue #735). Nothing is typed into a pane
 * whose program herdr cannot name, so the job holds until the pane changes.
 */
export function agentlessNotice(job: JobRecord, child: ChildRecord, streak: { ticks: number; since: string }, refusal: string): string {
  return [
    `Job ${job.name} (${job.id}) held on ${streak.ticks} ticks in a row, since ${streak.since}: herdr lists pane ${child.paneId} with no agent, so nothing can be sent to it (${refusal.replace(/[.\s]+$/, '')}).`,
    `A pane still starting clears by itself at the next tick. When you know ${child.name} (${child.id}) is healthy, restart it with agent_restart, or end the job with cron_remove and stop_agent: true.`,
  ].join(' ');
}

/**
 * The last message a job's running agent gets when the job ends, under the id
 * the job keeps for it, so a repeat names the same message.
 */
export function lastMessage(job: JobRecord, why: string): string {
  return [
    `The scheduled job ${job.name} has ended: ${why}.`,
    'No more tick messages come, and no agent starts after you.',
    'Finish or hand over what you are doing, report it with parent_report, then call request_retirement and close your tab.',
  ].join(' ');
}

/** The id of a job's last message to its agent. */
export function lastMessageId(job: JobRecord): string {
  return `${job.id}-end`;
}

/** What the owner reads when a person ended or resumed its job from the shell. */
export function operatorNotice(job: JobRecord, act: 'ended' | 'resumed', detail: string): string {
  const verb = act === 'ended' ? `ended it with \`bellwether cron remove ${job.id}\`` : `resumed it with \`bellwether cron resume ${job.name}\``;
  return `Job ${job.name} (${job.id}): a person on this machine ${verb}. ${detail}`;
}

/** What the owner reads when the route its job's spawn names no longer resolves. */
export function routeNotice(job: JobRecord, streak: { ticks: number; since: string }, refusal: string): string {
  return [
    `Job ${job.name} (${job.id}) held on ${streak.ticks} ticks in a row, since ${streak.since}: its agent cannot start, because ${refusal.replace(/[.\s]+$/, '')}.`,
    `Put the route back, or call cron_add with the name ${job.name}, replace: true and another via.`,
  ].join(' ');
}

/** What the owner reads when three spawns in a row ended without a report. */
export function pausedNotice(job: JobRecord, count: number): string {
  return [
    `Job ${job.name} (${job.id}) paused: ${count} spawns in a row ended without a parent_report, so a fourth would cost another agent that says nothing.`,
    `It starts nothing until you call cron_add with the name ${job.name} and replace: true, or a person runs \`bellwether cron resume ${job.name}\`. cron_list and \`bellwether doctor\` show the job as paused.`,
  ].join(' ');
}

/** The receipt that makes a hold notice reach the owner once for its streak. */
export function heldReceipt(job: JobRecord, streak: { since: string }): string {
  return `schedule-held:${job.id}:${streak.since}`;
}

/** The receipt that makes a pause notice reach the owner once for its children. */
export function pausedReceipt(job: JobRecord): string {
  return `schedule-paused:${job.id}:${job.current?.childId ?? 'none'}`;
}

/**
 * The hold this tick must tell the owner about, counting the tick itself. The
 * notice goes out on the hold that reaches three in a row, once an hour has
 * passed since the first of them, whichever is later.
 */
export function holdNoticeNow(job: JobRecord, now: number): { ticks: number; since: string } | undefined {
  const streak = holdStreak(job);
  if (streak?.told) return undefined;
  const ticks = (streak?.ticks ?? 0) + 1;
  const since = streak?.since ?? new Date(now).toISOString();
  if (ticks < HOLD_NOTICE_TICKS) return undefined;
  if (now - Date.parse(since) < HOLD_NOTICE_MS) return undefined;
  return { ticks, since };
}
