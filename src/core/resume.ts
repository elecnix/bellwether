// Bringing a child back. A child that exited keeps its record, so a spawn with
// a resume target (see spawn-resume.ts) opens a new tab on the host the child ran on, starts the harness with its
// session's resume flag, and puts the new pane under the same child id. The
// child's outbox entries and receipts are keyed by that id, so they continue.
import { runningRefusal, type SessionConnections } from './running-session.ts';
import { briefAdded, briefDelivered, briefsCarried, briefsRestored, type NoticeOutcome } from './delivery.ts';
import { launchList } from './channel-config.ts';
import { fallbackChannels, launchChannels, type ChannelOutcome } from './channels.ts';
import { asksLate, joinArgs, planTokens, resumeOwnedArgs, resumedPlan, spawnPlan } from './launch-args.ts';
import { undecidedFlagsNote } from './far-channels.ts';
import { acquired } from './authority.ts';
import fs from 'node:fs';
import path from 'node:path';
import type { HerdrClient, HerdrPane } from './herdr-client.ts';
import { briefsOf, nextBrief, type NextBrief } from './brief-history.ts';
import { archivedRecord, findArchived, forgetArchived } from './exited.ts';
import { withSessionCause } from './herdr-integration.ts';
import { removeChildFiles } from './mcp-config.ts';
import { serversRefusal } from './tool-source.ts';
import { hostOf, LOCAL_HOST } from './machine.ts';
import { newChildId } from './outbox.ts';
import { childById, readParent, recordDecisions, removeChild, updateChild, upsertChild } from './registry.ts';
import { clearRetirement, declaredWorktree, refuseMainClaim, removedWorktree, type FarMainWorktree } from './retire.ts';
import { keepCrossing } from './requests.ts';
import { firstRun, holdEvents, releaseEvents, restoreRun, runAwaitsPane, runFailedToStart, runOpens, sessionSeen, snapshotRun, statusSeen } from './incarnation.ts';
import { firstPlacement, restorePlacement, snapshotPlacement, tabLanded } from './placement.ts';
import { busyAt, firstTurn, statusChanged, toolsChosen, transcriptFound } from './turn.ts';
import { learnTranscript } from './knowledge-lineage.ts';
import { noPaneOpened, openNamedTab, openReturnTab, returnPlacement, undoFailedStart, type ChildTab, type WorkspacePlacement } from './workspace.ts';
import { STARTUP_HOLD_MS, STARTUP_TIMEOUT_MS, childArgs, childEnv, childStartFiles, herdrLink, nextLaunchFor, recordLaunch, recordedModelNote, routeSource, startHarness, subjectOf, tabStart, type LaunchSubject, type RegisterRemote } from './spawn.ts';
import { paneAtShell } from './pane-reuse.ts';
import { childNamingText, runningChildNaming, childPaneRefusal, lookAtOwnRecords, type LookedRecord } from './pane-agent.ts';
import { childStartLeftPane } from './failed-start.ts';
import { agentKinds, harnessFor, harnessNamed, requireHarness, type HarnessSession } from './harnesses/index.ts';
import { callerSettings, withCallerSettings } from './caller-settings.ts';
import { routeLaunch, routedArgsRefusal, routeSettings, type FarRoute } from './routes.ts';
import { watchStartup, type StartupDialog, type StartupWatch } from './startup-dialogs.ts';
import { sessionFrom } from './transcript.ts';
import { briefHoldMs, deliverBrief } from './brief-delivery.ts';
import type { Inbox } from './send.ts';
import type { BriefDelivery, ChildRecord, ParentRecord } from './types.ts';
import { resolveInactiveMs } from './inactivity.ts';
import { knowledgeKey } from './knowledge.ts';
import { learnLaunch } from './knowledge-lineage.ts';

export type { HarnessSession } from './harnesses/index.ts';

/**
 * The session a child record names: the one herdr reported, kept after exit.
 * A record written before Bellwether kept it still has the transcript, which
 * names the session too: Claude Code names the file after the session id, and
 * Pi takes the file itself.
 */
export function sessionOf(child: Pick<ChildRecord, 'harness' | 'transcript' | 'session'>): HarnessSession | undefined {
  if (child.session?.value) return { value: child.session.value, kind: child.session.kind === 'path' ? 'path' : 'id' };
  if (!child.transcript) return undefined;
  return harnessNamed(child.harness)?.resume?.fromTranscript?.(child.transcript);
}

/** The arguments that make a harness reopen a session, or an error for one that cannot. */
export function resumeArgs(kind: string, session: HarnessSession): string[] {
  const resume = harnessFor(kind)?.resume;
  if (resume) return resume.args(session);
  const known = agentKinds().filter((name) => harnessFor(name)?.resume);
  throw new Error(`Bellwether cannot resume a ${kind} agent: only ${known.join(' and ')} have a resume flag it knows. Call agent_spawn without resume to start a fresh ${kind} child.`);
}

/** Whether a live pane holds this session. Pi may report the path where a caller gave the id. */
export function holdsSession(pane: HerdrPane, session: HarnessSession): boolean {
  const live = pane.agentSessionId;
  if (!live) return false;
  if (live === session.value) return true;
  const id = (value: string): string => path.basename(value, '.jsonl');
  return id(live) === id(session.value) || id(live).endsWith(`_${id(session.value)}`) || id(session.value).endsWith(`_${id(live)}`);
}

export interface ResumeTarget {
  /** A child of this parent, found by id, name, pane or session. */
  child?: ChildRecord;
  /** A session to resume. Required when no child record names one. */
  session?: HarnessSession;
  /** For a session no child record names: the kind, name, cwd and host. */
  kind?: string;
  name?: string;
  cwd?: string;
  host?: string;
  /** For a session no child record names: the claim that its cwd is the worktree its parent made for it (issues #341, #328). */
  ownsWorktree?: boolean;
  /**
   * The id a session no child record names starts under. A caller that has to
   * write something against that id first, such as the entry a consultation
   * marks, picks it rather than learning it from the reply.
   */
  childId?: string;
}

export interface ResumeOptions {
  prompt?: string;
  model?: string;
  /** A route to resume on, `none` to leave the child's route, or undefined to keep it. */
  via?: string;
  /** A key file for the route. */
  keyFile?: string;
  /** The pi provider for a bare pi resume. */
  provider?: string;
  args?: string[];
  focus?: boolean;
  /**
   * The workspace the caller named, resolved by placeChild before anything
   * was written. A resume then opens the tab there, and a workspace herdr
   * closes in between is a refusal rather than a new one under its label
   * (issue #450). Without it, the child returns where returnPlacement says.
   */
  placement?: WorkspacePlacement;
  /**
   * For a known child that comes back by name: `ask` looks at the pane it last
   * ran in, and `free` says the caller just did. A move or a teleport leaves
   * it out, since its record can name a pane of another machine.
   */
  lastPane?: 'ask' | 'free';
  /** How long the startup dialogs may take. Tests shorten it. */
  startupTimeoutMs?: number;
  /** How long a screen takes to redraw after a key. Tests shorten it. */
  redrawMs?: number;
  /** Register a child on another machine again, so its reports still come back. */
  registerRemote?: RegisterRemote;
  /** Ask another machine what its routes file says, for a child that resumes there. Without it, such a route cannot resolve. */
  resolveRemoteRoute?: FarRoute;
  /** Ask another machine whether a directory there sits in a main worktree. Without it, a new child's claim on one there is refused as unchecked. */
  remoteMainWorktree?: FarMainWorktree;
  /** Remove what the registration wrote on the child's machine, for a resume that failed after it. */
  cleanupRemote?: (child: ChildRecord) => Promise<void>;
  /** Where this package's pi extension is. Tests point it at a missing file. */
  piExtension?: () => string;
  /** The daemon's way into the child's session, which carries the brief. Without it, the brief is typed into the pane. */
  inbox?: Inbox;
  /** Who sends the brief, as the child reads it. */
  from?: string;
  /**
   * Called once the new tab exists and before the launch line goes into it.
   * A crossing records the tab here, so a daemon that stops between the
   * keystroke and herdr's report leaves the next one a tab it can close.
   */
  onTab?: (tab: { paneId: string; tabId?: string }) => void;
  /**
   * A teleport's notice (issue #226). It is the resumed session's first
   * input: an unread brief rides behind it in the same message. It goes only
   * through the session, never typed, and a model that does not take it
   * leaves the resume standing, with the reason on the result.
   */
  notice?: string;
  /** The sessions connected to this daemon, for the check before a start (issue #1023). */
  connections?: SessionConnections | undefined;
}

/** How a teleport's notice reached the resumed session. */
export type { NoticeOutcome } from './delivery.ts';

export interface ResumeResult {
  child: ChildRecord;
  session: HarnessSession;
  link: string;
  /** Which machine's routes file decided the route, when that machine is another. */
  routeNote?: string;
  /** What the reply says about a model that came from the record. */
  recordedModel?: string;
  /** The startup dialogs the resume answered, in order. */
  answered?: StartupDialog[];
  /** The brief the child started on, and the unread one it repeats, when there was one. */
  brief?: NextBrief;
  /** Which path carried the brief, for the reply. */
  briefNote?: string;
  /** Every line of the machine's channel config this launch skipped, for the reply (issue #572). */
  channelNote?: string;
  /** For a resume that carried a teleport's notice: how it arrived. */
  notice?: NoticeOutcome;
}

/** Find the child a resume names: by id, name or pane, then by the session it ran. */
export function findResumable(record: ParentRecord, target: string): ChildRecord | undefined {
  const direct = childById(record, target);
  if (direct) return direct;
  return record.children.find((child) => {
    const session = sessionOf(child);
    return session !== undefined && (session.value === target || path.basename(session.value, '.jsonl') === target || session.value.endsWith(`_${target}.jsonl`));
  });
}

/** The child a resume names, from the record or from the parent's archive. It changes nothing, so a refusal can read it first. */
export function lookupResumable(record: ParentRecord, target: string): ChildRecord | undefined {
  const live = findResumable(record, target);
  if (live) return live;
  const entry = findArchived(record.id, target);
  return entry ? archivedRecord(record.id, entry.id) : undefined;
}

/**
 * The child a resume names, as lookupResumable finds it. An
 * exited child the prune archived is put back in the record first, under the
 * same id, so the resume that follows finds it there and a start that fails
 * leaves it where a record of an exited child belongs (issue #447). The
 * caller holds the child lock, or takes it on the id this returns.
 */
export function resumableChild(record: ParentRecord, target: string): ChildRecord | undefined {
  const child = lookupResumable(record, target);
  if (!child || record.children.includes(child)) return child;
  // The record takes the child first, and only then does the archive let its entry go: a
  // crash between the two steps leaves the child in both places, where every reader
  // prefers the record and the entry expires, and never in neither.
  upsertChild(record.id, child);
  forgetArchived(record.id, child.id);
  const index = record.children.findIndex((each) => each.id === child.id);
  if (index < 0) record.children.push(child);
  else record.children[index] = child;
  return child;
}

export async function resumeChild(client: HerdrClient, parent: ParentRecord, target: ResumeTarget, given: ResumeOptions = {}, signal?: AbortSignal): Promise<ResumeResult> {
  const now = new Date().toISOString();
  const existing = target.child;
  const kind = existing?.kind ?? target.kind;
  // A --settings in the caller's args merges into the child's own settings file (issue #837).
  const lifted = kind ? callerSettings(kind, given.args, `${existing?.name ?? target.name ?? 'The session'} was not resumed:`) : { args: given.args, documents: [] };
  if (!kind) throw new Error(`A session no child of this parent ran needs a kind, ${agentKinds().filter((name) => harnessFor(name)?.resume).join(' or ')}, to resume it.`);
  // Every flag Bellwether owns in args goes somewhere or is refused here, before anything is written.
  const lead = `${existing?.name ?? target.name ?? 'The session'} was not resumed:`;
  const sorted = resumeOwnedArgs(kind, lifted.args ?? [], lead, (value) => serversRefusal(value, { host: existing?.host ?? target.host, cwd: existing?.cwd ?? target.cwd }));
  const options: ResumeOptions = { ...given, args: sorted.args };
  const allArgs = [...sorted.args, ...sorted.applied];
  // A harness with no resume flag fails here, before anything is written.
  resumeArgs(kind, { value: '', kind: 'id' });
  const session = target.session ?? (existing ? sessionOf(existing) : undefined);
  if (!session) {
    throw new Error(existing ? await withSessionCause(`${existing.name} has no recorded session, so there is nothing to resume. Pass resume with the session id and kind to reopen it as a new child.`, client, harnessFor(kind), existing) : 'A resume needs a child of this session or a session id.');
  }
  const args = resumeArgs(kind, session);
  // The route is decided before anything is written, so a refusal leaves the record as it was.
  // The route resolves on the machine the child resumes on, whose file describes the launcher that runs there.
  // With no child record there is nothing to replay: a caller that knows the route or model passes it in the options.
  const subject: LaunchSubject = existing ? subjectOf(existing) : { name: target.name ?? 'The session', kind, route: undefined, model: undefined, bareModel: undefined };
  const launch = await nextLaunchFor(existing?.host ?? target.host ?? LOCAL_HOST, subject, { via: options.via, model: options.model, keyFile: options.keyFile, provider: options.provider }, 'resumed', options.resolveRemoteRoute);
  const argsRefused = launch.route ? routedArgsRefusal(lead, launch.route.name, kind, allArgs) : undefined;
  if (argsRefused) throw new Error(argsRefused);

  // Only a child that starts now takes the claim: a known one keeps what its spawn recorded.
  if (!existing && target.ownsWorktree) await refuseMainClaim({ name: target.name ?? 'The session', verb: 'resumed', host: target.host ?? LOCAL_HOST, dir: target.cwd }, options.remoteMainWorktree);

  // Refuse a second copy of a session that still runs, here or in any pane.
  let panes = await client.agentList(signal);
  if (existing && !existing.exitedAt) {
    const pane = panes.find((entry) => entry.paneId === existing.paneId);
    if (pane?.agent) throw new Error(`${existing.name} is still alive in pane ${existing.paneId}, so Bellwether refused to start a second copy. Talk to it with agent_send.`);
  }
  // Retirement removed the worktree this child ran in, or removed it and
  // stopped before writing the outcome, and a harness started there would fail
  // every command it runs (issues #143, #367).
  const removedDir = existing ? removedWorktree(existing) : undefined;
  if (existing && removedDir && !fs.existsSync(removedDir)) {
    const when = existing.retireOutcome ? `retirement removed it at ${existing.retiredAt}` : 'its retirement removed it, and the daemon stopped before it wrote the outcome';
    throw new Error(`${existing.name}'s working directory ${removedDir} no longer exists: ${when}, so Bellwether refused to resume the child there. Create it again, such as a worktree of the same branch, then resume.`);
  }
  const refuseHeld = (): void => {
    const holder = panes.find((pane) => holdsSession(pane, session));
    if (holder) throw new Error(`Session ${session.value} is still alive in pane ${holder.paneId}${holder.name ? ` (${holder.name})` : ''}, so Bellwether refused to start a second copy.`);
  };
  refuseHeld();
  // herdr shows only the sessions in its own panes. A child on another machine starts through that machine's herdr alone, which is not asked.
  if ((existing ? hostOf(existing) : (target.host ?? LOCAL_HOST)) === LOCAL_HOST) {
    const running = await runningRefusal(client, { kind, session: session.value, connections: options.connections, endedAt: existing?.exitedAt });
    if (running) throw new Error(`${lead} ${running}`);
    // That check can wait for an old harness to leave, and somebody may have opened the session meanwhile.
    panes = await client.agentList(signal);
    refuseHeld();
  }
  // A session this parent never ran may have a record of its own, whose pane can hold it before herdr names it (issue #1024).
  let looked: readonly LookedRecord[] = [];
  if (!existing && (target.host ?? LOCAL_HOST) === LOCAL_HOST) {
    // Another parent's child can have the session while herdr names none in its pane.
    const naming = await runningChildNaming(client, session.value, { signal });
    if (naming) throw new Error(`${lead} ${childNamingText(naming, session.value)}`);
    const own = await lookAtOwnRecords(client, requireHarness(kind).harness, session.value, signal);
    if (own.refused) throw new Error(own.refused);
    looked = own.looked;
  }
  const inPane = existing && options.lastPane === 'ask' ? await childPaneRefusal(client, existing, session.value, signal) : undefined;
  if (inPane) throw new Error(`${lead} ${inPane}`);

  const child: ChildRecord = existing
    ? { ...existing }
    : {
        id: target.childId ?? newChildId(),
        name: target.name ?? `resumed-${path.basename(session.value, '.jsonl').slice(-8)}`,
        kind,
        harness: requireHarness(kind).harness,
        ...firstRun({ paneId: '', host: target.host ?? LOCAL_HOST, cwd: target.cwd }),
        ...acquired('resume'),
        ...declaredWorktree(target.ownsWorktree === true),
        ...firstPlacement({ at: now }),
        ...firstTurn({ at: now }),
        depth: parent.depth + 1,
        inactiveMs: resolveInactiveMs(undefined),
      };
  // The launch arguments: a child that resumes with its own record keeps the
  // plan it had and adds what this resume names, and a new child's plan is
  // what this resume was given (issue #884).
  // A settings document the caller gave stays on the plan as inline JSON, so a later restart merges it again.
  const planned = joinArgs(sorted.args, lifted.documents.map((document) => `--settings=${document}`));
  const argPlan = existing ? resumedPlan(kind, existing.argPlan, planned, lead) : spawnPlan(kind, planned);
  if (argPlan && Object.keys(argPlan).length) child.argPlan = argPlan;
  const lineArgs = callerSettings(kind, existing ? planTokens(kind, argPlan) : planned, lead);
  const launchArgsExtra = joinArgs(lineArgs.args ?? [], sorted.applied);
  // The prompt gets a file of its own. A brief nothing shows the child read
  // goes ahead of it, so a child whose harness exited before reading its task
  // still gets it (issue #132).
  const next = nextBrief(child, options.prompt || undefined, now);
  const previousBriefs = child.briefs?.map((brief) => ({ ...brief }));
  const knownBriefs = briefsOf(child).map((brief) => ({ ...brief }));
  const previous = existing ? { placement: snapshotPlacement(existing), route: existing.route, model: existing.model, bareModel: existing.bareModel, argPlan: existing.argPlan } : undefined;
  // A resume that fails puts the run before it back, field for field, as an exited one.
  const previousRun = existing ? snapshotRun(existing, { exitedAt: existing.exitedAt ?? now }) : undefined;
  // The record says how this run starts, so a later resume or restart replays
  // it, including the model a bare start named.
  recordLaunch(child, launch, { via: options.via, model: options.model, keyFile: options.keyFile, provider: options.provider });
  // The card a later resume replays follows the launch this resume chose, so a
  // route the caller left is not replayed onto the session (issue #799). A
  // child on another machine has its card written there, by its own daemon.
  if (hostOf(child) === LOCAL_HOST && child.session?.value) learnLaunch(knowledgeKey(kind, child.session.value), child);

  // 1. The record lands first, with no pane, so a crash still says what was
  // asked. Until the new tab names a pane, the run before stays ended, with
  // any failed restart or crossing it carries: a daemon that stops here leaves
  // a record the watcher and doctor read as exited, never one with no pane
  // and no exit that nothing repairs. The new harness has yet to show herdr it
  // runs, and the watcher checks it once after its start window.
  // Bellwether starts this harness, so the parent holds the child as one it
  // started from now on, whether it first came by adoption or not (issue #256).
  runAwaitsPane(child, { tabId: undefined, resumedAt: now, launchedAt: now, at: now });
  // A child brought back did not ask for this run to end its worktree.
  clearRetirement(child);
  statusChanged(child, now);
  busyAt(child, now);
  // The brief this start hands over carries an unread one. A session message
  // that carried that one is not offered again when the session reconnects,
  // so the child takes the task once.
  if (next?.repeats) {
    briefsCarried(child, new Set([...(next.repeats.carries ?? []), next.repeats.n]), `brief ${next.brief.n} carries it into the resumed session`);
  }
  upsertChild(parent.id, child);

  let registered = false;
  // The pane where the harness of a failed start may still run, for the next start to look at.
  const restore = (failure: unknown, leftPane: string | undefined): void => {
    const left = { at: new Date().toISOString(), session: session.value, error: (failure as Error).message };
    // A failed resume removes only the brief it wrote: the earlier ones stay
    // for the next resume and for a person, and a record it made takes all.
    removeChildFiles(child.id, undefined, { briefs: !previous });
    if (previous && next && !next.reused) fs.rmSync(next.brief.file, { force: true });
    // The files on the child's machine go too; a failed hop leaves them to that machine's prune.
    if (registered) void options.cleanupRemote?.(child).catch(() => {});
    // A resume of a session no child ran made the record, so a failure drops
    // it, as a failed spawn does: the parent hears nothing of a child that never ran.
    if (!previous) {
      removeChild(parent.id, child.id);
      if (leftPane) childStartLeftPane(looked, left, leftPane);
      return;
    }
    updateChild(parent.id, child.id, (entry) => {
      if (previousRun) restoreRun(entry, previousRun);
      restorePlacement(entry, previous.placement);
      if (previous.route) entry.route = previous.route;
      else delete entry.route;
      if (previous.model) entry.model = previous.model;
      else delete entry.model;
      if (previous.bareModel) entry.bareModel = previous.bareModel;
      else delete entry.bareModel;
      if (previous.argPlan) entry.argPlan = previous.argPlan;
      else delete entry.argPlan;
      briefsRestored(entry, previousBriefs);
      if (leftPane && options.lastPane) runFailedToStart(entry, { ...left, oldPane: entry.paneId, reopen: `agent_spawn and resume ${session.value}` }, leftPane);
    });
  };

  // 2. A new tab, with the same environment the child first started with.
  // The prompt goes to a private file, like a spawn's brief, never into argv.
  // A child in a workspace Bellwether made for it goes back to that
  // workspace, or to a new one of its own once herdr has closed it.
  const fallback = child.host === LOCAL_HOST ? parent.workspaceId : undefined;
  let opened: ChildTab | undefined;
  let startup: StartupWatch | undefined;
  // What this launch names, and what it decided about it, once the start files are read.
  let launched: ChannelOutcome | undefined;
  // A pane the resume keeps belongs to the child already, so a failed resume
  // has no pane of its own to undo there (issue #420).
  let keptPane = false;
  const undo = async (failure: unknown): Promise<string | undefined> => (keptPane ? existing?.paneId : (await undoFailedStart(client, opened, failure)) ? opened?.paneId : undefined);
  try {
    // The same child id as before, so the server resolves to the same record.
    // A child on another machine gets its brief there, or the resume fails.
    const route = withCallerSettings(routeSettings(launch.config, launch.route, kind), lineArgs.documents);
    const far = hostOf(child) !== LOCAL_HOST;
    const { registered: there, ...files } = await childStartFiles(parent, { ...child, kind }, next?.text, options.registerRemote, options.piExtension, launch.harnessModel, route, next?.brief.n, far ? { ...(child.channelPlan ? { plan: child.channelPlan } : {}), ...(child.channels?.length ? { reported: child.channels } : {}) } : {});
    registered = there;
    toolsChosen(child, files.toolSource);
    // A resume loads what a restart would: this harness's list, what the
    // session reported, and what a restart added or removed (issues #561,
    // #572). A child on another machine has that machine decide, from its own
    // list and its own installs (issue #574), and its answer is the line.
    const listed = far ? undefined : launchList(kind);
    // A machine from before 0.1.27 cannot read its own list, so this launch
    // names the inbox channel beside Bellwether's own here, and the reply says
    // that machine could not confirm it (issue #635).
    const named = far && !files.launchChannels ? fallbackChannels(kind, { ...(child.cwd ? { cwd: child.cwd } : {}) }) : [];
    // That machine's policy decides each entry's flag, and one that did not
    // say gets the flag that loads under any policy (issue #714).
    const admitted = far ? (files.admitted ?? []) : undefined;
    const flags = far && !files.admitted ? undecidedFlagsNote(kind, hostOf(child), files.launchChannels ?? named) : undefined;
    const undecided = [files.channelNote, named.length ? `The launch names ${named.join(', ')} beside Bellwether's own, which machine ${hostOf(child)} could not confirm it can load.` : undefined, flags].filter(Boolean).join(' ');
    launched = listed
      ? launchChannels({ kind, plan: child.channelPlan, reported: child.channels, list: listed.list, config: listed.config, ...(child.cwd ? { cwd: child.cwd } : {}) })
      : files.launchChannels
        ? { channels: files.launchChannels, plan: files.channelPlan ?? {}, added: [], removed: [], ...(files.channelNote || flags ? { note: [files.channelNote, flags].filter(Boolean).join(' ') } : {}) }
        : { channels: named, plan: {}, added: [], removed: [], ...(undecided ? { note: undecided } : {}) };
    const env = { ...childEnv(parent, child, files.piExtension), ...files.env };
    // A child whose harness ended in a pane that still shows its shell comes
    // back in that pane, so the tab keeps its id, its place and its label. The
    // watcher recorded that end as `harness-ended`, and a pane it never saw end
    // may be someone else's by now.
    // A caller that names a workspace asks for that one, so a pane in another
    // workspace is not kept even when its shell is bare (issue #450).
    const keepsPlace = !options.placement || (options.placement.mode !== 'new' && options.placement.workspaceId === existing?.workspaceId);
    keptPane = existing !== undefined && keepsPlace && existing.paneEnd?.how === 'harness-ended' && (await paneAtShell(client, existing.paneId, signal));
    if (keptPane && existing) {
      runOpens(child, { paneId: existing.paneId, tabId: existing.tabId });
      if (options.onTab) {
        options.onTab({ paneId: existing.paneId, ...(existing.tabId ? { tabId: existing.tabId } : {}) });
        const marked = readParent(parent.id)?.children.find((entry) => entry.id === child.id)?.moving;
        keepCrossing(child, marked);
      }
      if (next) {
        next.brief.paneId = existing.paneId;
        briefAdded(child, knownBriefs, next.brief);
      }
    } else {
      const placement = options.placement ?? (await returnPlacement(client, child, fallback, signal));
      const request = { cwd: child.cwd, label: child.name, env, focus: options.focus ?? false };
      const tab = options.placement
        ? await openNamedTab(client, placement, request, `${child.name} was not resumed`, signal)
        : await openReturnTab(client, placement, request, child.name, signal);
      opened = tab;
      if (!tab.paneId) throw noPaneOpened('the resumed tab', tab);
      if (options.onTab) {
        options.onTab({ paneId: tab.paneId, ...(tab.tabId ? { tabId: tab.tabId } : {}) });
        // The hook wrote the crossing's mark to the record, and the writes below must keep it.
        const marked = readParent(parent.id)?.children.find((entry) => entry.id === child.id)?.moving;
        keepCrossing(child, marked);
      }
      runOpens(child, { paneId: tab.paneId, tabId: tab.tabId });
      // A new child's record has the session before its harness starts, so another start of the session finds it (issue #1024).
      if (!existing) sessionSeen(child, { kind: session.kind, value: session.value });
      tabLanded(child, tab);
      if (next) {
        next.brief.paneId = tab.paneId;
        briefAdded(child, knownBriefs, next.brief);
      }
    }
    // A resumed Claude Code child paints the same development-channel dialog
    // as a new one, so the watcher holds its events while the resume answers.
    const dialogs = requireHarness(kind).startup;
    if (dialogs) {
      const timeoutMs = options.startupTimeoutMs ?? STARTUP_TIMEOUT_MS;
      holdEvents(child, new Date(Date.now() + Math.max(STARTUP_HOLD_MS, timeoutMs + 15_000)).toISOString());
      startup = await watchStartup(client, child.paneId, signal, { timeoutMs, redrawMs: options.redrawMs, dialogs, by: 'resume', asksLate: asksLate(planTokens(kind, child.argPlan)) });
    }
    upsertChild(parent.id, child);

    // 3. Start the harness on the session.
    const harnessArgs = childArgs(kind, { model: launch.harnessModel, provider: launch.provider, args: launchArgsExtra }, files, { resume: args, ...(child.origin ? { origin: child.origin } : {}), ...(launched?.channels.length ? { channels: launched.channels } : {}), ...(admitted ? { admitted } : {}) });
    const place = keptPane ? { inPlace: tabStart(child.cwd, env) } : {};
    await startHarness(client, { name: child.name, kind, paneId: child.paneId, args: harnessArgs, ...place, ...(launch.route && launch.config ? { launch: routeLaunch(launch.config, launch.route, kind, harnessArgs), start: tabStart(child.cwd, env) } : {}) }, signal);
  } catch (error) {
    startup?.close();
    const left = await undo(error);
    releaseEvents(child);
    restore(error, left);
    throw error;
  }

  // 3b. Answer the startup dialogs. A child still on one when the wait runs
  // out is undone, as a spawn's is, and the error names the dialog.
  let answered: StartupDialog[] | undefined;
  if (startup) {
    try {
      answered = await startup.answer();
      recordDecisions(parent.id, child.id, startup.decisions);
    } catch (error) {
      startup.close();
      restore(error, await undo(error));
      throw error;
    }
    startup.close();
  }

  // 3c. Hand over the brief, as a spawn does: through the session once the
  // harness runs, or typed when that path is not available. A harness that
  // exits first fails the resume.
  let briefNote: string | undefined;
  let notice: NoticeOutcome | undefined;
  if (options.notice !== undefined || (next && !requireHarness(kind).brief.launch)) {
    const held = new Date(Date.now() + briefHoldMs(options.inbox)).toISOString();
    updateChild(parent.id, child.id, (entry) => {
      holdEvents(entry, held);
    });
    try {
      // A notice comes first, so the session reads where it is before the
      // task it did not take; both go as one message, so nothing lands between.
      // A teleport's notice says when the model came from the record, because a session that teleported itself reads no reply.
      const told = options.notice === undefined ? undefined : [options.notice, recordedModelNote('This session', kind, launch)].filter(Boolean).join('\n\n');
      const text = told === undefined ? (next?.text ?? '') : next ? `${told}\n\n---\n\n${next.text}` : told;
      const handed = await deliverBrief({ herdr: client, parentId: parent.id, child, ...(next ? { brief: next.brief } : {}), text, from: options.from ?? parent.id, inbox: options.inbox, fatal: requireHarness(kind).startupFatal, signal, detectWithinMs: options.startupTimeoutMs ?? STARTUP_TIMEOUT_MS, ...(options.notice === undefined ? {} : { notice: true as const }) });
      if (next) {
        briefDelivered(next.brief, handed.delivery);
        briefNote = handed.note;
      }
      if (options.notice !== undefined) notice = { delivery: handed.delivery, ...(handed.notTaken ? { notTaken: handed.notTaken } : {}) };
    } catch (error) {
      restore(error, await undo(error));
      throw error;
    }
  }

  // 4. Record the session herdr reports, the transcript on this machine, and
  // the live status, and lift the hold.
  let reported = undefined as ReturnType<typeof sessionFrom>;
  let status: ChildRecord['lastStatus'] | undefined;
  try {
    const result = await client.request('agent.get', { target: child.paneId }, { signal });
    const agent = typeof result === 'object' && result !== null ? (result as Record<string, unknown>)['agent'] : undefined;
    const pane = typeof agent === 'object' && agent !== null ? (agent as Record<string, unknown>) : {};
    reported = sessionFrom(pane['agent_session']);
    if (typeof pane['agent_status'] === 'string' && pane['agent_status']) status = pane['agent_status'] as ChildRecord['lastStatus'];
  } catch {
    // The watcher reads the status and session on its next pass.
  }
  const kept = reported ?? { kind: session.kind, value: session.value };
  updateChild(parent.id, child.id, (entry) => {
    // What this launch decided about its channels, which the next restart reads (issue #561).
    if (launched && Object.keys(launched.plan).length) entry.channelPlan = launched.plan;
    else delete entry.channelPlan;
    sessionSeen(entry, kept);
    if (child.host === LOCAL_HOST) {
      // The same session in the same directory is the same file, so a resumed
      // child keeps the path it had.
      const found = requireHarness(kind).conversation.locate(kept.value, child.cwd);
      transcriptFound(entry, found);
    }
    if (status && statusSeen(entry, status)) statusChanged(entry, new Date().toISOString());
    releaseEvents(entry);
  });

  const saved = readParent(parent.id)?.children.find((entry) => entry.id === child.id) ?? child;
  if (saved.session?.value && saved.transcript) learnTranscript(saved, { path: saved.transcript });
  const routed = routeSource(saved.route, launch.from);
  const recordedModel = recordedModelNote(saved.name, kind, launch);
  return { child: saved, session, link: herdrLink('pane', child.paneId), answered, ...(routed ? { routeNote: routed } : {}), ...(recordedModel ? { recordedModel } : {}), ...(next ? { brief: next } : {}), ...(briefNote ? { briefNote } : {}), ...(launched?.note ? { channelNote: launched.note } : {}), ...(notice ? { notice } : {}) };
}
