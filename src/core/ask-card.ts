// Asking the operator on a your-attention card (issue #884). A session that
// asks to widen its own launch line never gets it at once: the daemon posts a
// card that names the session, the flags to add and the line it runs with now,
// and waits for the person's answer. An approval takes the restart, a declined
// card leaves the session as it was and tells it why.
//
// The cards go through the inbox's own command, `your-attention`, so the
// daemon keeps no inbox client of its own: that command holds the token and
// the key of a sealed inbox, opens the inbox on a 428, and keeps its stream
// reconnecting. `post` makes the card, `watch` streams the answers to cards
// posted under a Bellwether agent id of its own, and `ack` marks the answer
// read once the grant is on the record. The card's agent id is
// `bellwether:<harness>:<session>`: the session's own inbox channel holds the
// same token, and an answer addressed to the session would reach that channel
// too, whose acknowledgment could take it before this daemon saw it.
//
// The daemon accepts an approval only for the exact card it posted. A card's
// poster can revise a card before it is answered, so an `answer` line on the
// stream is only a wake-up: the daemon reads the card back from the inbox with
// the token it posted with, and takes the answer from that read. The card has
// to carry the version the record kept at post time. Beyond that, the daemon
// compares only what changes what the operator reads or approves, ignores what
// the inbox or its owner sets, and refuses any field it doesn't recognise.
// `COMPARED`, `IGNORED` and `ABSENT` sort every field of a your-attention 0.2.15
// card; a field a later inbox adds declines until someone sorts it. Anything
// else, a failed read included, grants nothing. Only the inbox's owner role
// stores an answer, so the grant is as strong as the custody of the owner token.
import { execFile, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { cardAgent, cardPlace } from './open-cards.ts';
import { executables, installCandidates, pathCandidates } from './binaries.ts';
import type { RestartCard } from './types.ts';

/** The command that posts and watches the cards. */
export const INBOX_COMMAND = 'your-attention';

/** Where the inbox's command is: the machine's `BELLWETHER_YOUR_ATTENTION`, this process's PATH, then the usual install directories. */
export function inboxCommand(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const named = env['BELLWETHER_YOUR_ATTENTION']?.trim();
  if (named) return fs.existsSync(named) ? named : undefined;
  return executables([...pathCandidates(INBOX_COMMAND, env['PATH']), ...installCandidates(INBOX_COMMAND, env)])[0];
}

/**
 * The agent id a card for this session goes to, so only the daemon's own
 * watch stream receives the answer: `bellwether:` before the `<harness>:<id>`
 * the inbox uses for the session. Undefined for a record with no session.
 */
export function argCardAgent(kind: string, session: string | undefined): string | undefined {
  const agent = cardAgent(kind, session);
  return agent ? `bellwether:${agent}` : undefined;
}

/** Why the operator cannot be asked. */
export const NO_INBOX_REFUSAL = `This machine has no inbox Bellwether can reach, so the operator cannot be asked to approve a session widening its own permissions, and the restart did not run. A parent may grant it with agent_restart child=<name> add_args=[...] from a session whose own line carries the flag, or the operator may restart the session by hand.`;

/** What the operator answered on the card, or why there is no answer. */
export type ArgCardAnswer =
  | { kind: 'approved'; card: string; at: string }
  | { kind: 'declined'; card: string; at: string; comment?: string }
  | { kind: 'expired'; card: string }
  | { kind: 'cancelled'; card: string }
  /** An answer arrived, and the card could not be shown to be the one posted. `why` is for the daemon's log. */
  | { kind: 'unverified'; card: string; why: string }
  | { kind: 'unavailable'; reason: string };

/** What a post or an ack takes, for a test to replace the command or the environment. */
export interface ArgCardOptions {
  env?: NodeJS.ProcessEnv;
  /** The command to run. Absent, `inboxCommand` finds it. */
  bin?: string;
  signal?: AbortSignal;
  /** When the wait gives up, as an ISO time. */
  until?: string;
  /** How long a post, a read-back or an ack may take. */
  commandMs?: number;
}

function run(bin: string, args: string[], env: NodeJS.ProcessEnv, timeoutMs: number): Promise<{ stdout: string; error?: string }> {
  return new Promise((resolve) => {
    execFile(bin, args, { env, timeout: timeoutMs, maxBuffer: 1024 * 1024, encoding: 'utf8' }, (error, stdout, stderr) => {
      if (error) resolve({ stdout: String(stdout ?? ''), error: String(stderr || error.message).trim() || error.message });
      else resolve({ stdout: String(stdout ?? '') });
    });
  });
}

/** Whether the inbox is configured for this machine at all. */
export function inboxReachable(env: NodeJS.ProcessEnv = process.env): boolean {
  return cardPlace(env) !== undefined;
}

/**
 * The options a widening card offers. The first is the approval, the second
 * the refusal, so an answer names one of them by its id or its label.
 */
const APPROVE = 'Approve';
const DECLINE = 'Decline';

/**
 * Whether an answer approves the widening: only a pick of the Approve option
 * does. The inbox's page sends the option's id, and builds the box from
 * `id:label`, so that pair counts too when both halves are the Approve option's.
 */
export function answerApproves(choice: unknown): boolean {
  if (Array.isArray(choice)) return choice.length === 1 && answerApproves(choice[0]);
  if (typeof choice !== 'string') return false;
  const value = choice.trim();
  return value === APPROVE || value === APPROVE.toLowerCase() || value === 'o1' || value === `o1:${APPROVE}`;
}

/** What a post or a wait needs from the caller. */
export interface ArgCardAsk {
  /** The agent the answer goes to: the daemon's own id for the session, from `argCardAgent`. */
  agent: string;
  title: string;
  text: string;
}

/** The priority the card goes out at. Only a post or a revision sets a card's priority, so it is compared. */
const PRIORITY = 'now';

/** The version the inbox gives a new card. Every revision raises it. */
const POSTED_VERSION = 1;

/** What the operator reads or approves and the daemon sets or knows: the hash covers these. */
const COMPARED = ['agent', 'kind', 'title', 'text', 'options', 'priority', 'deliver'] as const;

/**
 * Ignored: what the inbox or its owner writes, what a read adds, and the
 * `origin` and `series` the post command fills in, which only a revision can
 * change and the version check catches. `id` and `version` are checked apart.
 */
const IGNORED = [
  'id', 'version', 'token', 'pushed', 'createdAt', 'updatedAt', 'archivedAt', 'origin', 'series', 'history', 'replies', 'followedBy',
  'tags', 'tagFrom', 'triage', 'pushback', 'returnNotices', 'reassignedFrom', 'statusAt',
  'bodyFallback', 'localFiles', 'publicKey',
] as const;

/** What the daemon never sets and a poster could, which changes what the operator sees or answers: the card must not carry it. */
const ABSENT = [
  'body', 'html', 'recommendation', 'status', 'attachments', 'approvals', 'questions', 'multiple', 'screen', 'closed',
  'dialog', 'from', 'rating', 'expiresAt', 'pullRequests', 'follows', 'images', 'asked', 'template', 'widgets', 'responses',
  'secret', 'secrets', 'secretMaxAge', 'privileged', 'otp', 'otpHolder', 'broadcast', 'requireCard', 'subscription', 'proposedBy',
] as const;

const KNOWN = new Set<string>([...COMPARED, ...IGNORED, ...ABSENT]);

/** A hash of the compared fields of a card. */
function cardHash(card: Record<string, unknown>): string {
  const values = COMPARED.map((field) => {
    const value = card[field];
    return field === 'options' && Array.isArray(value) ? value.map((option: unknown) => Object.entries(object(option)).sort(([a], [b]) => a.localeCompare(b))) : value;
  });
  return crypto.createHash('sha256').update(JSON.stringify(values)).digest('hex');
}

/** What the request keeps about the card it posted, for the read-back to match. */
export function postedCard(card: string, ask: ArgCardAsk): Pick<RestartCard, 'card' | 'version' | 'hash' | 'unset'> {
  const options = [APPROVE, DECLINE].map((label, i) => ({ id: `o${i + 1}`, label }));
  // `kind` and `deliver` are what the inbox gives a card that names neither.
  return { card, version: POSTED_VERSION, hash: cardHash({ ...ask, kind: 'ask', options, priority: PRIORITY, deliver: 'stream' }), unset: [...ABSENT] };
}

/** Post the card and return its id, or why the inbox could not be reached. */
export async function postCard(ask: ArgCardAsk, options: ArgCardOptions = {}): Promise<{ card: string } | { unavailable: string }> {
  const env = options.env ?? process.env;
  const bin = options.bin ?? inboxCommand(env);
  if (!bin || !inboxReachable(env)) return { unavailable: !inboxReachable(env) ? 'this machine has no your-attention inbox configured' : `${INBOX_COMMAND} is not installed on it` };
  const posted = await run(bin, ['post', '--agent', ask.agent, '--title', ask.title, '--text', ask.text, '--option', APPROVE, '--option', DECLINE, '--priority', PRIORITY], env, options.commandMs ?? 30_000);
  const card = posted.stdout.trim().split('\n').at(-1)?.trim() ?? '';
  if (posted.error || !card) return { unavailable: `${INBOX_COMMAND} post failed: ${posted.error ?? 'it printed no card id'}` };
  return { card };
}

/** Wait for one card's answer on the inbox stream of the agent that posted it, and judge the card read back. */
export function waitOnCard(agent: string, posted: Pick<RestartCard, 'card' | 'version' | 'hash' | 'unset'>, options: ArgCardOptions = {}): Promise<ArgCardAnswer> {
  const env = options.env ?? process.env;
  const bin = options.bin ?? inboxCommand(env);
  if (!bin) return Promise.resolve({ kind: 'unavailable', reason: `${INBOX_COMMAND} is not installed on this machine` });
  return watchCard(bin, agent, posted, env, options);
}

/** Post a card asking the operator to approve a widening, and wait for its answer. */
export async function askOnCard(ask: ArgCardAsk, options: ArgCardOptions = {}): Promise<ArgCardAnswer> {
  const posted = await postCard(ask, options);
  if ('unavailable' in posted) return { kind: 'unavailable', reason: posted.unavailable };
  return waitOnCard(ask.agent, postedCard(posted.card, ask), options);
}

function object(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

/** Whether one line of the inbox stream says this card was answered. It says nothing about what the answer was. */
export function wakesFor(line: string, card: string): boolean {
  try {
    const event = object(JSON.parse(line));
    return event['type'] === 'answer' && object(event['card'])['id'] === card;
  } catch {
    return false;
  }
}

/** What the card read back grants: the person's answer on the card the daemon posted, and nothing on any other. */
function judgeCard(posted: Pick<RestartCard, 'card' | 'version' | 'hash' | 'unset'>, read: unknown): ArgCardAnswer {
  const card = object(object(read)['card']);
  const answer = object(object(read)['answer']);
  const unverified = (why: string): ArgCardAnswer => ({ kind: 'unverified', card: posted.card, why });
  if (card['id'] !== posted.card) return unverified('the read-back holds another card');
  if (card['version'] !== posted.version) return unverified(`the card is at version ${String(card['version'])}, and version ${String(posted.version)} was posted`);
  if (cardHash(card) !== posted.hash) return unverified('the card does not hold what was posted');
  const carried = Object.keys(card).filter((field) => card[field] !== null);
  const added = ABSENT.filter((field) => carried.includes(field));
  if (added.length) return unverified(`the card carries ${added.join(', ')}, which was not posted`);
  const unknown = carried.filter((field) => !KNOWN.has(field));
  if (unknown.length) return unverified(`the card carries ${unknown.join(', ')}, which Bellwether does not recognise`);
  if (answer['version'] !== posted.version || answer['late'] !== undefined) return unverified('the card holds no answer to the posted version');
  const at = new Date().toISOString();
  if (answerApproves(object(answer['values'])['choice'])) return { kind: 'approved', card: posted.card, at };
  const comment = typeof answer['comment'] === 'string' ? answer['comment'].trim() : '';
  return { kind: 'declined', card: posted.card, at, ...(comment ? { comment } : {}) };
}

/** Read the card back from the inbox, with the token it was posted with, and judge it. */
async function readBack(posted: Pick<RestartCard, 'card' | 'version' | 'hash' | 'unset'>, env: NodeJS.ProcessEnv, options: ArgCardOptions): Promise<ArgCardAnswer> {
  const unverified = (why: string): ArgCardAnswer => ({ kind: 'unverified', card: posted.card, why });
  const place = cardPlace(env);
  if (!place) return unverified('this machine has no inbox configured');
  const timeout = AbortSignal.timeout(options.commandMs ?? 30_000);
  try {
    const reply = await fetch(`${place.url}/v1/cards/${encodeURIComponent(posted.card)}`, {
      headers: { authorization: `Bearer ${place.token}` },
      signal: options.signal ? AbortSignal.any([timeout, options.signal]) : timeout,
    });
    if (!reply.ok) return unverified(`the inbox answered ${reply.status}`);
    return judgeCard(posted, await reply.json());
  } catch (error) {
    if (options.signal?.aborted) return { kind: 'cancelled', card: posted.card };
    return unverified(`the card could not be read back (${(error as Error).message})`);
  }
}

/**
 * Wait for the answer to one card on the inbox's stream for its agent. Watch
 * prints one JSON line per answer; a line for this card ends the watch, and the
 * card read back says what the answer was.
 */
function watchCard(bin: string, agent: string, posted: Pick<RestartCard, 'card' | 'version' | 'hash' | 'unset'>, env: NodeJS.ProcessEnv, options: ArgCardOptions): Promise<ArgCardAnswer> {
  const { card } = posted;
  const untilMs = options.until ? Date.parse(options.until) : Number.POSITIVE_INFINITY;
  return new Promise((resolve) => {
    let settled = false;
    let buffer = '';
    const stop = (answer: ArgCardAnswer | Promise<ArgCardAnswer>): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', cancelled);
      child.kill('SIGTERM');
      resolve(answer);
    };
    const cancelled = (): void => stop({ kind: 'cancelled', card });
    const child = spawn(bin, ['watch', '--agent', agent, '--type', 'answer'], { env, stdio: ['ignore', 'pipe', 'ignore'] });
    const left = untilMs - Date.now();
    const timer = setTimeout(() => stop({ kind: 'expired', card }), Number.isFinite(left) ? Math.max(0, left) : 2 ** 31 - 1);
    timer.unref?.();
    if (Number.isFinite(untilMs) && left <= 0) stop({ kind: 'expired', card });
    if (options.signal?.aborted) cancelled();
    else options.signal?.addEventListener('abort', cancelled, { once: true });
    child.on('error', (error) => {
      stop({ kind: 'unavailable', reason: `${INBOX_COMMAND} watch failed: ${error.message}` });
    });
    child.stdout?.on('data', (chunk: Buffer | string) => {
      buffer += String(chunk);
      for (;;) {
        const at = buffer.indexOf('\n');
        if (at < 0) break;
        const line = buffer.slice(0, at).trim();
        buffer = buffer.slice(at + 1);
        if (!settled && wakesFor(line, card)) stop(readBack(posted, env, options));
      }
    });
    child.on('exit', () => {
      if (!settled) stop(signalAborted(options.signal) ? { kind: 'cancelled', card } : { kind: 'expired', card });
    });
  });
}

function signalAborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true;
}

/** Mark the card's answer read, now that the grant is on the record. A failure leaves the answer unread for a later watch. */
export async function ackCard(card: string, options: ArgCardOptions = {}): Promise<string | undefined> {
  const env = options.env ?? process.env;
  const bin = options.bin ?? inboxCommand(env);
  if (!bin) return 'the inbox command is not installed';
  const done = await run(bin, ['ack', card], env, options.commandMs ?? 30_000);
  return done.error ? `${INBOX_COMMAND} ack failed: ${done.error}` : undefined;
}

/** The card's title, which names the session that asks. */
export function wideningTitle(name: string): string {
  return `${name} asks to restart with wider permissions`;
}

/** The card's text: the flags to add, the line the session runs with now, and what the answer does. */
export function wideningText(name: string, added: readonly string[], current: readonly string[], widenings: readonly string[]): string {
  const flags = added.join(' ');
  return [
    `**${name}** asked to restart itself with **${flags}**, which widens what it may do without asking (${widenings.join(', ')}).`,
    '',
    'Its launch line now:',
    '',
    '```',
    current.length ? current.join(' ') : '(no extra arguments)',
    '```',
    '',
    `After the restart it would run with:`,
    '',
    '```',
    `${current.join(' ')} ${flags}`.trim(),
    '```',
    '',
    '**Approve** restarts it on the same session with those arguments, once its turn ends. **Decline** leaves it as it was and tells it you declined.',
  ].join('\n');
}
