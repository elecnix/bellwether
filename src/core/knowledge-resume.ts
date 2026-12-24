// Resuming a knowledge entry as a consultation (issue #501), from a parent's
// `agent_spawn` with `resume=<entry key>`. `src/core/knowledge-consult.ts`
// brings an entry back from a person's shell on this machine, and reports to
// nobody. This file brings one back as a child of a session that asks, on
// whichever machine the entry's card names, and it refuses in one order so a
// person meets every reason in one reply.
//
// The decisions are the pure functions below, so the refusal matrix is tested
// on its own. The two ways to carry one out, on this machine and on another,
// read the same facts and run the same planner, so a refusal cannot depend on
// which side of the relay it ran on.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { copyVerified } from './carry.ts';
import type { NoticeOutcome } from './delivery.ts';
import { HerdrClient, resolveSocketPath } from './herdr-client.ts';
import { harnessNamed, resolveTranscript } from './harnesses/index.ts';
import { beginConsultation, cardOfChild, endConsultation, learnCard, learnConsulted, learnLaunch, learnTranscript } from './knowledge-lineage.ts';
import { acquired } from './authority.ts';
import { firstPlacement } from './placement.ts';
import { firstRun, runOpens, sessionSeen } from './incarnation.ts';
import { firstTurn, toolsChosen } from './turn.ts';
import { readParent, upsertChild } from './registry.ts';
import { tabLanded } from './placement.ts';
import { knowledgeName, parseKnowledgeKey, type KnowledgeEntry } from './knowledge.ts';
import { LOCAL_HOST } from './machine.ts';
import type { MovableHarness } from './move-plan.ts';
import type { HarnessSession } from './resume.ts';
import { sameMachine } from './machine-identity.ts';
import { localEndpoint } from './move-endpoint.ts';
import { lookAtOwnRecords } from './pane-agent.ts';
import { RELAY_SCHEMA, removeRelayRecord, saveRelayRecord } from './relay-records.ts';
import { childNamingText, runningChildNaming } from './running-session.ts';
import { restartForRelay, type RelayRestartAnswer, type RelayRestartRecord, type RestartHooks } from './restart.ts';
import type { ParentRecord } from './types.ts';
import { resumeChild } from './resume.ts';
import type { Inbox } from './send.ts';
import { exportSession, probeHarness } from './session-state.ts';
import type { SessionBundle, WrittenFile } from './session-state.ts';
import { hostName } from './spawn.ts';
import { store } from './store/index.ts';
import { BARE } from './routes.ts';
import { findKnowledge } from './store/rules.ts';
import type { ChildRecord } from './types.ts';

/**
 * The checks a resume makes, in the order a person fixes them. The first four
 * are facts about the entry and its machine, the fifth about the folder, and
 * the sixth about the world today.
 */
export const KNOWLEDGE_RESUME_ORDER = ['undescribed', 'transcript', 'harness', 'machine', 'directory', 'session'] as const;

export type KnowledgeResumeCheck = (typeof KNOWLEDGE_RESUME_ORDER)[number];

/** What one machine found about an entry, each fact naming whether the check passed. */
export interface KnowledgeResumeEntryFacts {
  /** The entry holds a paragraph. */
  described: boolean;
  /** The transcript the card names is there now. */
  transcript: boolean;
  /** This machine can start the entry's harness. */
  harness: boolean;
  /** This machine is the one the card names. */
  here: boolean;
  /** The folder the card names, or the one the caller named, is there. */
  directory: boolean;
  /** No pane runs the session. */
  session: boolean;
}

export interface KnowledgeResumeFacts {
  entry: KnowledgeResumeEntryFacts;
  /** The caller passed `accept_undescribed`, so a missing paragraph does not stop it. */
  acceptUndescribed: boolean;
  /** The caller named another directory to start in. */
  cwdGiven: boolean;
}

/** One reason the resume stopped, and what fixes it. */
export interface KnowledgeResumeRefusal {
  check: KnowledgeResumeCheck;
  text: string;
}

/** What a resume does, or every reason it does not. */
export type KnowledgeResumePlan =
  | { kind: 'refuse'; refusals: KnowledgeResumeRefusal[] }
  | {
      kind: 'resume';
      /** Copy the session to the directory the caller named. */
      copy: boolean;
      /** The caller accepted an entry with no paragraph, which the reply says. */
      undescribed?: true;
    };

/** The facts of an entry nothing stops, for a test or a caller that knows them all. */
export function knowledgeResumeFacts(extra: Partial<KnowledgeResumeFacts> = {}): KnowledgeResumeFacts {
  return { entry: { described: true, transcript: true, harness: true, here: true, directory: true, session: true }, acceptUndescribed: false, cwdGiven: false, ...extra };
}

/**
 * The plan a resume follows, from what a machine found. Every failing check
 * arrives at once, in `KNOWLEDGE_RESUME_ORDER`, so a caller fixes the list
 * once rather than meeting the next refusal on the next try.
 */
export function knowledgeResumePlan(facts: KnowledgeResumeFacts): KnowledgeResumePlan {
  const refusals: KnowledgeResumeRefusal[] = [];
  const { entry } = facts;
  if (!entry.described && !facts.acceptUndescribed) {
    refusals.push({
      check: 'undescribed',
      text: 'it has no paragraph, so nothing says what it can answer: pass accept_undescribed to resume it anyway and ask it to write one',
    });
  }
  if (!entry.transcript) {
    refusals.push({
      check: 'transcript',
      text: 'its transcript is gone, and a consultation promises no resume it has not verified; its paragraph still says what it knew',
    });
  }
  if (!entry.harness) {
    refusals.push({
      check: 'harness',
      text: 'its harness is not installed on the machine the entry names, or Bellwether there cannot bring it back as a session of its own',
    });
  }
  if (!entry.here) {
    refusals.push({
      check: 'machine',
      text: 'it ran on another machine, and that machine is not reachable from here',
    });
  }
  if (!entry.directory) {
    refusals.push({
      check: 'directory',
      text: facts.cwdGiven
        ? 'the folder it ran in is gone, and the cwd the caller named is not there either'
        : 'the folder it ran in is gone: pass cwd with a directory that exists, and Bellwether copies the session there',
    });
  }
  if (!entry.session) {
    refusals.push({
      check: 'session',
      text: 'its session already runs in a pane, so a consultation of it is a message rather than a second copy',
    });
  }
  if (refusals.length) return { kind: 'refuse', refusals };
  return { kind: 'resume', copy: facts.cwdGiven, ...(entry.described ? {} : { undescribed: true as const }) };
}

/** The refusals as the one reply a caller reads, named for the entry, in the order they were found. */
export function knowledgeResumeRefusalText(name: string, key: string, refusals: readonly KnowledgeResumeRefusal[]): string {
  const lines = refusals.map((refusal) => `- ${refusal.check}: ${refusal.text}`);
  return `${name} (${key}) was not resumed, and nothing was started:\n${lines.join('\n')}`;
}

/**
 * The notice a consultation reads before its first turn. It goes into the
 * session as a message, never typed into a pane, and it says what the entry
 * cannot say about itself: what it knows now is what it knew when it stopped
 * working, and answering questions does not change that.
 */
export function consultationNotice(entry: KnowledgeEntry, who: { by: string; name?: string; machine?: string; cwd?: string; movedFrom?: string; at?: string }): string {
  const name = knowledgeName(entry);
  const from = who.machine && who.machine !== LOCAL_HOST ? ` on machine ${who.machine}` : '';
  const asked = who.name ? `${who.name} (${who.by})` : who.by;
  const lines = [
    `You are ${name}, resumed as a consultation${from} by ${asked} at ${who.at ?? new Date().toISOString()}.`,
    'Bellwether kept this session as the entry it left behind, so what you know is what you knew when you last worked, and this turn is not work: answer questions about what you did and what you found, and say when a reader should not rely on you.',
    'The turns you answer now do not count as work, so the last working turn on your entry stays where it was.',
  ];
  if (who.movedFrom && who.cwd) lines.push(`The worktree you ran in at ${who.movedFrom} has gone, and Bellwether copied your session to ${who.cwd} for this consultation: reply to questions, and do not change files.`);
  if (entry.knownAsOf) lines.push(`Your last working turn ended at ${entry.knownAsOf}.`);
  if (entry.card.repo || entry.card.branch) lines.push(`You worked in ${entry.card.repo ?? 'a repository'}${entry.card.branch ? ` on branch ${entry.card.branch}` : ''}.`);
  if (entry.description) lines.push(`The paragraph your entry keeps reads: ${entry.description.text}`);
  else lines.push('Your entry holds no paragraph yet: write one with agent_patch and its knowledge field, and say when a reader should not resume you.');
  return lines.join(' ');
}

/** The transcript a resume would read, checked now rather than trusted from the entry's last check. */
export function transcriptNow(entry: KnowledgeEntry): { path?: string; present: boolean } {
  const found = entry.transcript?.path ?? resolveTranscript(entry.card.kind, entry.card.session, entry.card.cwd);
  if (!found) return { present: false };
  try {
    return { path: found, present: fs.statSync(found).isFile() };
  } catch {
    return { path: found, present: false };
  }
}

/** Whether a directory is there and is one. */
export function directoryHere(dir: string | undefined): boolean {
  if (!dir) return false;
  try {
    return fs.statSync(dir).isDirectory();
  } catch {
    return false;
  }
}

/**
 * The card's harness, as the machine-side verbs of a move know it: the entry's
 * own `movable` says whether Bellwether can copy its session, which a cwd names
 * when the folder has gone.
 */
export function movableHarnessOf(kind: string): MovableHarness | undefined {
  const entry = harnessNamed(kind);
  return entry?.movable ? (entry.harness as MovableHarness) : undefined;
}

/**
 * The session a consultation starts on, as the harness reopens it: a harness
 * whose session is its own file starts on that file, which a copy rewrites,
 * and one that reopens by id keeps its id wherever the session now sits.
 */
export function consultedSession(kind: string, session: string, options: { copiedFile?: string; found?: string } = {}): HarnessSession {
  const source = harnessNamed(kind)?.session;
  if (source?.from === 'herdr' && source.kind === 'path') return { kind: 'path', value: options.copiedFile ?? options.found ?? session };
  return { kind: 'id', value: session };
}

/** A consultation the daemon refuses before it starts anything, with what to do instead. */
export class KnowledgeResumeRefused extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'KnowledgeResumeRefused';
  }
}

/** The session that asks for a consultation, as the entry's `consulted` stage records it. */
export interface Consulter {
  address: string;
  name: string;
  host: string;
}

/** What one machine found about its own entry, for the planner. */
export function factsHere(entry: KnowledgeEntry, request: { cwd?: string; acceptUndescribed?: boolean; here: string }, canStartHarness: boolean): KnowledgeResumeFacts {
  const transcript = transcriptNow(entry);
  const cardDir = entry.card.cwd;
  const directory = directoryHere(request.cwd) || directoryHere(cardDir);
  return {
    entry: {
      described: Boolean(entry.description?.text),
      transcript: transcript.present,
      harness: canStartHarness,
      here: sameMachine({ host: entry.card.host, ...(entry.card.machineId ? { machineId: entry.card.machineId } : {}) }, request.here),
      directory,
      session: true,
    },
    acceptUndescribed: request.acceptUndescribed === true,
    cwdGiven: Boolean(request.cwd),
  };
}

/** The pane that runs a session, from herdr's own list, so a consultation never starts a second copy. */
export function paneRunning(panes: readonly { paneId: string; agentSessionId?: string }[], session: string): string | undefined {
  const bare = (value: string): string => path.basename(value, '.jsonl');
  const found = panes.find((pane) => {
    const live = pane.agentSessionId;
    if (!live) return false;
    if (live === session) return true;
    return bare(live) === bare(session) || bare(live).endsWith(`_${bare(session)}`) || bare(session).endsWith(`_${bare(live)}`);
  });
  return found?.paneId;
}

/** What a machine reads before it plans: the entry, the facts, and the pane a running session holds. */
export interface KnowledgeResumeProbe {
  entry: KnowledgeEntry;
  facts: KnowledgeResumeFacts;
  /** The pane that runs the session, when one does. */
  holder?: string;
}

/** Read an entry's machine before it plans: what is there now, and the pane a running session holds. */
export async function probeConsultation(client: HerdrClient, entry: KnowledgeEntry, ask: { cwd?: string; acceptUndescribed?: boolean; here: string }, canStartHarness: boolean): Promise<KnowledgeResumeProbe> {
  const panes = await client.agentList();
  const holder = paneRunning(panes, entry.card.session);
  const facts = factsHere(entry, ask, canStartHarness);
  return { entry, facts: { ...facts, entry: { ...facts.entry, session: holder === undefined } }, ...(holder ? { holder } : {}) };
}

/** The refusal a plan makes, in the one reply the caller reads, or undefined for a plan that goes ahead. */
export function refusalOf(plan: KnowledgeResumePlan, name: string, key: string): string | undefined {
  return plan.kind === 'refuse' ? knowledgeResumeRefusalText(name, key, plan.refusals) : undefined;
}

/** A consultation a caller asks for, before any machine is read. */
export interface KnowledgeResumeRequest {
  /** The entry, by its key, which is the harness kind and the session joined by a colon. */
  key: string;
  /** The child id the consultation runs under, which the marker and the record both use. */
  childId: string;
  /** The child's name, which the caller chooses. */
  name: string;
  /** The session that asks, as the entry's `consulted` stage records it. */
  caller: Consulter;
  /** Another directory to start in, when the folder the card names is gone. */
  cwd?: string;
  /** Resume even though the entry holds no paragraph. */
  acceptUndescribed?: boolean;
  /** The prompt the child reads after the notice. */
  prompt?: string;
  /**
   * The route the consultation starts on, or `none` to take it off the route
   * its card names. Without it the card's route applies, which is where the
   * session last ran (issue #799).
   */
  via?: string;
  /** The tier on a route, or the harness's model on a bare start. */
  model?: string;
  /** The pi provider for a bare pi start, which a pi session leaving a route needs. */
  provider?: string;
}

/** Whether this machine can start a movable harness at all. */
export async function installedHere(harness: 'claude-code' | 'pi'): Promise<boolean> {
  const probe = await probeHarness(harness);
  return Boolean(probe.path && probe.version);
}

/** What one machine needs to bring its own entry back as a consultation. */
export interface HereDeps {
  /** This machine's herdr, which lists the panes and opens the tab. */
  client: HerdrClient;
  /** The way into the session, which carries the notice. A consultation without it refuses rather than type. */
  inbox?: Inbox;
  /** The daemon's log. */
  log?: (line: string) => void;
}

/** What a consultation did on the machine that holds the entry. */
export interface HereAnswer {
  entry: KnowledgeEntry;
  child: ChildRecord;
  facts: KnowledgeResumeFacts;
  /** The directory the session runs in now, which a copy changed. */
  cwd: string;
  /** The directory it ran in before, when a copy moved it. */
  movedFrom?: string;
  /** Why the model did not take the notice, when it did not. */
  undelivered?: string;
  /** The caller accepted an entry that holds no paragraph. */
  undescribed?: true;
  /** How the notice arrived, when the resume reported it. */
  notice?: NoticeOutcome;
}

/**
 * Bring a knowledge entry back on the machine that holds it (issue #501): read
 * what is there, refuse in one order before touching anything, copy the session
 * to a directory the caller named when the folder has gone, mark the entry as
 * consulting, and start the session as a child of the session that asked. The
 * notice goes into the session through `resumeChild`, never into a pane.
 *
 * Every refusal and every failure undoes what this call had already done: the
 * marker, the copy, and the child's record and tab.
 */
export async function resumeKnowledgeHere(deps: HereDeps, parent: ParentRecord, entry: KnowledgeEntry, request: KnowledgeResumeRequest, hooks: RestartHooks = {}): Promise<HereAnswer> {
  const name = knowledgeName(entry);
  const here = hostName() || os.hostname();
  const harness = movableHarnessOf(entry.card.kind);
  const canStart = harness !== undefined && (await installedHere(harness));
  const probe = await probeConsultation(deps.client, entry, { ...(request.cwd ? { cwd: request.cwd } : {}), ...(request.acceptUndescribed ? { acceptUndescribed: true } : {}), here }, canStart);
  const refusal = refusalOf(knowledgeResumePlan(probe.facts), name, entry.key);
  if (refusal) throw new KnowledgeResumeRefused(`${refusal}${probe.holder ? `\nIts session runs in pane ${probe.holder}: talk to it there with agent_send, or wait until that pane closes.` : ''}`);
  if (!deps.inbox) {
    throw new KnowledgeResumeRefused(`${name} (${entry.key}) was not resumed: the notice that says this is a consultation goes into the session, and this daemon holds no way into one, so nothing was started.`);
  }
  const plan = knowledgeResumePlan(probe.facts);
  if (plan.kind !== 'resume' || !harness) throw new KnowledgeResumeRefused(`${name} (${entry.key}) was not resumed, and nothing was started.`);

  const at = new Date().toISOString();
  const cardDir = entry.card.cwd;
  const cwd = request.cwd ? path.resolve(request.cwd) : cardDir;
  // A directory the caller named that differs from the one the session ran in
  // is where the session must now sit, so the copy goes there. The same
  // directory needs no second copy of the same file.
  const needsCopy = plan.copy && Boolean(cwd) && path.resolve(cardDir ?? '') !== cwd;
  const movedFrom = needsCopy && cardDir ? cardDir : undefined;

  // The copy is made before the marker, so a copy that fails leaves the entry as it was.
  let copied: { files: WrittenFile[]; sessionFile: string; bytes: number } | undefined;
  if (needsCopy) {
    let bundle: SessionBundle;
    try {
      bundle = exportSession({ harness, session: entry.card.session, ...(cardDir ? { cwd: cardDir } : {}) });
    } catch (error) {
      throw new KnowledgeResumeRefused(`${name} (${entry.key}) was not resumed, and nothing moved: its session could not be read to copy it: ${(error as Error).message}`);
    }
    try {
      copied = await copyVerified(localEndpoint(), bundle, { childId: request.childId, cwd });
    } catch (error) {
      throw new KnowledgeResumeRefused(`${name} (${entry.key}) was not resumed, and nothing changed: ${(error as Error).message}`);
    }
  }
  // Removes the copy, when one was made, and returns what the error says about that.
  const discardCopy = async (): Promise<(text: string) => string> => {
    const unchanged = (text: string): string => text;
    if (!copied) return unchanged;
    try {
      await localEndpoint().discard({ childId: request.childId, files: copied.files.map((file) => ({ path: file.path, created: file.created })) });
      return (text) => copyRemoved(text, cwd);
    } catch (error) {
      deps.log?.(`knowledge resume: the copy for ${entry.key} stayed at ${cwd}: ${(error as Error).message}`);
      return unchanged;
    }
  };

  // The marker goes on before the harness starts, so no turn of the
  // consultation can reach the entry as the agent's work.
  beginConsultation(entry.card, { childId: request.childId, by: request.caller.address, at });
  const notice = consultationNotice(entry, { by: request.caller.address, ...(request.caller.name ? { name: request.caller.name } : {}), ...(request.caller.host && request.caller.host !== LOCAL_HOST ? { machine: request.caller.host } : {}), at, ...(movedFrom && cwd ? { movedFrom, cwd } : {}) });
  // A harness whose session is its own file starts on the copy, or on the
  // file the check found; one that reopens by id keeps its id, and reads the
  // copy from the folder it now runs in.
  const session = consultedSession(entry.card.kind, entry.card.session, { ...(copied ? { copiedFile: copied.sessionFile } : {}), ...(transcriptNow(entry).path ? { found: transcriptNow(entry).path } : {}) });
  // A caller that names a route changes the account the consultation starts on:
  // `via none` takes it off the route its card names, and a route takes it onto
  // that one. Without either, the card's launch applies, as before (issue #799).
  const via = request.via?.trim() || undefined;
  const launch: { via?: string; model?: string; provider?: string } = via === undefined
    ? {
        ...(entry.card.route ? { via: entry.card.route } : {}),
        // A route's tier belongs to the session's launch, so a resume on the card's
        // route starts on that tier rather than on the route's default (issue #802).
        ...(entry.card.model ? { model: entry.card.model.model, provider: entry.card.model.provider } : entry.card.routeTier ? { model: entry.card.routeTier } : {}),
      }
    : {
        via,
        ...(request.model ? { model: request.model } : via === BARE && entry.card.model ? { model: entry.card.model.model } : {}),
        ...(request.provider ? { provider: request.provider } : via === BARE && entry.card.model ? { provider: entry.card.model.provider } : {}),
      };
  try {
    const resumed = await resumeChild(
      deps.client,
      parent,
      { session, kind: entry.card.kind, name: request.name, ...(cwd ? { cwd } : {}), host: LOCAL_HOST, childId: request.childId },
      {
        ...(request.prompt ? { prompt: request.prompt } : {}),
        notice,
        inbox: deps.inbox,
        from: request.caller.address,
        ...launch,
        ...hooks,
      },
      hooks.signal,
    );
    learnConsulted(entry.card, { address: request.caller.address, name: request.caller.name, host: request.caller.host }, at);
    // The card follows the launch the consultation started on, so the next
    // resume replays the account this one had (issue #799).
    learnLaunch(entry.key, resumed.child);
    if (copied) {
      // The card keeps the folder and the transcript the session runs with now,
      // so the next reader finds it there rather than in the folder the copy left.
      const place = resumed.child.cwd ?? cwd ?? '';
      learnCard(cardOfChild({ kind: entry.card.kind, session: { kind: session.kind, value: session.value }, cwd: place, host: LOCAL_HOST }));
      if (resumed.child.transcript) learnTranscript({ kind: entry.card.kind, harness: resumed.child.harness, session: { kind: 'path', value: resumed.child.transcript }, cwd: place, host: LOCAL_HOST }, { path: resumed.child.transcript }, at);
      await localEndpoint().commit({ childId: request.childId, files: copied.files.map((file) => ({ path: file.path, created: file.created })) }).catch((error: unknown) => deps.log?.(`knowledge resume: the copy's backups stayed: ${(error as Error).message}`));
    }
    const latest = store().knowledge(entry.key) ?? entry;
    const noticeOutcome = resumed.notice;
    return { entry: latest, child: resumed.child, facts: probe.facts, cwd: resumed.child.cwd ?? cwd ?? '', ...(movedFrom ? { movedFrom } : {}), ...(noticeOutcome?.notTaken ? { undelivered: noticeOutcome.notTaken } : {}), ...(plan.undescribed ? { undescribed: true as const } : {}), ...(noticeOutcome ? { notice: noticeOutcome } : {}) };
  } catch (error) {
    endConsultation(entry.card, request.childId);
    const discarded = await discardCopy();
    throw error instanceof KnowledgeResumeRefused ? error : new KnowledgeResumeRefused(`${name} (${entry.key}) was not resumed: ${discarded((error as Error).message)}`);
  }
}

/** A failed consultation's error once its copy of the session is gone, since a harness left in an open pane may still use that copy. */
function copyRemoved(text: string, cwd: string | undefined): string {
  return `${text.replace(/\.$/, '')}. Bellwether removed the copy of its session that it had made for ${cwd ?? 'the new folder'}`;
}

/** A consultation one machine asks another to carry out on the machine that holds the entry. */
export interface RelayConsultAsk {
  /** The session that asked, which the entry's `consulted` stage records. */
  parentId: string;
  /** The child id the consultation runs under, which the asking machine chose. */
  childId: string;
  /** The entry, by key. */
  key: string;
  /** The child's name, which that machine's tab takes. */
  name: string;
  /** Another directory to start in, on that machine. */
  cwd?: string;
  /** Resume even though the entry holds no paragraph. */
  acceptUndescribed?: boolean;
  /** Who asked, as the entry records it. */
  caller: Consulter;
  /** The depth the consultation stands at, one below the session that asked. */
  depth: number;
  /** The prompt the child reads after the notice. */
  prompt?: string;
}

/** What the machine that holds the entry did. */
export type RelayConsultAnswer =
  | {
      resumed: true;
      /** The pane the consultation runs in there. */
      paneId: string;
      /** The record that machine's daemon built, which the asking machine writes as its child. */
      record: RelayRestartRecord;
      /** The directory the session runs in now, which a copy changed. */
      cwd: string;
      /** The directory it ran in before, when a copy moved it. */
      movedFrom?: string;
      /** Why the model did not take the notice, when it did not. */
      undelivered?: string;
      /** The entry holds no paragraph, which the caller accepted. */
      undescribed?: true;
      /** How many decisions the child's startup answered, so the asking machine keeps them. */
      decisions?: number;
    }
  | {
      resumed: false;
      /** The one reply a caller reads, every refusal in order. */
      reason: string;
    };

/** What the machine that holds the entry needs to carry out a consultation there. */
export interface RelayConsultDeps {
  /** Push a message into a child's session on this machine, which carries the notice. */
  send: (message: { parentId: string; childId: string; text: string }) => Promise<{ delivered: boolean; via?: string; reason?: string }>;
  /** The herdr session the asking machine reaches this machine through. */
  herdrSession?: string;
  hooks?: RestartHooks;
  log?: (line: string) => void;
  /** A herdr client for this machine's socket, which tests replace. */
  connect?: (socketPath: string) => HerdrClient;
}

/**
 * Carry out a consultation on the machine that holds the entry (issue #501):
 * read this machine's own entry, refuse in the same order a local resume does,
 * copy the session when the caller named a directory and the card's has gone,
 * write the relay record the child reports under, mark the entry as consulting,
 * start the session there, and put the notice into its session. A failure undoes
 * the marker, the copy and the registration, so the asking machine's record and
 * this machine's entry agree afterwards.
 */
export async function knowledgeResumeForRelay(deps: RelayConsultDeps, ask: RelayConsultAsk): Promise<RelayConsultAnswer> {
  const entry = findKnowledge(store().knowledgeEntries(), ask.key);
  if (!entry) return { resumed: false, reason: `no knowledge entry on this machine answers to "${ask.key}", so nothing was started` };
  const name = knowledgeName(entry);
  const here = os.hostname();
  const harness = movableHarnessOf(entry.card.kind);
  const canStart = harness !== undefined && (await installedHere(harness));
  const socketPath = deps.herdrSession && deps.herdrSession !== 'default' ? resolveSocketPath({ session: deps.herdrSession }) : resolveSocketPath();
  const connect = deps.connect ?? ((file: string) => new HerdrClient({ socketPath: file }));
  const client = connect(socketPath);
  let panes: { paneId: string; agentSessionId?: string }[] = [];
  try {
    panes = await client.agentList();
  } catch (error) {
    return { resumed: false, reason: `nothing was started: no herdr answers on that machine at ${socketPath}, so Bellwether cannot tell whether the session already runs: ${(error as Error).message}` };
  }
  const probe = await probeConsultation(client, entry, { ...(ask.cwd ? { cwd: ask.cwd } : {}), ...(ask.acceptUndescribed ? { acceptUndescribed: true } : {}), here }, canStart);
  const refusal = refusalOf(knowledgeResumePlan(probe.facts), name, entry.key);
  if (refusal) return { resumed: false, reason: refusal };
  // herdr can name no session in the pane yet, so the records on this machine say where the session may run (issue #1024).
  const naming = runningChildNaming(entry.card.session);
  const own = naming ? undefined : await lookAtOwnRecords(client, harnessNamed(entry.card.kind)?.harness ?? entry.card.kind, entry.card.session);
  const held = naming ? childNamingText(naming, entry.card.session) : own?.refused;
  if (held) return { resumed: false, reason: `${name} (${entry.key}) was not resumed: ${held}` };

  const at = new Date().toISOString();
  const cardDir = entry.card.cwd;
  const cwd = ask.cwd ? path.resolve(ask.cwd) : cardDir;
  const needsCopy = probe.facts.cwdGiven && Boolean(cwd) && path.resolve(cardDir ?? '') !== cwd;
  const movedFrom = needsCopy && cardDir ? cardDir : undefined;
  let copied: { files: WrittenFile[]; sessionFile: string; bytes: number } | undefined;
  if (needsCopy) {
    let bundle: SessionBundle;
    try {
      bundle = exportSession({ harness: harness as 'claude-code' | 'pi', session: entry.card.session, ...(cardDir ? { cwd: cardDir } : {}) });
    } catch (error) {
      return { resumed: false, reason: `${name} (${entry.key}) was not resumed, and nothing moved: its session could not be read to copy it: ${(error as Error).message}` };
    }
    try {
      copied = await copyVerified(localEndpoint(), bundle, { childId: ask.childId, cwd });
    } catch (error) {
      return { resumed: false, reason: `${name} (${entry.key}) was not resumed, and nothing changed: ${(error as Error).message}` };
    }
  }
  const discardCopy = async (): Promise<(text: string) => string> => {
    const unchanged = (text: string): string => text;
    if (!copied) return unchanged;
    return localEndpoint().discard({ childId: ask.childId, files: copied.files.map((file) => ({ path: file.path, created: file.created })) }).then(
      () => (text) => copyRemoved(text, cwd),
      (error: unknown) => {
        deps.log?.(`knowledge resume: the copy for ${entry.key} stayed at ${cwd}: ${(error as Error).message}`);
        return unchanged;
      },
    );
  };

  // The record the child reports under, so its adapter says hello under this
  // child id on this machine.
  saveRelayRecord({ schema: RELAY_SCHEMA, childId: ask.childId, name: ask.name, kind: entry.card.kind, parentId: ask.parentId, ...(cwd ? { cwd } : {}), registeredAt: at });
  beginConsultation(entry.card, { childId: ask.childId, by: ask.caller.address, at });
  const session = consultedSession(entry.card.kind, entry.card.session, { ...(copied ? { copiedFile: copied.sessionFile } : {}), ...(transcriptNow(entry).path ? { found: transcriptNow(entry).path } : {}) });
  let answer: RelayRestartAnswer;
  try {
    answer = await restartForRelay(
      ask.parentId,
      ask.childId,
      {
        // The restart opens a tab rather than closing one: a consultation has no pane to leave.
        name: ask.name,
        kind: entry.card.kind,
        harness: harnessNamed(entry.card.kind)?.harness ?? entry.card.kind,
        paneId: '',
        depth: ask.depth,
        ...(cwd ? { cwd } : {}),
        session,
        ...(entry.card.route ? { route: { name: entry.card.route, ...(entry.card.routeTier ? { tier: entry.card.routeTier } : {}) } } : {}),
        ...(entry.card.model ? { model: { provider: entry.card.model.provider, id: entry.card.model.model } } : {}),
      },
      { ...(deps.herdrSession ? { herdrSession: deps.herdrSession } : {}), ...(deps.hooks ? { hooks: deps.hooks } : {}), ...(deps.connect ? { connect: deps.connect } : {}), machine: 'this machine' },
    );
  } catch (error) {
    answer = { restarted: false, reason: `the consultation did not start: ${(error as Error).message}` };
  }
  if (!answer.restarted) {
    endConsultation(entry.card, ask.childId);
    const discarded = await discardCopy();
    removeRelayRecord(ask.childId);
    return { resumed: false, reason: discarded(answer.reason) };
  }

  const notice = consultationNotice(entry, { by: ask.caller.address, ...(ask.caller.name ? { name: ask.caller.name } : {}), ...(ask.caller.host && ask.caller.host !== LOCAL_HOST ? { machine: ask.caller.host } : {}), at, ...(movedFrom && cwd ? { movedFrom, cwd } : {}) });
  // The prompt the caller sent rides behind the notice in the same message, so
  // the session reads where it is before the task it did not take.
  const pushed = await deps.send({ parentId: ask.parentId, childId: ask.childId, text: ask.prompt ? `${notice}\n\n---\n\n${ask.prompt}` : notice });
  learnConsulted(entry.card, { address: ask.caller.address, name: ask.caller.name, host: ask.caller.host }, at);
  if (copied) await localEndpoint().commit({ childId: ask.childId, files: copied.files.map((file) => ({ path: file.path, created: file.created })) }).catch((error: unknown) => deps.log?.(`knowledge resume: the copy's backups stayed: ${(error as Error).message}`));
  const latest = store().knowledge(entry.key) ?? entry;
  return {
    resumed: true,
    paneId: answer.record.paneId,
    record: answer.record,
    cwd: cwd ?? '',
    ...(movedFrom ? { movedFrom } : {}),
    ...(pushed.delivered ? {} : { undelivered: pushed.reason ?? 'the session did not take the notice' }),
    ...(latest.description?.text ? {} : { undescribed: true as const }),
    ...(answer.decisions?.length ? { decisions: answer.decisions.length } : {}),
  };
}

/** What the asking machine needs to start a consultation on the machine that holds the entry. */
export interface ThereDeps {
  /** The connection to that machine's daemon, which carries the one request. */
  ask: (host: string, ask: RelayConsultAsk) => Promise<RelayConsultAnswer>;
}

/** What a consultation run elsewhere did, as the asking machine reads it. */
export interface ThereAnswer {
  entry?: KnowledgeEntry;
  child: ChildRecord;
  paneId: string;
  cwd: string;
  movedFrom?: string;
  undelivered?: string;
  undescribed?: true;
  facts?: KnowledgeResumeFacts;
}

/**
 * Start a consultation on the machine that holds the entry (issue #501): one
 * request carries the session that asks, the entry's key and the child id, and
 * that machine reads its own entry, sets its marker, starts the child and
 * answers with the pane. This machine then records the child as its own, so
 * the child's status changes wake the asking session like any other child.
 *
 * The preflight here refuses only what it can know: a machine that does not
 * serve the request, and one this machine cannot reach. Every other check is
 * that machine's to make, because the facts are there.
 */
export async function resumeKnowledgeThere(deps: ThereDeps, parent: ParentRecord, request: KnowledgeResumeRequest, host: string, expect: { kind: string; harness: string }): Promise<ThereAnswer> {
  let answer: RelayConsultAnswer;
  try {
    answer = await deps.ask(host, { parentId: parent.id, childId: request.childId, key: request.key, name: request.name, ...(request.cwd ? { cwd: request.cwd } : {}), ...(request.acceptUndescribed ? { acceptUndescribed: true } : {}), caller: request.caller, depth: parent.depth + 1, ...(request.prompt ? { prompt: request.prompt } : {}) });
  } catch (error) {
    throw new KnowledgeResumeRefused(`${request.key} was not resumed, and nothing was started on machine ${host}: ${(error as Error).message}`);
  }
  if (!answer.resumed) throw new KnowledgeResumeRefused(answer.reason);
  const at = new Date().toISOString();
  const child: ChildRecord = {
    id: request.childId,
    name: request.name,
    kind: expect.kind,
    harness: expect.harness,
    ...firstRun({ paneId: answer.paneId, ...(answer.record.tabId ? { tabId: answer.record.tabId } : {}), host, ...(answer.cwd ? { cwd: answer.cwd } : {}) }),
    ...acquired('spawn'),
    ...firstPlacement({ at, ...(answer.record.workspaceId ? { workspaceId: answer.record.workspaceId } : {}), ...(answer.record.workspaceLabel ? { workspaceLabel: answer.record.workspaceLabel } : {}), ...(answer.record.ownsWorkspace ? { ownsWorkspace: true } : {}) }),
    ...firstTurn({ at }),
    depth: parent.depth + 1,
    ...(answer.record.route ? { route: answer.record.route } : {}),
    ...(answer.record.model ? { model: { provider: answer.record.model.provider, id: answer.record.model.id, source: 'session' as const } } : {}),
    ...(answer.record.channelPlan ? { channelPlan: answer.record.channelPlan } : {}),
    ...(answer.record.toolSource ? { toolSource: answer.record.toolSource } : {}),
  };
  // A child on another machine says how it reports when the launch there
  // decides it, as a resume keeps it.
  if (answer.record.session) sessionSeen(child, answer.record.session);
  tabLanded(child, { ...(answer.record.workspaceId ? { workspaceId: answer.record.workspaceId } : {}), ...(answer.record.workspaceLabel ? { workspaceLabel: answer.record.workspaceLabel } : {}), ...(answer.record.ownsWorkspace ? { ownsWorkspace: true } : {}) });
  // The record lands before anything else, so a watcher that sees the pane
  // already finds the child it belongs to.
  upsertChild(parent.id, child);
  const saved = readParent(parent.id)?.children.find((entry) => entry.id === child.id) ?? child;
  return { child: saved, paneId: answer.paneId, cwd: answer.cwd, ...(answer.movedFrom ? { movedFrom: answer.movedFrom } : {}), ...(answer.undelivered ? { undelivered: answer.undelivered } : {}), ...(answer.undescribed ? { undescribed: true as const } : {}) };
}

/** Whether a resume target names a knowledge entry, rather than a child or a session. */
export function knowledgeTarget(target: string): { kind: string; session: string } | undefined {
  const parsed = parseKnowledgeKey(target);
  if (!parsed || !harnessNamed(parsed.kind)) return undefined;
  return parsed;
}
