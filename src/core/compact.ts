// agent_compact: compact a session's context once its turn ends. A session
// that compacts itself gets the reply first: the request sits on its record
// and the daemon acts once its turn ends, under the self-restart's deferral
// (`RESTART_DEFER_MS` in requests.ts) and its bound. A parent names a child of
// its own, here or on another machine, where the parent's daemon waits for the
// child's turn on that machine's herdr and sends the act there over the relay.
// A child on another machine that compacts itself asks its parent's daemon
// through a relay report, as a self-restart does, because only the parent's
// daemon holds its record.
//
// A Claude Code session has no compaction API, so the daemon types
// `/compact <instructions>` into the session's own pane through herdr's
// agent.prompt, and only when `paneGate` finds herdr reporting the pane idle
// or done, no dialog on the screen and the input box reading EMPTY. A draft
// refuses with a sentence. This is the one exception to the rule that
// Bellwether sends nothing into a parent session's own pane besides the keys
// a restart sends: the operator asked for `/compact`, which is the only way to
// ask Claude Code to compact. A pi session compacts through its Bellwether
// extension's `ctx.compact()`, pushed by the daemon, never typed.
//
// Success is reported only when a new compaction boundary shows up in the
// transcript: `compact_boundary` for Claude Code, a `compaction` entry for pi.
// The wait runs for `COMPACT_ACT_BOUND_MS`, which leaves room over the 127 s
// one Claude Code compaction took. An act that asked and saw no proof, or a
// relay that lost the answer, leaves the result `unknown` rather than not run,
// and this act nudges the session in words that claim no compaction, because
// one that did compact would otherwise sit idle. A request that a stopped daemon
// left mid-act also ends `unknown`, on the record alone. A failure goes where the request
// came from: the parent hears it as an event (`compactTell`, offered once by
// the watcher), and the session's next message says why.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { requireAuthority } from './authority.ts';
import { HerdrClient, resolveSocketPath } from './herdr-client.ts';
import { harnessNamed, harnesses, kindOfHarness, panelessRefusal } from './harnesses/index.ts';
import type { HarnessEntry } from './harnesses/index.ts';
import { LOCAL_HOST, hostOf } from './machine.ts';
import { paneGate } from './pane-gate.ts';
import { sameSession } from './pane-fate.ts';
import { sessionIfWhole } from './holder.ts';
import { mutateParent, readParent, updateChild } from './registry.ts';
import { readRelayRecord } from './relay-records.ts';
import { childOfCaller } from './report.ts';
import { RelayAnswerLost } from './relay-answer.ts';
import { COMPACT_ACT_BOUND_MS, compactAnswered, compactArmed, compactDisarmed, compactEnding, compactPhase, compactRequested, compactStalled, compactTaken, RESTART_DEFER_MS, type CompactAsk, type CompactGaveUp } from './requests.ts';
import { noteStatus, RestartRefused, waitForTurnEnd, type RestartHooks } from './restart.ts';
import { sessionOf } from './resume.ts';
import { messageChild, promptNeverTyped, type Inbox } from './send.ts';
import { bellwetherHome } from './paths.ts';
import type { CallerIdentity, ChildRecord, ChildSession, CompactRequestRecord, ParentRecord } from './types.ts';

/** What a compacted session reads next, unless the caller turns the nudge off or names other words. */
export const COMPACT_NUDGE = 'Your session was compacted. Please continue.';

/** Who a nudge comes from, as the session reads it. */
const NUDGE_FROM = 'Bellwether';

/** How often the act looks for the new boundary in the transcript. */
const PROOF_POLL_MS = 250;

/** A compaction the daemon refuses, with the reason a person can act on. */
export class CompactRefused extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CompactRefused';
  }
}

/** The answer a pi session's adapter gives to the daemon's compact push. */
export type CompactAck = { compacted: true; tokensBefore?: number; tokensAfter?: number } | { compacted: false; reason: string };

/** The session a pi adapter connection speaks for: the parent registry record, and the child id when it is a child's own session. */
export interface CompactSessionKey {
  parentId: string;
  childId?: string;
}

/** The daemon's door into a pi session's adapter, for agent_compact. */
export interface CompactDoor {
  /** Why the session's adapter cannot compact it now: not connected here, or predating the compact push. Undefined when it can. */
  reach(session: CompactSessionKey): string | undefined;
  /** Push the compact request to the session's adapter, which calls pi's ctx.compact() and answers when pi finishes. */
  ask(session: CompactSessionKey, instructions?: string): Promise<CompactAck>;
}

/** What the parent's daemon asks the daemon on a child's machine, whose relay connection this daemon holds. */
export interface RelayCompactAsk {
  parentId: string;
  childId: string;
  name: string;
  kind: string;
  paneId: string;
  cwd?: string;
  session?: ChildSession;
  instructions?: string;
}

/**
 * What the daemon on the child's machine answers: the proof is in the
 * transcript there. A daemon that predates `relay-compact.unknown` sends no
 * outcome, whether it refused or asked the session and saw no proof.
 */
export type RelayCompactAnswer = { compacted: true; at: string } | { compacted: false; reason: string; outcome?: CompactGaveUp['outcome'] };

/** What the compact code reads from the daemon: the deferred-job hooks a restart has, plus the pi adapter door and the relay ask. */
export interface CompactHooks extends RestartHooks {
  /** The adapter door of the pi sessions this daemon holds, on the machine the daemon runs on. */
  door?: CompactDoor;
  /** Ask the daemon on a child's machine to compact it there, over the relay. */
  relayCompact?: (host: string, ask: RelayCompactAsk) => Promise<RelayCompactAnswer>;
  /** The herdr of this session's own pane, for a parent session compacting itself when its children live in another herdr session. */
  ownClient?: HerdrClient;
  /** Tell this parent session, for a nudge or the sentence that says its compaction failed. */
  notifySelf?: (parentId: string, text: string) => boolean;
  /** The daemon's way into a child's session, for the nudge and the sentence a self-compaction that failed sends. */
  inbox?: Inbox;
  /** How long the act waits for the new boundary in the transcript. Tests shorten it. */
  proofTimeoutMs?: number;
}

/**
 * Check a call's nudge and nudge_text, as agent_restart does, with the
 * default words of a compaction.
 */
export function checkCompactNudge(nudge: unknown, text: unknown): string | false {
  if (nudge !== undefined && typeof nudge !== 'boolean') throw new CompactRefused('nudge takes true or false, so nothing was compacted: true, the default, sends the session a nudge once it is compacted, and false sends none.');
  if (text !== undefined && typeof text !== 'string') throw new CompactRefused('nudge_text takes the words the session reads once it is compacted, as a string, so nothing was compacted.');
  if (nudge === false && text !== undefined) throw new CompactRefused('nudge_text names the words of a nudge, and nudge false sends none, so nothing was compacted. Drop one of the two.');
  if (typeof text === 'string' && !text.trim()) throw new CompactRefused(`nudge_text is empty, so nothing was compacted. Name the words the session reads, leave it out for "${COMPACT_NUDGE}", or pass nudge false to send none.`);
  if (nudge === false) return false;
  return typeof text === 'string' ? text.trim() : COMPACT_NUDGE;
}

/** What a call names: one child of this session by child or target, or no target at all for this session. */
const COMPACT_ARGS: ReadonlySet<string> = new Set(['target', 'child', 'instructions', 'nudge', 'nudge_text']);

export function compactNamed(args: Record<string, unknown>): { target?: string } {
  const refuse = (why: string): CompactRefused => new CompactRefused(`${why}, so nothing was compacted. Name one child of this session with child or target, or omit both to compact this session.`);
  const read = (key: 'target' | 'child'): string | undefined => {
    const value = args[key];
    if (value === undefined || value === null) return undefined;
    if (typeof value !== 'string' || !value.trim()) throw refuse(`${key} is ${JSON.stringify(value)}, which names no agent`);
    return value.trim();
  };
  const target = read('target');
  const child = read('child');
  if (target !== undefined && child !== undefined && target !== child) throw refuse(`child names "${child}" and target names "${target}"`);
  const named = child ?? target;
  if (named === undefined) {
    const unknown = Object.keys(args).filter((key) => !COMPACT_ARGS.has(key));
    if (unknown.length) throw refuse(`agent_compact takes no ${unknown.join(' or ')}`);
  }
  return named === undefined ? {} : { target: named };
}

/** The text the instructions carry: trimmed, at most 4000 characters, or undefined when empty. A harness can take less (`typedTooLong`). */
export function checkInstructions(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string') throw new CompactRefused('instructions takes the text the compaction keeps, as a string, so nothing was compacted.');
  const text = value.trim();
  if (!text) return undefined;
  if (text.length > 4000) throw new CompactRefused(`instructions is ${text.length} characters, and Bellwether types it on one line in a pane; keep it under 4000. Nothing was compacted.`);
  // The text is typed into a pane, where a control character is a key press and a line break submits.
  if (/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/.test(text)) throw new CompactRefused('instructions holds a line break or another control character, which the pane would take as a key press. Write it as one plain line. Nothing was compacted.');
  return text;
}

/**
 * Why a harness that takes its compaction typed cannot take these
 * instructions, or undefined when it can. Past the harness's `typedMax` the
 * line arrives as a paste and compacts nothing, with no error (issue #926).
 * The instructions are never cut or split: the caller shortens them, because
 * a session compacted on other instructions than the caller gave is not what
 * the caller asked for.
 */
export function typedTooLong(entry: Pick<HarnessEntry, 'label' | 'compact'> | undefined, instructions: string | undefined): string | undefined {
  const compact = entry?.compact;
  if (!instructions || compact?.via !== 'typed' || !compact.command || compact.typedMax === undefined) return undefined;
  const line = compact.command(instructions).length;
  if (line <= compact.typedMax) return undefined;
  const most = compact.typedMax - (line - instructions.length);
  return `the instructions are ${instructions.length} characters, and ${entry?.label} takes at most ${most} with ${compact.command()}, counting an emoji as two. It reads a longer line as pasted text and compacts nothing, so Bellwether typed nothing. Shorten them, or omit instructions for a plain ${compact.command()}`;
}

/** Refuse instructions the harness cannot take, before anything is recorded or sent. */
export function requireTypedFits(harness: string, instructions: string | undefined): void {
  const why = typedTooLong(harnessNamed(harness), instructions);
  if (why) throw new CompactRefused(`Nothing was compacted: ${why}.`);
}

/** How many bytes the transcript holds now, or undefined when it cannot be read. */
export function transcriptBytes(file: string): number | undefined {
  try {
    return fs.statSync(file).size;
  } catch {
    return undefined;
  }
}

/**
 * How many whole lines past byte `offset` match `boundary`. The offset is the
 * transcript's size when the act took the request, so every line past it is
 * new. A file shorter than the offset, as one replaced or truncated between
 * the two reads, is read from its start.
 */
export function boundariesSince(file: string, offset: number, boundary: RegExp): number | undefined {
  let fd: number;
  try {
    fd = fs.openSync(file, 'r');
  } catch {
    return undefined;
  }
  try {
    const size = fs.fstatSync(fd).size;
    const start = size < offset ? 0 : offset;
    if (size <= start) return 0;
    const buffer = Buffer.alloc(size - start);
    const read = fs.readSync(fd, buffer, 0, buffer.length, start);
    let count = 0;
    for (const line of buffer.subarray(0, read).toString('utf8').split('\n')) {
      if (line && boundary.test(line)) count += 1;
    }
    return count;
  } catch {
    return undefined;
  } finally {
    fs.closeSync(fd);
  }
}

/** The one log line per compaction outcome, beside the daemon's own state. */
export function compactLogPath(): string {
  return path.join(bellwetherHome(), 'compact.log');
}

function logCompact(line: Record<string, unknown>): void {
  try {
    fs.mkdirSync(bellwetherHome(), { recursive: true });
    fs.appendFileSync(compactLogPath(), `${JSON.stringify({ at: new Date().toISOString(), ...line })}\n`);
  } catch {
    // A log line that cannot be written changes nothing the caller sees.
  }
}

function seconds(ms: number): string {
  return ms >= 60_000 && ms % 60_000 === 0 ? `${ms / 60_000} min` : `${(ms / 1000).toFixed(1)} s`;
}

function boundWords(hooks: RestartHooks): string {
  return seconds(hooks.deferTimeoutMs ?? RESTART_DEFER_MS);
}

function pause(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(done, ms);
    timer.unref?.();
    function done(): void {
      clearTimeout(timer);
      signal?.removeEventListener('abort', done);
      resolve();
    }
    signal?.addEventListener('abort', done, { once: true });
  });
}

/** Where a compaction request sits: on a child of a registry here, or on a parent session's own record. */
type Where = { kind: 'child'; parentId: string; childId: string } | { kind: 'parent'; parentId: string };

/** What the record holds and where the session runs, read fresh at each step. */
interface Place {
  where: Where;
  name: string;
  /** `worker (child child-x)` or `session <id>`. */
  label: string;
  parentId: string;
  childId?: string;
  harness: string;
  kind: string;
  host: string;
  paneId: string;
  tabId?: string;
  cwd?: string;
  session?: ChildSession;
  /** The pane herdr session, for a child that lives in another herdr session than its parent. */
  paneHerdr?: string;
}

type Holder = Pick<ChildRecord, 'compactRequest' | 'compactStalled' | 'compactedAt'>;

function readHolder(where: Where): { holder: Holder; place: Place } | undefined {
  if (where.kind === 'parent') {
    const record = readParent(where.parentId);
    // Only a session compacts: a workflow's or a scheduled job's record holds no pane of its own.
    const session = record ? sessionIfWhole(record) : undefined;
    if (!record || !session) return undefined;
    return {
      holder: record,
      place: {
        where,
        name: `session ${record.id}`,
        label: `session ${record.id}`,
        parentId: record.id,
        harness: session.harness,
        kind: kindOfHarness(session.harness),
        // A parent record lives in this machine's registry, so its session runs here; its `host` names the machine.
        host: LOCAL_HOST,
        paneId: record.paneId ?? '',
        cwd: record.cwd,
        session: { kind: 'id' as const, value: session.session },
      },
    };
  }
  const parent = readParent(where.parentId);
  const child = parent?.children.find((entry) => entry.id === where.childId);
  if (!parent || !child) return undefined;
  return {
    holder: child,
    place: {
      where,
      name: child.name,
      label: `${child.name} (child ${child.id})`,
      parentId: parent.id,
      childId: child.id,
      harness: child.harness,
      kind: child.kind,
      host: hostOf(child),
      paneId: child.paneId,
      ...(child.tabId ? { tabId: child.tabId } : {}),
      ...(child.cwd ? { cwd: child.cwd } : {}),
      ...(sessionOf(child) ? { session: sessionOf(child) as ChildSession } : {}),
      ...(child.paneHerdr ? { paneHerdr: child.paneHerdr } : {}),
    },
  };
}

function updateHolder(where: Where, change: (entry: Holder) => void): void {
  if (where.kind === 'parent') mutateParent(where.parentId, change);
  else updateChild(where.parentId, where.childId, change);
}

interface Plan {
  entry: HarnessEntry;
  compact: NonNullable<HarnessEntry['compact']>;
  /** The transcript file to prove the compaction in, on a machine this daemon can read. */
  proofFile?: string;
}

/** Whether a harness can compact, and how. */
function compactEntryOf(harness: string): { entry: HarnessEntry; compact: NonNullable<HarnessEntry['compact']> } | undefined {
  const entry = harnessNamed(harness);
  return entry?.compact ? { entry, compact: entry.compact } : undefined;
}

/** What a request on a place needs before anything is recorded, and its refusals. */
function planFor(place: Place, hooks: CompactHooks): Plan {
  const found = compactEntryOf(place.harness);
  if (!found) {
    const known = harnesses().filter((entry) => entry.compact).map((entry) => entry.label);
    throw new CompactRefused(`Bellwether cannot compact ${place.label}: its harness ${place.harness} has no compaction Bellwether knows. agent_compact compacts ${known.join(' and ')} sessions.`);
  }
  if (!place.paneId) throw new CompactRefused(`${place.label} runs in no pane, so Bellwether cannot tell when its turn ends. Nothing was compacted.`);
  // A far child's transcript is on its own machine, where the daemon there proves the compaction.
  if (place.host !== LOCAL_HOST) return { entry: found.entry, compact: found.compact };
  const located = found.entry.conversation.locate(place.session?.value, place.cwd);
  if (!located.path) throw new CompactRefused(`Bellwether found no transcript of ${place.label} to prove the compaction: ${located.missing}. Nothing was compacted.`);
  if (found.compact.via === 'adapter') {
    const key: CompactSessionKey = { parentId: place.parentId, ...(place.childId ? { childId: place.childId } : {}) };
    const why = hooks.door ? hooks.door.reach(key) : 'this daemon holds no door into a session\'s extension';
    if (why) throw new CompactRefused(`Bellwether asks a pi session's own extension to compact it, and ${place.label}'s extension cannot: ${why}. Nothing was compacted.`);
  }
  return { entry: found.entry, compact: found.compact, proofFile: located.path };
}

/** What a request that is still pending waits for, as agent_compact answers a second call. */
function compactWaitText(label: string, requestedAt: string, request: CompactRequestRecord | undefined): string {
  const wait = request?.wait;
  const pane = wait?.paneId ?? 'its pane';
  const status = wait?.status ? `herdr reports it ${wait.status}${wait.statusSince ? ` since ${wait.statusSince}` : ''}` : 'herdr has reported no status for it yet';
  const until = wait?.until ? ` At ${wait.until} it reads the pane from herdr once more: idle compacts it, and anything else gives up and says why.` : '';
  if (request?.takenAt) return `${label} has a compaction under way since ${request.takenAt}: Bellwether asked pane ${pane} to compact it and waits for the new boundary in its transcript.`;
  return `${label} has a compaction pending since ${requestedAt}. It waits for pane ${pane} to end its turn, and ${status}.${until}`;
}

/** How the daemon asks `place` to compact, in words for the reply. */
function howWords(place: Place, plan: Plan, hooks: CompactHooks): string {
  if (place.host !== LOCAL_HOST) return `the daemon on machine ${place.host} does it there`;
  if (plan.compact.via === 'adapter') return `the session's Bellwether extension compacts it with pi's ctx.compact(), and Bellwether proves it by the new compaction entry in its session file`;
  const command = plan.compact.command ? plan.compact.command() : '/compact';
  return `Bellwether types ${command} into pane ${place.paneId} through herdr, only once herdr reports the pane idle or done with no dialog on screen and an empty input box, and proves it by the new compaction boundary in the transcript`;
}

function nudgeWords(nudge: string | false): string {
  return nudge === false ? '' : ` Once it is compacted, Bellwether sends it "${nudge}" in its own session, so it carries on without waiting for a message.`;
}

/** The record's request for the target, or a refusal when one is already pending or under way. */
function recordCompact(place: Place, ask: CompactAsk, hooks: CompactHooks): void {
  const found = readHolder(place.where);
  if (!found) throw new CompactRefused(`${place.label} is no longer in this machine's registry. Nothing was compacted.`);
  const phase = compactPhase(found.holder);
  if (found.holder.compactRequest && (phase === 'waiting' || phase === 'requested' || phase === 'acted')) {
    throw new CompactRefused(`${compactWaitText(place.label, found.holder.compactRequest.at, found.holder.compactRequest)} Call agent_compact again once it ends.`);
  }
  if (!hooks.defer) throw new CompactRefused('This daemon cannot defer a compaction, so it cannot compact the session that asked.');
  const paneId = found.place.paneId;
  const now = Date.now();
  let recorded = false;
  updateHolder(place.where, (entry) => {
    recorded = compactRequested(entry, ask, { paneId, until: new Date(now + (hooks.deferTimeoutMs ?? RESTART_DEFER_MS)).toISOString() });
  });
  if (!recorded) throw new CompactRefused(`${place.label} has a compaction under way already, so this request was not recorded. Call agent_compact again once it ends.`);
}

/**
 * The inbox of a child on another machine, for a notice sent while its relay
 * may be down, as it is right after it lost a compaction's answer. Nothing
 * offers a message held on this record to a far session, so one the relay
 * could not carry is marked in doubt instead: the daemon asks that machine
 * again once the relay is back, and the daemon there pushes it only if it
 * never did. An answer from that machine stands as it is.
 */
function farInbox(inbox: Inbox): Inbox {
  return async (parentId, child, message, options) => {
    const answer = await inbox(parentId, child, message, options);
    if (answer.delivered || !answer.unreachable) return answer;
    return { delivered: true, via: '', inDoubt: true, unanswered: `the message did not get through: ${answer.reason}` };
  };
}

/** What a session compacting itself is told once its turn ends. */
function tellText(text: string, place: Place, hooks: CompactHooks, herdr?: HerdrClient): void {
  if (place.where.kind === 'parent') {
    hooks.notifySelf?.(place.where.parentId, text);
    return;
  }
  const child = readParent((place.where as { parentId: string }).parentId)?.children.find((entry) => entry.id === (place.where as { childId: string }).childId);
  if (!child || !herdr || !hooks.inbox) return;
  const id = `m-${crypto.randomBytes(4).toString('hex')}`;
  void messageChild({ herdr, parentId: place.parentId, from: NUDGE_FROM, child, text, inbox: place.host === LOCAL_HOST ? hooks.inbox : farInbox(hooks.inbox), id, awaitSession: true, hold: true, typing: false }).then(
    (outcome) => hooks.log?.(`compaction of ${place.label}: told it as message ${id}: ${outcome.text}`),
    (error: unknown) => hooks.log?.(`compaction of ${place.label}: could not tell it as message ${id}: ${(error as Error).message}`),
  );
}

/**
 * What the session reads when its compaction gave up, or undefined when it
 * reads nothing. One that asked for itself always reads why. One its parent
 * compacted reads nothing when nothing ran, and is nudged when the result is
 * unknown: it may have compacted, and would then sit idle. That nudge never
 * says the session compacted, so the caller's own words go in as a quote.
 */
function stallText(by: 'self' | 'parent', requestedAt: string, gaveUp: CompactGaveUp, nudge: string | false): string | undefined {
  const unknown = gaveUp.outcome === 'unknown';
  if (by === 'parent' && (!unknown || nudge === false)) return undefined;
  const said =
    by === 'self'
      ? compactEnding(`The compaction you asked for at ${requestedAt}`, gaveUp, 'session')
      : `The compaction of this session your parent asked for at ${requestedAt} has an unknown result, so a summary may have replaced your context.`;
  if (!unknown || nudge === false) return said;
  return `${said} Please continue.${nudge === COMPACT_NUDGE ? '' : ` The request left this note for after a compaction: "${nudge}"`}`;
}

/**
 * A session compacts itself, or its parent compacts a child of its own. The
 * request goes on the record and the reply comes first; the daemon acts once
 * the target's turn ends.
 */
export async function runAgentCompact(client: HerdrClient, ownParentId: string, caller: CallerIdentity, hooks: CompactHooks, args: { target?: string; instructions?: string; nudge: string | false }): Promise<string> {
  const instructions = checkInstructions(args.instructions);
  const target = args.target?.trim();
  if (target !== undefined && !target) throw new CompactRefused('target is empty, so it names no agent. Name a child of this session, or omit it to compact this session.');
  // A child on another machine's self request waits in the relay outbox for its parent's daemon (server.ts relayCompact); reaching here means no relay holds it.
  if (!target && caller.childId && !childOfCaller(caller) && readRelayRecord(caller.childId)) {
    throw new CompactRefused(`This session is child ${caller.childId}, registered on another machine, and only its parent's daemon can compact it. Report home and ask the parent to run agent_compact.`);
  }
  if (!target) {
    const self = childOfCaller(caller);
    if (self) {
      const where: Where = { kind: 'child', parentId: self.parent.id, childId: self.child.id };
      const place = readHolder(where)?.place;
      if (!place) throw new CompactRefused(`This session is child ${caller.childId}, which no registry on this machine holds. Nothing was compacted.`);
      if (place.host !== LOCAL_HOST) throw new CompactRefused(`${place.label} runs on machine ${place.host}, and this daemon only compacts sessions on its own machine. Ask its parent to run agent_compact.`);
      requireAuthority(self.child, 'compact', {}, (message) => new CompactRefused(message));
      return requestCompact(where, place, instructions, args.nudge, 'self', hooks, client);
    }
    const own = readParent(ownParentId);
    if (!own) throw new CompactRefused(`No Bellwether registry for ${ownParentId}, so this session cannot be compacted. Start it with the Bellwether extension loaded.`);
    const where: Where = { kind: 'parent', parentId: own.id };
    const place = readHolder(where)?.place;
    if (!place) throw new CompactRefused(`No Bellwether registry for ${own.id}, so this session cannot be compacted.`);
    return requestCompact(where, place, instructions, args.nudge, 'self', hooks, client);
  }
  if (target === ownParentId && !caller.childId) {
    const where: Where = { kind: 'parent', parentId: ownParentId };
    const place = readHolder(where)?.place;
    if (!place) throw new CompactRefused(`No Bellwether registry for ${ownParentId}, so this session cannot be compacted.`);
    return requestCompact(where, place, instructions, args.nudge, 'self', hooks, client);
  }
  const own = readParent(ownParentId);
  const child = own ? matchChild(own, target) : undefined;
  if (!own || !child) {
    throw new CompactRefused(`No child of this session matches "${target}". agent_compact compacts this session or one of its children: call agent_list to see them, or omit target to compact this session.`);
  }
  const where: Where = { kind: 'child', parentId: own.id, childId: child.id };
  const place = readHolder(where)?.place;
  if (!place) throw new CompactRefused(`No child of this session matches "${target}". Nothing was compacted.`);
  const paneless = panelessRefusal(child, 'compacted');
  if (paneless) throw new CompactRefused(paneless);
  requireAuthority(child, 'compact', {}, (message) => new CompactRefused(message));
  return requestCompact(where, place, instructions, args.nudge, 'parent', hooks, client);
}

function matchChild(record: ParentRecord, target: string): ChildRecord | undefined {
  return record.children.find((child) => child.id === target || child.name === target || (child.paneId !== '' && child.paneId === target) || (child.session?.value !== undefined && child.session.value === target));
}

function requestCompact(where: Where, place: Place, instructions: string | undefined, nudge: string | false, by: 'self' | 'parent', hooks: CompactHooks, client: HerdrClient): string {
  const plan = planFor(place, hooks);
  requireTypedFits(place.harness, instructions);
  recordCompact(place, { at: new Date().toISOString(), by, ...(instructions ? { instructions } : {}), nudge }, hooks);
  if (by === 'self') hooks.hold?.(true);
  hooks.defer?.(deferKey(where), () => deferredCompact(client, where, plan, hooks));
  const how = howWords(place, plan, hooks);
  const said = instructions ? ` with the instructions "${instructions}"` : '';
  if (by === 'self') {
    return `Compaction requested. Once this turn ends, ${how}${said}. Bellwether reports the compaction only when the new boundary shows up in the transcript. Until then Bellwether holds the events bound for this session, which the compacted session receives.${nudgeWords(nudge)} If the turn has not ended within ${boundWords(hooks)}, nothing is compacted and this session's next message says why. Finish your reply first; the session carries on either way.`;
  }
  return `Compaction requested for ${place.label}${said}. Once its turn ends, ${how}. Bellwether reports it done to you as an event only when the new boundary shows up in the transcript, and tells you as an event when it did not run or its result is unknown, and why.${nudgeWords(nudge)} If the turn has not ended within ${boundWords(hooks)}, nothing is compacted.`;
}

function deferKey(where: Where): string {
  return where.kind === 'child' ? `compact:child:${where.childId}` : `compact:parent:${where.parentId}`;
}

/**
 * The compactions this process runs now, each with the signal of the service
 * that runs it. A request has one waiter: a second service that starts while
 * one waits or acts, such as the parent's beside a child's own, must neither
 * wait on the request too nor read the act as lost. A service that stopped
 * holds nothing any more.
 */
const running = new Map<string, { signal?: AbortSignal }>();

function isRunning(where: Where): boolean {
  const held = running.get(deferKey(where));
  return held !== undefined && !held.signal?.aborted;
}

/** How one act ended. An act that asked the session and saw no proof is `unknown`, unless the harness itself said it could not compact. */
type ActResult = { compacted: true; at: string } | ({ compacted: false } & CompactGaveUp);

/** The session herdr reports in a pane, or undefined when it reports none. */
async function sessionInPane(herdr: HerdrClient, paneId: string): Promise<string | undefined> {
  const result = (await herdr.request('agent.get', { target: paneId }).catch(() => undefined)) as { agent?: { agent_session?: { value?: unknown } } } | undefined;
  const value = result?.agent?.agent_session?.value;
  return typeof value === 'string' && value ? value : undefined;
}

/**
 * One act: ask the session to compact, and wait for the new boundary in its
 * transcript. Used by the deferred job here, and on a child's machine by
 * `compactForRelay`.
 */
async function compactAct(target: Act): Promise<ActResult> {
  const progress = { asked: false };
  try {
    return await askForBoundary(target, progress);
  } catch (error) {
    // Only a throw that came before the ask proves the session was never asked.
    return { compacted: false, outcome: progress.asked ? 'unknown' : 'not-run', reason: `the compaction of ${target.place.label} failed: ${(error as Error).message}` };
  }
}

interface Act {
  herdr: HerdrClient;
  place: Place;
  plan: Plan;
  instructions?: string;
  hooks: CompactHooks;
  boundMs: number;
}

async function askForBoundary(target: Act, progress: { asked: boolean }): Promise<ActResult> {
  const { herdr, place, plan, instructions, hooks, boundMs } = target;
  const { compact } = plan;
  // A request an older Bellwether recorded, or one another machine sent, was never checked against this harness's limit.
  const tooLong = typedTooLong(plan.entry, instructions);
  if (tooLong) return { compacted: false, outcome: 'not-run', reason: tooLong };
  const file = plan.proofFile;
  if (!file) return { compacted: false, outcome: 'not-run', reason: `Bellwether found no transcript of ${place.label} on machine ${place.host} to prove the compaction` };
  const offset = transcriptBytes(file);
  if (offset === undefined) return { compacted: false, outcome: 'not-run', reason: `Bellwether could not read ${place.label}'s transcript at ${file}, to prove the compaction` };
  const deadline = Date.now() + boundMs;
  let failed: CompactGaveUp | undefined;
  if (compact.via === 'typed') {
    const gate = await paneGate({ herdr, paneId: place.paneId, expectIdle: true, ...(hooks.signal ? { signal: hooks.signal } : {}) });
    if (!gate.atRest) {
      const refusal = gate.refusal;
      const reason =
        refusal.kind === 'draft'
          ? `${place.label}'s input box in pane ${place.paneId} holds a draft nobody sent, so Bellwether did not type ${compact.command ? compact.command() : '/compact'}. Send or clear the text, then call agent_compact again.`
          : `${place.label} in pane ${place.paneId} was not at rest with an empty input box, so Bellwether did not type ${compact.command ? compact.command() : '/compact'}: ${gate.why}`;
      return { compacted: false, outcome: 'not-run', reason };
    }
    // herdr reuses a closed pane's id, so the pane must still hold this very session.
    const held = await sessionInPane(herdr, place.paneId);
    if (!place.session || !sameSession(held, place.session.value)) {
      return { compacted: false, outcome: 'not-run', reason: held ? `pane ${place.paneId} holds another session than ${place.label}'s, so Bellwether typed nothing` : `herdr reports no session in pane ${place.paneId}, so Bellwether cannot tell it is still ${place.label}'s and typed nothing` };
    }
    const command = compact.command ? compact.command(instructions) : instructions ? `/compact ${instructions}` : '/compact';
    progress.asked = true;
    try {
      // TODO(api): Claude Code has no compaction API, so Bellwether types /compact into the session's own pane through herdr's agent.prompt. A compaction request in Claude Code's MCP server, or a `pane.compact` verb in herdr, would retire this call and the pane read the gate above makes.
      // Pane feature: the operator asked for agent_compact, and /compact typed into the session's own input box is the only way to ask Claude Code to compact; the gate above sends it only to an idle pane with no dialog and an empty input box.
      await herdr.agentPrompt(place.paneId, command, hooks.signal);
    } catch (error) {
      if (promptNeverTyped(error)) return { compacted: false, outcome: 'not-run', reason: `herdr typed nothing into pane ${place.paneId}: ${(error as Error).message}` };
      return { compacted: false, outcome: 'unknown', reason: `herdr could not type ${command} into pane ${place.paneId}: ${(error as Error).message}. Bellwether cannot tell whether the session took it` };
    }
  } else {
    const key: CompactSessionKey = { parentId: place.parentId, ...(place.childId ? { childId: place.childId } : {}) };
    const why = hooks.door ? hooks.door.reach(key) : 'this daemon holds no door into a session\'s extension';
    if (why) return { compacted: false, outcome: 'not-run', reason: `the session's extension cannot compact it: ${why}` };
    progress.asked = true;
    void (hooks.door as CompactDoor).ask(key, instructions).then(
      (ack) => {
        if (!ack.compacted) failed = { outcome: 'not-run', reason: `its extension could not compact it: ${ack.reason}` };
      },
      (error: unknown) => {
        failed = { outcome: 'unknown', reason: `its extension did not answer the compaction: ${(error as Error).message}` };
      },
    );
  }
  for (;;) {
    if (hooks.signal?.aborted) return { compacted: false, outcome: 'unknown', reason: 'the daemon stopped while the compaction ran, so Bellwether does not know whether it finished' };
    if ((boundariesSince(file, offset, compact.boundary) ?? 0) > 0) return { compacted: true, at: new Date().toISOString() };
    if (failed !== undefined) return { compacted: false, ...failed };
    if (Date.now() >= deadline) {
      return { compacted: false, outcome: 'unknown', reason: `no new ${compact.via === 'adapter' ? 'compaction entry' : 'compact_boundary'} appeared in the transcript of ${place.label} within ${seconds(boundMs)} of asking it to compact, so Bellwether does not report it compacted` };
    }
    await pause(PROOF_POLL_MS, hooks.signal);
  }
}

/**
 * The deferred half: wait for the target's turn to end, take the request, ask
 * the session to compact, and settle on the proof from the transcript.
 */
async function deferredCompact(client: HerdrClient | undefined, where: Where, plan: Plan, hooks: CompactHooks): Promise<void> {
  if (isRunning(where)) return;
  const held = { ...(hooks.signal ? { signal: hooks.signal } : {}) };
  running.set(deferKey(where), held);
  try {
    await waitAndCompact(client, where, plan, hooks);
  } finally {
    if (running.get(deferKey(where)) === held) running.delete(deferKey(where));
  }
}

async function waitAndCompact(client: HerdrClient | undefined, where: Where, plan: Plan, hooks: CompactHooks): Promise<void> {
  const timeoutMs = hooks.deferTimeoutMs ?? RESTART_DEFER_MS;
  const first = readHolder(where);
  if (!first) return;
  const { place } = first;
  const asked = first.holder.compactRequest;
  if (!asked) return;
  const by = asked.by === 'parent' ? 'parent' : 'self';
  const far = place.host !== LOCAL_HOST;
  // The nudge and the instructions the caller asked for, read before the act settles the request.
  const instructions = asked.instructions;
  const nudge = asked.nudge === undefined ? COMPACT_NUDGE : asked.nudge;
  const requestedAt = asked.at;
  const child = where.kind === 'child' ? readParent(where.parentId)?.children.find((entry) => entry.id === where.childId) : undefined;
  const clientNow = async (): Promise<HerdrClient | undefined> => {
    if (far) {
      try {
        return hooks.herdrFor ? await hooks.herdrFor(place.host, place.paneHerdr) : undefined;
      } catch {
        return undefined;
      }
    }
    if (where.kind === 'parent') return hooks.ownClient ?? client;
    if (place.paneHerdr && hooks.herdrFor) return await hooks.herdrFor(LOCAL_HOST, place.paneHerdr);
    if (client) return client;
    return hooks.herdrFor ? await hooks.herdrFor(LOCAL_HOST) : undefined;
  };
  const asker = `The compaction of ${place.label} you asked for at ${requestedAt}`;
  const stall = (gaveUp: CompactGaveUp, herdr?: HerdrClient, logged: 'refused' | 'stalled' = 'stalled', nudged: string | false = nudge): void => {
    const at = new Date().toISOString();
    const said = by === 'parent' ? compactEnding(asker, gaveUp, 'other') : undefined;
    let stalled = false;
    updateHolder(where, (entry) => {
      stalled = compactStalled(entry, gaveUp, said, at);
    });
    if (!stalled) return;
    // Told after the write: the message goes on the same record, and a write inside this one would be lost.
    const told = stallText(by, requestedAt, gaveUp, nudged);
    if (told) tellText(told, place, hooks, herdr ?? client);
    logCompact({ outcome: gaveUp.outcome === 'unknown' ? 'unknown' : logged, target: where.kind, name: place.name, reason: gaveUp.reason });
    hooks.log?.(compactEnding(`deferred compaction of ${place.label}`, gaveUp, 'other'));
  };
  const onStatus = noteStatus((change) =>
    updateHolder(where, (entry) => {
      if (entry.compactRequest?.wait) change(entry.compactRequest.wait);
    }),
  );
  try {
    let herdr: HerdrClient | undefined;
    try {
      herdr = await clientNow();
      if (!herdr) throw new Error(far ? `this daemon holds no herdr client for machine ${place.host}` : 'this daemon holds no herdr client for the pane');
      const how = await waitForTurnEnd(herdr, place.name, { paneId: place.paneId, ...(place.tabId ? { tabId: place.tabId } : {}) }, {
        timeoutMs,
        freshOnly: by === 'self',
        readAtDeadline: by === 'self',
        signal: hooks.signal,
        onStatus,
        timeoutText: (status) => `${place.name} did not end its turn within ${seconds(timeoutMs)}${status !== 'unknown' ? `, and herdr last reported it ${status}` : ''}`,
      });
      if (how?.ended === 'gone') {
        stall({ outcome: 'not-run', reason: `the pane ${place.paneId} ${place.name} ran in went away as the compaction waited, so nothing was compacted. Run agent_list to see where it stands.` }, herdr);
        return;
      }
    } catch (error) {
      // A daemon that stops mid-wait leaves the request for its next start.
      if (hooks.signal?.aborted) return;
      const message = (error as Error).message;
      const wait = readHolder(where)?.holder.compactRequest?.wait;
      const status = wait?.status;
      if (/ did not end its turn within /.test(message)) {
        stall({ outcome: 'not-run', reason: `${place.name} did not end its turn within ${boundWords(hooks)}${status && status !== 'unknown' ? `: herdr reported it ${status}` : ''}, so nothing was compacted. Ask again once it is idle, or end the turn and call agent_compact again.` }, herdr);
      } else {
        stall({ outcome: 'not-run', reason: `the wait for ${place.name}'s turn to end failed, so nothing was compacted: ${message}` }, herdr);
      }
      return;
    }
    const current = readHolder(where)?.holder.compactRequest;
    if (!current) return;
    let taken = false;
    updateHolder(where, (entry) => {
      taken = compactTaken(entry, place.paneId);
    });
    if (!taken) return;
    let result: ActResult;
    // An older machine's answer may be a plain refusal, so nobody is nudged on it.
    let unconfirmed = false;
    if (far) {
      if (!hooks.relayCompact || !child) {
        result = { compacted: false, outcome: 'not-run', reason: `this daemon holds no relay to machine ${place.host} to compact it there` };
      } else {
        try {
          const answer = await hooks.relayCompact(place.host, { parentId: where.parentId, childId: child.id, name: child.name, kind: child.kind, paneId: child.paneId, ...(child.cwd ? { cwd: child.cwd } : {}), ...(sessionOf(child) ? { session: sessionOf(child) as ChildSession } : {}), ...(instructions ? { instructions } : {}) });
          if (answer.compacted) result = { compacted: true, at: answer.at };
          else if (answer.outcome) result = { compacted: false, outcome: answer.outcome, reason: answer.reason };
          else {
            unconfirmed = true;
            result = { compacted: false, outcome: 'unknown', reason: `machine ${place.host} runs a release that cannot tell whether it asked the session to compact. It answered: "${answer.reason.replace(/\.$/, '')}"` };
          }
        } catch (error) {
          result = { compacted: false, outcome: error instanceof RelayAnswerLost ? 'unknown' : 'not-run', reason: `the daemon on machine ${place.host} did not answer the compaction: ${(error as Error).message}` };
        }
      }
    } else {
      const herdr = await clientNow();
      if (!herdr) {
        result = { compacted: false, outcome: 'not-run', reason: 'this daemon holds no herdr client for the pane' };
      } else {
        result = await compactAct({ herdr, place, plan, ...(instructions ? { instructions } : {}), hooks, boundMs: hooks.proofTimeoutMs ?? COMPACT_ACT_BOUND_MS });
      }
    }
    if (result.compacted) {
      const at = result.at;
      const said = by === 'parent' ? `The compaction of ${place.label} you asked for at ${requestedAt} ran: a new compaction boundary appeared in its transcript at ${at}.` : undefined;
      updateHolder(where, (entry) => {
        compactAnswered(entry, at, said);
      });
      logCompact({ outcome: 'compacted', target: where.kind, name: place.name, at });
      hooks.log?.(`deferred compaction of ${place.label} ran at ${at}`);
      const herdr = await clientNow().catch(() => undefined);
      if (nudge !== false) {
        if (where.kind === 'parent') hooks.notifySelf?.(place.parentId, nudge);
        else {
          const latest = readHolder(where)?.place;
          if (herdr && child && hooks.inbox) tellText(nudge, latest ?? place, hooks, herdr);
        }
      }
      return;
    }
    stall(result, await clientNow().catch(() => undefined), 'refused', unconfirmed ? false : nudge);
  } finally {
    if (hooks.signal?.aborted) {
      updateHolder(where, (entry) => {
        compactDisarmed(entry);
      });
    }
    if (by === 'self') hooks.hold?.(false);
  }
}

/**
 * The far side of agent_compact: a parent's daemon on another machine asks
 * this machine's daemon to compact the child running here. The act runs here
 * against this machine's herdr and transcript, and the answer says whether
 * the new boundary appeared.
 */
export async function compactForRelay(ask: RelayCompactAsk, options: { herdr?: HerdrClient; door?: CompactDoor; log?: (message: string) => void; proofTimeoutMs?: number } = {}): Promise<RelayCompactAnswer> {
  // Nothing is typed or asked while the act is prepared, so a throw here proves the session was never asked.
  let act: Act | { compacted: false; outcome: 'not-run'; reason: string };
  try {
    act = prepareRelayAct(ask, options);
  } catch (error) {
    return { compacted: false, outcome: 'not-run', reason: `the compaction there failed before it asked the session: ${(error as Error).message}` };
  }
  return 'compacted' in act ? act : compactAct(act);
}

function prepareRelayAct(ask: RelayCompactAsk, options: Parameters<typeof compactForRelay>[1] = {}): Act | { compacted: false; outcome: 'not-run'; reason: string } {
  const record = readRelayRecord(ask.childId);
  if (!record || record.parentId !== ask.parentId || record.retiredAt) return { compacted: false, outcome: 'not-run', reason: `this machine holds no running child ${ask.childId} for parent ${ask.parentId}` };
  let instructions: string | undefined;
  try {
    instructions = checkInstructions(ask.instructions);
  } catch (error) {
    return { compacted: false, outcome: 'not-run', reason: (error as Error).message };
  }
  const place: Place = {
    where: { kind: 'child', parentId: ask.parentId, childId: ask.childId },
    name: ask.name,
    label: `${ask.name} (child ${ask.childId})`,
    parentId: ask.parentId,
    childId: ask.childId,
    harness: harnessNamed(ask.kind)?.harness ?? ask.kind,
    kind: ask.kind,
    host: LOCAL_HOST,
    paneId: ask.paneId || record.paneId || '',
    ...(ask.cwd ?? record.cwd ? { cwd: ask.cwd || record.cwd } : {}),
    ...(ask.session ? { session: ask.session } : {}),
  };
  const found = compactEntryOf(place.harness);
  if (!found) return { compacted: false, outcome: 'not-run', reason: `${place.label}'s harness ${place.harness} has no compaction Bellwether knows` };
  const located = found.entry.conversation.locate(place.session?.value, place.cwd);
  if (!located.path) return { compacted: false, outcome: 'not-run', reason: `Bellwether found no transcript of ${place.label} to prove the compaction: ${located.missing}` };
  const plan: Plan = { entry: found.entry, compact: found.compact, proofFile: located.path };
  const hooks: CompactHooks = {
    ...(options.door ? { door: options.door } : {}),
    ...(options.log ? { log: options.log } : {}),
  };
  const herdr = options.herdr ?? new HerdrClient({ socketPath: resolveSocketPath() });
  return { herdr, place, plan, ...(instructions ? { instructions } : {}), hooks, boundMs: options.proofTimeoutMs ?? COMPACT_ACT_BOUND_MS };
}

/**
 * The parent's daemon records a compaction a far child asked its own session
 * for. The request goes on the child's record here, where the parent's service
 * waits for its turn to end on that machine's herdr and then sends
 * `relay-compact` there. A second delivery of the same receipt is answered
 * from the record and records nothing again.
 */
export function acceptCompactFromAfar(parentId: string, childId: string, request: { instructions?: string; nudge?: string | false }, receipt: string, hooks: CompactHooks = {}): string {
  const child = readParent(parentId)?.children.find((entry) => entry.id === childId);
  if (!child) throw new CompactRefused(`the daemon of parent ${parentId} holds no child ${childId}`);
  checkInstructions(request.instructions);
  const phase = compactPhase(child);
  if (receipt && child.compactReceipt === receipt) {
    if (phase === 'acted') return `The compaction of ${child.name} (child ${child.id}) you asked for is under way: this daemon asked the machine it runs on to compact it once its turn ended.`;
    if (phase === 'waiting' || phase === 'requested') return compactWaitText(`${child.name} (child ${child.id})`, child.compactRequest?.at ?? new Date().toISOString(), child.compactRequest);
    if (child.compactStalled) return compactEnding(`The compaction of ${child.name} (child ${child.id}) you asked for at ${child.compactStalled.requestedAt ?? child.compactStalled.at}`, child.compactStalled, 'session');
    if (child.compactedAt) return `The compaction of ${child.name} (child ${child.id}) you asked for already ran at ${child.compactedAt}; nothing compacted it again.`;
    return `The daemon of parent ${parentId} already took the compaction of ${child.name} (child ${child.id}) this request asked for, and records nothing again.`;
  }
  if (child.compactRequest && (phase === 'waiting' || phase === 'requested' || phase === 'acted')) {
    throw new CompactRefused(compactWaitText(`${child.name} (child ${child.id})`, child.compactRequest.at, child.compactRequest));
  }
  const paneless = panelessRefusal(child, 'compacted');
  if (paneless) throw new CompactRefused(paneless);
  requireAuthority(child, 'compact', {}, (message) => new CompactRefused(message));
  const paneId = child.paneId;
  if (!paneId) throw new CompactRefused(`${child.name} (child ${child.id}) is in no pane the daemon can watch, so it cannot tell when this turn ends.`);
  if (!harnessNamed(child.harness)?.compact) throw new CompactRefused(`Bellwether cannot compact ${child.name} (child ${child.id}): its harness ${child.harness} has no compaction Bellwether knows.`);
  requireTypedFits(child.harness, request.instructions?.trim());
  const now = Date.now();
  let recorded = false;
  updateChild(parentId, childId, (entry) => {
    recorded = compactRequested(entry, { at: new Date(now).toISOString(), by: 'self', ...(request.instructions ? { instructions: request.instructions } : {}), ...(request.nudge === undefined ? {} : { nudge: request.nudge }), receipt }, { paneId, until: new Date(now + (hooks.deferTimeoutMs ?? RESTART_DEFER_MS)).toISOString() });
  });
  if (!recorded) throw new CompactRefused(`${child.name} (child ${child.id}) has a compaction under way already, so this request was not recorded.`);
  const said = request.instructions ? ` with the instructions "${request.instructions}"` : '';
  return `Compaction requested for ${child.name} (child ${child.id})${said}. Once this turn ends, the daemon of parent ${parentId} asks the machine running it to compact it, and that machine proves it by the new boundary in its transcript.${nudgeWords(request.nudge === undefined ? COMPACT_NUDGE : request.nudge)} If the turn has not ended within ${boundWords(hooks)}, nothing is compacted and the daemon tells you why as a message. Finish your reply first; the session carries on either way.`;
}

/**
 * Start the wait for a compaction a far child asked for, on the parent's
 * record. The service of the parent whose registry lists the child runs it,
 * with a full bound.
 */
export function armCompactFromAfar(parentId: string, childId: string, hooks: CompactHooks): boolean {
  const found = readHolder({ kind: 'child', parentId, childId });
  const asked = found?.holder.compactRequest;
  if (!found || !asked || !hooks.defer || asked.takenAt || isRunning({ kind: 'child', parentId, childId })) return false;
  if (compactPhase(found.holder) !== 'requested' && compactPhase(found.holder) !== 'waiting') return false;
  const paneId = asked.wait?.paneId || found.place.paneId;
  if (!paneId) {
    updateChild(parentId, childId, (entry) => {
      compactStalled(entry, { outcome: 'not-run', reason: NO_PANE_REASON });
    });
    return false;
  }
  updateChild(parentId, childId, (entry) => {
    compactArmed(entry, { paneId, until: new Date(Date.now() + (hooks.deferTimeoutMs ?? RESTART_DEFER_MS)).toISOString() });
  });
  const plan = planFor(found.place, hooks);
  // These hooks serve the parent's session, not the child's, so nothing is held for it.
  const { hold: _hold, held: _held, ...parentHooks } = hooks;
  hooks.defer(deferKey({ kind: 'child', parentId, childId }), () => deferredCompact(undefined, { kind: 'child', parentId, childId }, plan, parentHooks));
  return true;
}

/** Why a request a new daemon finds in the act gives up (issue #220). */
const NO_PANE_REASON = 'the daemon that took this request stopped, and the request has no pane on its record, so no daemon can tell when its turn ends. Nothing was compacted. Call agent_compact again from the session.';

const ACT_LOST_REASON = 'the daemon that ran the compaction stopped before it answered.';

/**
 * Arm the compactions a daemon stopped part of the way through: a record that
 * still carries a waiting request. A request the act took and never answered
 * gives up with what it holds, so nothing asks the session to compact twice.
 */
export function armPendingCompacts(client: HerdrClient, parent: ParentRecord, hooks: CompactHooks): void {
  if (!hooks.defer) return;
  const fresh = readParent(parent.id) ?? parent;
  const settle = (where: Where, holder: Holder, change: (apply: (entry: Holder) => void) => void): boolean => {
    if (!holder.compactRequest || isRunning(where)) return false;
    const phase = compactPhase(holder);
    if (phase === 'acted') {
      change((entry) => {
        compactStalled(entry, { outcome: 'unknown', reason: ACT_LOST_REASON });
      });
      return false;
    }
    if (phase !== 'requested' && phase !== 'waiting') return false;
    const found = readHolder(where);
    const paneId = holder.compactRequest.wait?.paneId || found?.place.paneId;
    if (!paneId) {
      change((entry) => {
        compactStalled(entry, { outcome: 'not-run', reason: NO_PANE_REASON });
      });
      return false;
    }
    const place = found?.place;
    if (!place) return false;
    let plan: Plan;
    try {
      plan = planFor(place, hooks);
    } catch {
      // The harness or the transcript is gone, or the extension is not connected yet: the request waits for a later call or the prune.
      return false;
    }
    change((entry) => {
      compactArmed(entry, { paneId, until: new Date(Date.now() + (hooks.deferTimeoutMs ?? RESTART_DEFER_MS)).toISOString() });
    });
    let theirs: CompactHooks = hooks;
    if (where.kind === 'child') {
      const { hold: _hold, held: _held, ...parentHooks } = hooks;
      theirs = parentHooks;
    } else hooks.hold?.(true);
    hooks.defer?.(deferKey(where), () => deferredCompact(client, where, plan, theirs));
    return true;
  };
  settle({ kind: 'parent', parentId: fresh.id }, fresh, (apply) => mutateParent(fresh.id, apply));
  for (const child of fresh.children) settle({ kind: 'child', parentId: fresh.id, childId: child.id }, child, (apply) => updateChild(fresh.id, child.id, apply));
}

/** The doctor's lines for a compaction that gave up, and one waiting on another machine (like teleportLines). */
export function compactLines(parents: Pick<ParentRecord, 'id' | 'children' | 'compactStalled'>[], now = Date.now()): string[] {
  const stalls = parents.flatMap((parent) => [
    { who: `session ${parent.id}`, stalled: parent.compactStalled },
    ...parent.children.map((child) => ({ who: child.name, stalled: child.compactStalled })),
  ]);
  return stalls.flatMap(({ who, stalled }) =>
    stalled && now - Date.parse(stalled.at) <= 24 * 3_600_000 ? [`warn  compact: ${compactEnding(`the compaction of ${who} requested at ${stalled.requestedAt ?? stalled.at}`, stalled, 'other').replace(/\.?$/, '.')}`] : [],
  );
}

export { COMPACT_TOOL } from './tool-names.ts';
